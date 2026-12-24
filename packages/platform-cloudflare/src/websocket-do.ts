/**
 * WebSocket Durable Object with Hibernation API support.
 *
 * Separate file because `cloudflare:workers` can only be imported inside
 * workerd. The generated entry re-exports this class so wrangler can bind
 * it; it is never loaded outside Cloudflare.
 *
 * The DO is used as a single shared instance (`idFromName("shovel-ws")`)
 * so that all accepted connections live in the same isolate. This keeps
 * `WebSocketConnection.subscribe()` fan-out purely in-process for the
 * common case (cross-DO / cross-colo relay is handled by BroadcastChannel's
 * backend, independent of this DO).
 *
 * Hibernation model:
 * - `ctx.acceptWebSocket(ws)` registers the socket for hibernation-capable
 *   dispatch. The runtime can evict the DO between messages.
 * - `ws.serializeAttachment({id, url, data, subscribedChannels})` stashes enough
 *   state to reconstruct a `ShovelWebSocketConnection` after wake. It is
 *   saved again whenever `subscribe()` / `unsubscribe()` changes it, whoever
 *   calls them (the connection's own handler, another socket's, a timer).
 *   If the state outgrows the attachment, the connection is closed with
 *   1011 rather than silently losing subscriptions at hibernation.
 * - On wake, module re-evaluation runs user code (so event handlers are
 *   re-registered) and then `#ensureRuntime()` rebuilds one connection
 *   object per `ctx.getWebSockets()` entry. Rebuilding re-registers BC
 *   listeners for each subscribed channel (re-wires fan-out forwarding).
 *
 * Hardening from prior PR:
 * - Per-connection ordered dispatch queue so handlers see messages in order,
 *   and none before `websocketopen` (including its async work) finishes.
 * - Connection removal deferred until AFTER `websocketclose` handlers run.
 * - Non-cloneable subscribed-channel set: `subscribedChannels` is a plain
 *   array of strings, always structured-cloneable.
 */

import {DurableObject} from "cloudflare:workers";
import {
	ShovelServiceWorkerRegistration,
	ShovelWebSocketConnection,
	WebSocketConnectionState,
	dispatchWebSocketOpen,
	dispatchWebSocketMessage,
	dispatchWebSocketClose,
	createQueueLimit,
	closeOverloaded,
	kGetConnectionState,
	runLifecycle,
	setBroadcastChannelBackend,
	type WebSocketRelay,
} from "@b9g/platform/runtime";
import {envStorage} from "./variables.js";
import {getLogger} from "@logtape/logtape";

const logger = getLogger(["shovel", "platform", "cloudflare", "ws"]);

/** How long a staged upgrade waits for its forwarded fetch before it's swept. */
const ESTABLISH_TTL = 30_000;

/** The connection the worker's fetch handler accepted, handed to the DO. */
interface EstablishState {
	id: string;
	url: string;
	data?: unknown;
	setCookies?: string[];
}

/**
 * The live connections of each Durable Object in this isolate, by object id.
 * Evicting an object to hibernate it can leave the isolate, and so its
 * module state, in place: the old connections' BroadcastChannel listeners
 * would stay registered next to those of the connections rebuilt on wake.
 */
const liveConnections = new Map<string, Set<ShovelWebSocketConnection>>();

export class ShovelWebSocketDO extends DurableObject {
	#registration: ShovelServiceWorkerRegistration | null;
	#runtimePromise: Promise<ShovelServiceWorkerRegistration> | null;
	/** Map from connection id → live runtime handle. Rebuilt on wake. */
	#connections: Map<string, ShovelWebSocketConnection>;
	/** Per-connection ordered dispatch queues. */
	#dispatchQueues: Map<string, Promise<void>>;
	/**
	 * Connection ids whose `websocketclose` has already been dispatched. workerd
	 * can deliver `webSocketError` followed by `webSocketClose` for the same
	 * socket; this guards against dispatching the user close handler twice.
	 */
	#finalized: Map<string, number>;
	/**
	 * Connection id → last-persisted `subscribedChannels` signature, so we only
	 * re-serialize the hibernation attachment when subscription state actually
	 * changed (not on every inbound data frame).
	 */
	#persistedChannels: Map<string, string>;
	/** Captured `_dispatchPubSubMessage` so the hot publish route avoids a per-call dynamic import. */
	#dispatchPubSub: ((channel: string, data: unknown) => void) | null;
	/** Upgrades in flight (subscribe registered, socket not yet accepted). */
	#pendingUpgrades: number;
	/** ws -> connection id; survives attachment read failures and avoids
	 * a structured-clone deserialization per inbound frame. */
	#socketIds: WeakMap<WebSocket, string>;
	/** Upgrade state staged by prepareUpgrade(), consumed by the next fetch. */
	#pendingEstablish: Map<string, {state: EstablishState; at: number}>;
	/** Connection ids with a state save scheduled for the next microtask. */
	#persistScheduled: Set<string>;
	/** Connection ids already closed because their state didn't fit. */
	#oversized: Set<string>;
	/** Bounds the messages waiting while websocketopen handlers finish. */
	#queueLimit: ReturnType<typeof createQueueLimit>;

	constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
		super(ctx, env as any);
		this.#registration = null;
		this.#runtimePromise = null;
		this.#connections = new Map();
		this.#dispatchQueues = new Map();
		this.#finalized = new Map();
		this.#persistedChannels = new Map();
		this.#dispatchPubSub = null;
		this.#pendingUpgrades = 0;
		this.#socketIds = new WeakMap();
		this.#pendingEstablish = new Map();
		this.#persistScheduled = new Set();
		this.#oversized = new Set();
		this.#queueLimit = createQueueLimit();
	}

	async #ensureRuntime(): Promise<ShovelServiceWorkerRegistration> {
		// Memoize the in-flight promise, not the resolved registration: the
		// first await below yields, and a concurrent wake (two webSocketMessage
		// deliveries, or fetch + message in one tick) would otherwise run the
		// whole body twice — double lifecycle, double rehydration, and
		// duplicate connections whose dropped twins leak BC subscriptions.
		if (!this.#runtimePromise) {
			const p = this.#initializeRuntime();
			this.#runtimePromise = p;
			// A rejected init must not be memoized: it would brick the isolate
			// (every later fetch/message/close awaits this and rejects, and
			// existing sockets never dispatch websocketclose). Clear so the
			// next entry retries, preserving pre-memoization behavior.
			p.catch(() => {
				if (this.#runtimePromise === p) this.#runtimePromise = null;
			});
		}
		return this.#runtimePromise;
	}

	async #initializeRuntime(): Promise<ShovelServiceWorkerRegistration> {
		if (this.#registration) return this.#registration;

		// Module-level `initializeRuntime()` ran when workerd evaluated the
		// generated entry. Retrieve the registration singleton it produced.
		const {_getRegistration} = await import("./runtime.js");
		const reg = _getRegistration();
		if (!reg) {
			throw new Error(
				"Shovel runtime not initialized — generated entry must call initializeRuntime()",
			);
		}
		// NOTE: #registration is assigned at the END of this method — assigning
		// before the awaits would defeat #ensureRuntime's rejection-clearing:
		// a retry after a failed activate would short-circuit here with the
		// backend and rehydration steps never run.

		// Run install/activate once per DO instance. In production a DO runs
		// in its own isolate, so per-isolate user setup (cache warming, DB
		// opens, global seeding) must happen here too — the main worker's run
		// doesn't carry over. (Under Miniflare the DO and worker share a module
		// scope; the hasBroadcastChannelBackend guard in createFetchHandler
		// exists for exactly that overlap.) `runLifecycle` is idempotent
		// against `reg` once `reg.ready === true`, so wakes don't re-run it.
		if (!reg.ready) {
			await runLifecycle(reg, "activate");
		}

		// Configure the BroadcastChannel backend inside this DO isolate if
		// the SHOVEL_PUBSUB binding is present. This is a no-op if already
		// configured for this isolate. Pass our own DO ID so the pubsub
		// registry can address us directly for cross-isolate wakes and skip
		// self-fetches when this DO is the publisher.
		const env = (this.env ?? {}) as Record<string, unknown>;
		if (env.SHOVEL_PUBSUB) {
			const {CloudflarePubSubBackend, _dispatchPubSubMessage} =
				await import("./pubsub.js");
			this.#dispatchPubSub = _dispatchPubSubMessage;
			setBroadcastChannelBackend(
				new CloudflarePubSubBackend(
					env.SHOVEL_PUBSUB as DurableObjectNamespace,
					this.ctx.id.toString(),
				),
			);
		}

		// Rehydrate connections from stored attachments. After wake, any WS
		// accepted pre-hibernation is available via ctx.getWebSockets(); we
		// reconstruct a runtime Connection for each so subsequent messages
		// dispatch correctly.
		const objectId = this.ctx.id.toString();
		const previous = liveConnections.get(objectId);
		liveConnections.set(objectId, new Set());
		for (const ws of this.ctx.getWebSockets()) {
			const conn = this.#buildConnectionFromSocket(ws);
			if (conn) {
				this.#connections.set(conn.id, conn);
				this.#socketIds.set(ws, conn.id);
			}
		}
		// Release what an evicted instance of this object left behind. After
		// the rebuild, so that a channel still in use never looks empty and its
		// pub/sub registration stays.
		for (const conn of previous ?? []) conn._releaseSubscriptions();

		this.#registration = reg;
		return reg;
	}

	#buildConnectionFromSocket(ws: WebSocket): ShovelWebSocketConnection | null {
		let attachment: WebSocketConnectionState | null = null;
		try {
			attachment = (
				ws as any
			).deserializeAttachment() as WebSocketConnectionState;
		} catch (err) {
			logger.warn("Failed to deserialize WS attachment: {error}", {
				error: err,
			});
		}
		if (!attachment) return null;
		const conn = this.#createConnection(ws, {
			id: attachment.id,
			url: attachment.url,
			data: attachment.data,
			subscribedChannels: attachment.subscribedChannels ?? [],
		});
		// The app closed it, and the client hasn't answered yet
		if (
			ws.readyState === WebSocket.CLOSING ||
			ws.readyState === WebSocket.CLOSED
		) {
			conn._markClosed();
		}
		// The attachment already holds this state
		this.#persistedChannels.set(
			conn.id,
			conn[kGetConnectionState]().subscribedChannels.join("\n"),
		);
		return conn;
	}

	/**
	 * Build the runtime handle for a socket. Its subscription changes are
	 * saved to the socket's attachment on the next microtask, before the DO
	 * can hibernate, wherever they're made from.
	 */
	#createConnection(
		ws: WebSocket,
		state: {
			id: string;
			url: string;
			data?: unknown;
			subscribedChannels?: string[];
		},
	): ShovelWebSocketConnection {
		const conn: ShovelWebSocketConnection = new ShovelWebSocketConnection({
			...state,
			relay: this.#relayFor(ws),
			onStateChange: () => {
				if (this.#persistScheduled.has(conn.id)) return;
				this.#persistScheduled.add(conn.id);
				queueMicrotask(() => {
					this.#persistScheduled.delete(conn.id);
					// Skip connections that have since closed
					if (this.#connections.get(conn.id) === conn) {
						this.#persistOrClose(ws, conn);
					}
				});
			},
		});
		const objectId = this.ctx.id.toString();
		let live = liveConnections.get(objectId);
		if (!live) liveConnections.set(objectId, (live = new Set()));
		live.add(conn);
		return conn;
	}

	#relayFor(ws: WebSocket): WebSocketRelay {
		return {
			send(_id, data) {
				ws.send(data);
			},
			close(_id, code, reason) {
				ws.close(code ?? 1000, reason ?? "");
			},
		};
	}

	/**
	 * Save the connection's state in the socket's hibernation attachment. If
	 * it can't be saved, which in practice means it is over the attachment
	 * size limit, close the connection with 1011 (logging once): it would
	 * otherwise lose its data or subscriptions when the DO hibernates.
	 * Returns whether the state was saved.
	 */
	#persistOrClose(ws: WebSocket, conn: ShovelWebSocketConnection): boolean {
		const state = conn[kGetConnectionState]();
		// id, url and data never change for a connection; subscribedChannels is
		// the only field that does, so skip re-serializing when it's unchanged
		// (the common case — every data frame would otherwise re-persist).
		const signature = state.subscribedChannels.join("\n");
		if (this.#persistedChannels.get(state.id) === signature) return true;
		try {
			(ws as any).serializeAttachment(state satisfies WebSocketConnectionState);
			this.#persistedChannels.set(state.id, signature);
			return true;
		} catch (err) {
			if (!this.#oversized.has(state.id)) {
				this.#oversized.add(state.id);
				logger.error(
					"Closing WebSocket {id}: its state can't be saved for hibernation " +
						"(too large for the socket attachment?): {error}",
					{id: state.id, error: err},
				);
				try {
					conn.close(1011, "Connection data too large");
				} catch (_err) {
					// Already closed
				}
			}
			return false;
		}
	}

	/**
	 * Push-on-publish (RPC): the pubsub DO wakes us so cross-isolate publishes
	 * reach this DO's local BC subscribers even after hibernation. An RPC
	 * method, not a fetch route — the worker forwards accepted upgrade
	 * requests here with the client's own URL and headers, so a fetch-based control plane would let
	 * outside clients inject messages into every subscribed socket.
	 */
	async _shovelPublish(
		channel: string,
		data: unknown,
	): Promise<{stale: boolean}> {
		await this.#ensureRuntime();
		// Captured during #ensureRuntime (above) to avoid a dynamic import
		// on every cross-isolate publish; fall back if pubsub wasn't wired.
		const dispatch =
			this.#dispatchPubSub ??
			(await import("./pubsub.js"))._dispatchPubSubMessage;
		dispatch(channel, data);
		// Prune signal: only when this DO holds NO live sockets at all — an
		// evicted/gone subscriber whose registry entry lingered. #ensureRuntime
		// has already rehydrated hibernated sockets, so a live-but-hibernated
		// subscriber reports length > 0 and is never pruned.
		// stale means "prune my registry entry" — report it only when this
		// isolate truly has no interest in the channel: no live sockets, no
		// upgrade mid-flight (websocketopen may subscribe as soon as
		// acceptWebSocket runs), and no local BroadcastChannel subscriber (a module-scope
		// channel keeps localCallbacks populated with zero sockets, and a
		// wrongly-pruned entry is never re-asserted because later subscribes
		// see isFirstForChannel === false).
		const {_hasLocalSubscribers} = await import("./pubsub.js");
		return {
			stale:
				this.ctx.getWebSockets().length === 0 &&
				this.#pendingUpgrades === 0 &&
				!_hasLocalSubscribers(channel),
		};
	}

	/**
	 * Stage the connection the WORKER's fetch handler accepted with
	 * upgradeWebSocket(). An RPC method (binding-only, not externally
	 * reachable), so an attacker can't inject an establish. The worker then
	 * forwards the real upgrade request (see fetch) which materializes the
	 * socket and consumes this entry, matched by connection id.
	 */
	async prepareUpgrade(state: EstablishState): Promise<void> {
		// Sweep orphans first: the forwarded fetch consumes a staged entry
		// almost immediately, so anything older than the TTL is from an upgrade
		// whose forward never arrived (worker died / request aborted between
		// the two calls). Bounds the map without a timer.
		const now = Date.now();
		for (const [seenId, entry] of this.#pendingEstablish) {
			if (now - entry.at > ESTABLISH_TTL) this.#pendingEstablish.delete(seenId);
			else break; // Map preserves insertion order; the rest are newer.
		}
		this.#pendingEstablish.set(state.id, {state, at: now});
	}

	/**
	 * Materialize a WebSocket from state staged by prepareUpgrade(). This DO
	 * never runs the fetch handler — the worker does, in the stateless isolate
	 * — so the DO is only ever reached after a real upgradeWebSocket() call.
	 * The forwarded request is the client's original upgrade GET, so workerd
	 * threads the actual socket; the connection id header ties it to the
	 * staged state.
	 */
	async fetch(request: Request): Promise<Response> {
		const id = request.headers.get("x-shovel-conn-id");
		const entry = id ? this.#pendingEstablish.get(id) : undefined;
		if (!id || !entry) {
			// No matching staged upgrade — nothing else legitimately reaches
			// the DO's fetch (the handler runs in the worker now).
			return new Response("Not Found", {status: 404});
		}
		this.#pendingEstablish.delete(id);
		const staged = entry.state;

		// Count the upgrade BEFORE the first await: a cold wake's runtime init
		// spans many event-loop turns, and a publish landing in that window
		// must not see pendingUpgrades === 0 and prune us.
		this.#pendingUpgrades++;
		try {
			const payload = staged;
			const registration = await this.#ensureRuntime();
			const env = (this.env ?? {}) as Record<string, unknown>;
			return envStorage.run(env, () => {
				const pair = new WebSocketPair();
				const [client, server] = Object.values(pair) as [WebSocket, WebSocket];

				// Accept BEFORE persisting: workerd's documented order is
				// accept-then-serializeAttachment, and serializeAttachment on a
				// not-yet-accepted socket can throw.
				this.ctx.acceptWebSocket(server);
				this.#socketIds.set(server, payload.id);

				const conn = this.#createConnection(server, {
					id: payload.id,
					url: payload.url,
					data: payload.data,
				});
				if (this.#persistOrClose(server, conn)) {
					this.#connections.set(conn.id, conn);
					this.#dispatch(server, conn, (waitUntil) =>
						dispatchWebSocketOpen(registration, conn, waitUntil),
					);
				} else {
					// Without its attachment the connection would lose its data
					// when the DO hibernates, so it was refused (closed with
					// 1011) before any event: forget it
					conn._releaseSubscriptions();
					liveConnections.get(this.ctx.id.toString())?.delete(conn);
					this.#socketIds.delete(server);
					this.#oversized.delete(conn.id);
					this.#persistedChannels.delete(conn.id);
				}

				// Carry Set-Cookie values the handler set during the upgrade
				// onto the 101 handshake (auth/login flows rely on this).
				const handshakeHeaders = new Headers();
				for (const sc of payload.setCookies ?? []) {
					try {
						handshakeHeaders.append("Set-Cookie", sc);
					} catch (_err) {
						logger.warn("Dropping invalid Set-Cookie on upgrade");
					}
				}
				return new Response(null, {
					status: 101,
					webSocket: client,
					headers: handshakeHeaders,
				} as any);
			});
		} finally {
			this.#pendingUpgrades--;
		}
	}

	async webSocketMessage(
		ws: WebSocket,
		message: string | ArrayBuffer,
	): Promise<void> {
		const registration = await this.#ensureRuntime();

		// Resolve the connection id through the WeakMap-first helper (the
		// attachment is the fallback): an unreadable/cleared attachment must
		// not silently drop inbound frames while close still resolves, and
		// the cache avoids a structured-clone deserialization per frame.
		const id = this.#connectionId(ws);
		if (!id) {
			logger.warn("webSocketMessage without connection id — ignoring");
			return;
		}
		let conn = this.#connections.get(id);
		if (!conn) {
			conn = this.#buildConnectionFromSocket(ws) ?? undefined;
			if (conn) this.#connections.set(id, conn);
		}
		if (!conn || conn._isClosed()) return;
		if (!this.#queueLimit.add(id, message)) {
			closeOverloaded(conn);
			return;
		}

		return this.#dispatch(ws, conn, (waitUntil) => {
			this.#queueLimit.remove(id, message);
			return dispatchWebSocketMessage(registration, conn!, message, waitUntil);
		});
	}

	/**
	 * Run an open or message dispatch on the connection's ordered queue.
	 * Subscription changes, including ones made after an `await` in the
	 * handler, are saved as they happen by the connection's state hook (see
	 * #createConnection); the save after the dispatch is a backstop.
	 */
	#dispatch(
		ws: WebSocket,
		conn: ShovelWebSocketConnection,
		run: (waitUntil: (promise: Promise<unknown>) => void) => Promise<void>,
	): Promise<void> {
		const env = (this.env ?? {}) as Record<string, unknown>;
		const prev = this.#dispatchQueues.get(conn.id) ?? Promise.resolve();
		const next = prev
			.then(() =>
				envStorage.run(env, () =>
					// Extension promises (waitUntil, async listener returns) go
					// to ctx.waitUntil so the DO isn't torn down under them.
					run((p) => this.ctx.waitUntil(p)),
				),
			)
			.then(() => {
				if (this.#connections.get(conn.id) === conn) {
					this.#persistOrClose(ws, conn);
				}
			})
			.catch((err) =>
				logger.error("WebSocket dispatch failed: {error}", {error: err}),
			);
		this.#dispatchQueues.set(conn.id, next);
		return next;
	}

	async webSocketClose(
		ws: WebSocket,
		code: number,
		reason: string,
		wasClean: boolean,
	): Promise<void> {
		// Complete the closing handshake. Before compatibility date 2026-04-07
		// workerd does not answer a client's close frame for hibernatable
		// sockets, so the client would wait and then see 1006.
		try {
			// 1005 and 1006 are reserved and can't be sent in a close frame
			ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
		} catch (_err) {
			// Already closed
		}
		const registration = await this.#ensureRuntime();
		const id = this.#connectionId(ws);
		if (!id) return;
		return this.#finalizeClose(registration, ws, id, code, reason, wasClean);
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		logger.error("WebSocket error: {error}", {error});
		const registration = await this.#ensureRuntime();
		const id = this.#connectionId(ws);
		if (!id) return;
		// workerd may report `webSocketError` without a follow-up
		// `webSocketClose` on protocol/transport failures, so run the close path
		// here too. The #finalized guard makes whichever event arrives second a
		// no-op, so the user's `websocketclose` handler fires exactly once and
		// BC subscriptions are always released (via dispatchWebSocketClose).
		return this.#finalizeClose(
			registration,
			ws,
			id,
			1006,
			String(error),
			false,
		);
	}

	/**
	 * Resolve a socket's connection id: the in-memory WeakMap first (set at
	 * accept and rehydration — no per-frame deserialization, and immune to a
	 * cleared/corrupt attachment), the hibernation attachment as fallback.
	 * An unreadable attachment must not orphan the connection: close/error
	 * paths depend on this id to release subscriptions.
	 */
	#connectionId(ws: WebSocket): string | null {
		const cached = this.#socketIds.get(ws);
		if (cached) return cached;
		try {
			const state = (
				ws as any
			).deserializeAttachment() as WebSocketConnectionState;
			const id = state?.id ?? null;
			if (id) this.#socketIds.set(ws, id);
			return id;
		} catch (_err) {
			return null;
		}
	}

	/**
	 * Dispatch `websocketclose` exactly once for a connection and tear down all
	 * per-connection state. Shared by webSocketClose and webSocketError so an
	 * error-then-close (or close-then-error) sequence only closes once.
	 */
	#finalizeClose(
		registration: ShovelServiceWorkerRegistration,
		ws: WebSocket,
		id: string,
		code: number,
		reason: string,
		wasClean: boolean,
	): Promise<void> | void {
		if (this.#finalized.has(id)) return;
		const nowMs = Date.now();
		this.#finalized.set(id, nowMs);
		// TTL-keyed dedup. A close/error pair for one socket arrives within a
		// single teardown, so a 30s window covers any delayed second event;
		// evicting by AGE (not raw insertion count) means high lifetime churn
		// can't drop a still-relevant id and let websocketclose double-fire.
		const DEDUP_TTL = 30_000;
		for (const [seenId, at] of this.#finalized) {
			if (nowMs - at > DEDUP_TTL) this.#finalized.delete(seenId);
			else break; // Map preserves insertion order; rest are newer.
		}
		const conn =
			this.#connections.get(id) ?? this.#buildConnectionFromSocket(ws);
		if (!conn) {
			this.#cleanupConnection(id, null);
			return;
		}
		const env = (this.env ?? {}) as Record<string, unknown>;
		const prev = this.#dispatchQueues.get(id) ?? Promise.resolve();
		const next = prev
			.then(() =>
				envStorage.run(env, () =>
					dispatchWebSocketClose(registration, conn, code, reason, wasClean),
				),
			)
			.catch((err) =>
				logger.error("webSocketClose dispatch failed: {error}", {error: err}),
			)
			.finally(() => this.#cleanupConnection(id, conn));
		this.#dispatchQueues.set(id, next);
		return next;
	}

	#cleanupConnection(id: string, conn: ShovelWebSocketConnection | null): void {
		if (conn) liveConnections.get(this.ctx.id.toString())?.delete(conn);
		this.#queueLimit.clear(id);
		this.#connections.delete(id);
		this.#dispatchQueues.delete(id);
		this.#persistedChannels.delete(id);
		this.#oversized.delete(id);
	}
}
