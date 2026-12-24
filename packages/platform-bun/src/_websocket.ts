/* eslint-disable acrocase/acrocase -- connectionID is a field of the pool's WebSocket API */

/**
 * Bun WebSocket adapter for Shovel.
 *
 * Exposes `createBunWebSocketServer()` which returns the fetch/websocket
 * configuration to pass to `Bun.serve()`. The fetch callback handles regular
 * requests AND WebSocket upgrades; the websocket handlers bridge frames to
 * the Shovel runtime dispatch functions.
 *
 * Direct-mode only. Pool-mode forwarding lives in a separate module.
 *
 * Lessons baked in from prior PR:
 * - `websocketopen` is dispatched from `websocket.open`, first on the
 *   connection's ordered queue, once the socket is live; messages wait for
 *   its async work.
 * - Per-connection dispatch chain serializes messages in arrival order.
 * - Connection removal deferred until AFTER websocketclose handlers run.
 * - Binary frames preserve byteOffset/byteLength via buffer slicing.
 */

import {
	createOrderedDispatch,
	dispatchFetchEvent,
	dispatchRequest,
	dispatchWebSocketClose,
	dispatchWebSocketOpen,
	drainWebSocketMessageWork,
	errorToResponse,
	isWebSocketUpgradeRequest,
	kBindRelay,
	kGetUpgradeResult,
	type ShovelFetchEvent,
	type ShovelServiceWorkerRegistration,
	type ShovelWebSocketConnection,
	toArrayBuffer,
	type WebSocketRelay,
} from "@b9g/platform/runtime";
import {getLogger} from "@logtape/logtape";

const logger = getLogger(["shovel", "platform", "bun", "websocket"]);

/**
 * Largest message accepted, in bytes; a larger one closes the connection. This
 * is Bun's default, written out because the Node adapter matches it.
 */
const MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

/**
 * How much may be waiting to go out on a connection, in bytes. A client that
 * stops reading is disconnected when more is sent to it after that, as on
 * Node. (Bun's default is to drop messages without a word after 1 MiB.)
 */
const MAX_BUFFERED_AMOUNT = 16 * 1024 * 1024;

/**
 * Per-WebSocket attachment data stored on `ServerWebSocket.data`.
 * Keeps the runtime Connection reachable from Bun's websocket callbacks.
 */
export interface BunWebSocketData {
	connectionId: string;
}

/**
 * Pool-mode Bun adapter. Same shape as {@link createBunWebSocketServer} but
 * for the supervisor-side in multi-worker deployments: the supervisor owns
 * the Bun.serve, workers own the runtime Connections, and WS frames cross
 * the worker boundary via pool IPC.
 */
export function createBunPoolWebSocketAdapter(pool: {
	handleUpgradeRequest: (request: Request) => Promise<
		Response |
		{upgrade: true; connectionID: string; setCookieHeaders?: string[]}
	>;
	setWebSocketHandlers: (h: {
		sendFrame: (id: string, data: string | ArrayBuffer) => void;
		closeConnection: (id: string, code?: number, reason?: string) => void;
	}) => void;
	sendWebSocketOpen?: (id: string) => void;
	sendWebSocketMessage: (id: string, data: string | ArrayBuffer) => void;
	sendWebSocketClose: (
		id: string,
		code: number,
		reason: string,
		wasClean: boolean,
	) => void;
	handleRequest: (request: Request) => Promise<Response>;
}): {
	fetch: (request: Request, server: any) => Promise<Response | undefined>;
	websocket: {
		maxPayloadLength: number;
		backpressureLimit: number;
		closeOnBackpressureLimit: boolean;
		open(ws: any): void;
		message(ws: any, message: string | Buffer): void;
		close(ws: any, code: number, reason: string): void;
	};
	cleanup: () => Promise<void>;
} {
	const liveSockets = new Map<string, any>();

	// The worker dispatches websocketopen only after the ws:open sent from
	// `websocket.open`, so every frame it sends is for a live socket or one
	// that has since closed. Frames for an id with no socket are dropped.
	pool.setWebSocketHandlers({
		sendFrame(connectionID, data) {
			liveSockets.get(connectionID)?.send(data);
		},
		closeConnection(connectionID, code, reason) {
			liveSockets.get(connectionID)?.close(code ?? 1000, reason ?? "");
		},
	});

	const handleFetch = async (
		request: Request,
		server: any,
	): Promise<Response | undefined> => {
		if (!isWebSocketUpgradeRequest(request)) {
			try {
				return await pool.handleRequest(request);
			} catch (err) {
				return errorToResponse(err);
			}
		}

		let result:
			Response |
			{upgrade: true; connectionID: string; setCookieHeaders?: string[]};
		try {
			result = await pool.handleUpgradeRequest(request);
		} catch (err) {
			return errorToResponse(err);
		}

		if (result instanceof Response) {
			return result;
		}

		const upgradeHeaders = new Headers();
		if (result.setCookieHeaders?.length) {
			for (const sc of result.setCookieHeaders) {
				try {
					upgradeHeaders.append("Set-Cookie", sc);
				} catch (_err) {
					// A CR/LF-bearing value throws AFTER the worker registered
					// the connection; dropping the cookie beats leaking a
					// phantom connection with live subscriptions.
					logger.warn("Dropping invalid Set-Cookie on upgrade");
				}
			}
		}
		const ok = server.upgrade(request, {
			data: {connectionId: result.connectionID} satisfies BunWebSocketData,
			headers: upgradeHeaders,
		});
		if (!ok) {
			// The connection never opened: the worker drops it without
			// dispatching any event.
			pool.sendWebSocketClose(
				result.connectionID,
				1006,
				"Upgrade failed",
				false,
			);
			return new Response("WebSocket upgrade failed", {status: 500});
		}
		return undefined;
	};

	const websocket = {
		maxPayloadLength: MAX_MESSAGE_SIZE,
		backpressureLimit: MAX_BUFFERED_AMOUNT,
		closeOnBackpressureLimit: true,
		open(ws: any) {
			const data = ws.data as BunWebSocketData;
			liveSockets.set(data.connectionId, ws);
			// Before any ws:message, so websocketopen comes first
			pool.sendWebSocketOpen?.(data.connectionId);
		},
		message(ws: any, message: string | Buffer) {
			const data = ws.data as BunWebSocketData;
			let payload: string | ArrayBuffer;
			if (typeof message === "string") {
				payload = message;
			} else if (message instanceof ArrayBuffer) {
				payload = message;
			} else {
				const view = message as Uint8Array;
				payload = toArrayBuffer(view);
			}
			pool.sendWebSocketMessage(data.connectionId, payload);
		},
		close(ws: any, code: number, reason: string) {
			const data = ws.data as BunWebSocketData;
			liveSockets.delete(data.connectionId);
			pool.sendWebSocketClose(data.connectionId, code, reason, code !== 1006);
		},
	};

	return {
		fetch: handleFetch,
		websocket,

		/**
		 * Close every pooled socket and wait (bounded) for the close events to
		 * round-trip through sendWebSocketClose, so workers dispatch
		 * websocketclose before the server force-stops. Without this, Bun
		 * multi-worker shutdown killed sockets under the pool and user close
		 * handlers never ran.
		 */
		async cleanup() {
			for (const ws of liveSockets.values()) {
				try {
					ws.close(1001, "Server shutting down");
				} catch (_err) {
					/* best-effort */
				}
			}
			const deadline = Date.now() + 2000;
			while (liveSockets.size > 0 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
		},
	};
}

/**
 * Build the fetch+websocket config for Bun.serve. Returned value is a subset
 * of Bun.ServeOptions that you can spread into your `Bun.serve()` call:
 *
 * ```ts
 * const {fetch, websocket} = createBunWebSocketServer(registration);
 * Bun.serve({port: 3000, fetch, websocket});
 * ```
 */
export function createBunWebSocketServer(
	registration: ShovelServiceWorkerRegistration,
): {
	fetch: (request: Request, server: any) => Promise<Response | undefined>;
	websocket: {
		maxPayloadLength: number;
		backpressureLimit: number;
		closeOnBackpressureLimit: boolean;
		open(ws: any): void;
		message(ws: any, message: string | Buffer): void;
		close(ws: any, code: number, reason: string): void;
	};
	cleanup(): Promise<void>;
} {
	const connections = new Map<
		string,
		{conn: ShovelWebSocketConnection; ws: any | null}
	>();
	const {
		enqueue: enqueueDispatch,
		enqueueMessage,
		release: releaseDispatch,
		drain: drainDispatch,
	} = createOrderedDispatch();

	const handleFetch = async (
		request: Request,
		server: any,
	): Promise<Response | undefined> => {
		if (!isWebSocketUpgradeRequest(request)) {
			try {
				return await dispatchRequest(registration, request);
			} catch (err) {
				return errorToResponse(err);
			}
		}

		// User code first gets the connection in websocketopen, after
		// `websocket.open` rebinds the relay to the live socket, so nothing
		// can be sent or closed through this one.
		const relay: WebSocketRelay = {send() {}, close() {}};

		let event: ShovelFetchEvent;
		let response: Response | null;
		try {
			({event, response} = await dispatchFetchEvent(registration, request, {
				wsRelay: relay,
			}));
		} catch (err) {
			// A handler that throws, or rejects the promise it passed to
			// upgradeWebSocket(), gets the same HTTPError translation as
			// ordinary HTTP traffic.
			return errorToResponse(err);
		}

		const conn = event[kGetUpgradeResult]();
		if (!conn) {
			return response ?? new Response("Upgrade Required", {status: 426});
		}

		// Carry any Set-Cookie values the handler added via cookieStore onto
		// the 101 handshake. Bun's `server.upgrade` accepts a `headers` option
		// whose values are attached to the upgrade response.
		const upgradeHeaders = new Headers();
		if (event.cookieStore.hasChanges()) {
			let setCookies: string[];
			try {
				setCookies = event.cookieStore.getSetCookieHeaders();
			} catch (err) {
				// A cookie that can't be encoded, such as half a surrogate pair
				// cut from client input
				return errorToResponse(err);
			}
			for (const sc of setCookies) {
				try {
					upgradeHeaders.append("Set-Cookie", sc);
				} catch (_err) {
					// Headers.append throws on CR/LF-bearing values. Dropping the
					// cookie beats rejecting the upgrade.
					logger.warn("Dropping invalid Set-Cookie on upgrade");
				}
			}
		}
		connections.set(conn.id, {conn, ws: null});
		// Bun.serve.upgrade returns a boolean; we also store a small attachment
		// that the websocket.open callback will read to find the runtime conn.
		const ok = server.upgrade(request, {
			data: {connectionId: conn.id} satisfies BunWebSocketData,
			headers: upgradeHeaders,
		});
		if (!ok) {
			// Bun refused the handshake, typically because the request lacks
			// a valid Sec-WebSocket-Key or -Version. websocket.open will never
			// fire, so no event is dispatched; drop the connection.
			connections.delete(conn.id);
			conn._releaseSubscriptions();
			return new Response("WebSocket upgrade failed", {status: 500});
		}
		// Returning undefined tells Bun the request has been handed off.
		return undefined;
	};

	const websocket = {
		maxPayloadLength: MAX_MESSAGE_SIZE,
		backpressureLimit: MAX_BUFFERED_AMOUNT,
		closeOnBackpressureLimit: true,
		open(ws: any) {
			const data = ws.data as BunWebSocketData;
			const entry = connections.get(data.connectionId);
			if (!entry) {
				// Shouldn't happen — upgrade succeeded without a registered conn
				logger.warn("websocket.open for unknown connection: {id}", {
					id: data.connectionId,
				});
				ws.close(1011, "Server state lost");
				return;
			}
			entry.ws = ws;
			// Bind the connection's relay to the live socket.
			entry.conn[kBindRelay]({
				send(_id, payload) {
					ws.send(payload);
				},
				close(_id, code, reason) {
					ws.close(code ?? 1000, reason ?? "");
				},
			});
			enqueueDispatch(entry.conn.id, () =>
				dispatchWebSocketOpen(registration, entry.conn),
			);
		},
		message(ws: any, message: string | Buffer) {
			const data = ws.data as BunWebSocketData;
			const entry = connections.get(data.connectionId);
			if (!entry) return;
			let payload: string | ArrayBuffer;
			if (typeof message === "string") {
				payload = message;
			} else if (message instanceof ArrayBuffer) {
				payload = message;
			} else {
				// Uint8Array / Buffer — slice to preserve byteOffset/byteLength
				const view = message as Uint8Array;
				payload = toArrayBuffer(view);
			}
			enqueueMessage(registration, entry.conn, payload);
		},
		close(ws: any, code: number, reason: string) {
			const data = ws.data as BunWebSocketData;
			const entry = connections.get(data.connectionId);
			if (!entry) return;
			const wasClean = code !== 1006;
			enqueueDispatch(entry.conn.id, async () => {
				try {
					await dispatchWebSocketClose(
						registration,
						entry.conn,
						code,
						reason,
						wasClean,
					);
				} finally {
					connections.delete(entry.conn.id);
					releaseDispatch(entry.conn.id);
				}
			});
		},
	};

	return {
		fetch: handleFetch,
		websocket,
		async cleanup() {
			for (const [id, entry] of connections) {
				if (!entry.ws) {
					// Never-opened entry (accepted upgrade whose open callback
					// didn't fire): no close event will ever arrive — release it
					// directly instead of stalling the bounded wait below.
					entry.conn?._releaseSubscriptions();
					connections.delete(id);
					continue;
				}
				try {
					entry.ws.close(1001, "Server shutting down");
				} catch (_err) {
					/* best-effort */
				}
			}
			// websocketclose dispatches are enqueued from Bun's close callback,
			// which fires after the closing handshake — wait (bounded) for the
			// connections to unregister before draining, or user close handlers
			// race server/database shutdown (same fix as the Node adapter).
			const deadline = Date.now() + 2000;
			while (connections.size > 0 && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 20));
			}
			await drainDispatch();
			await drainWebSocketMessageWork();
		},
	};
}
