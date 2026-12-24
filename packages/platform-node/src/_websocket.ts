/* eslint-disable acrocase/acrocase -- connectionID is a field of the pool's WebSocket API */

/**
 * Node.js WebSocket adapter for Shovel.
 *
 * Installs a listener on an existing `http.Server` that handles
 * `Upgrade: websocket` requests by dispatching a fetch event with a
 * Shovel-provided relay. If the event calls `upgradeWebSocket()`, the
 * handshake is completed via the `ws` package and subsequent frames are
 * forwarded to `dispatchWebSocketMessage` / `dispatchWebSocketClose`.
 *
 * Direct-mode use. Pool-mode WebSocket forwarding lives in a separate
 * module (worker→supervisor IPC).
 *
 * Lessons carried over from prior PR (#82 review cycles):
 * - Dispatch `websocketopen` first on the connection's ordered queue, once
 *   the socket is live, so it (including its async work) runs before any
 *   message.
 * - Serialize per-connection dispatch so handlers observe messages in
 *   arrival order.
 * - Defer removing the connection from the local registry until AFTER
 *   `websocketclose` handlers run, so they can still reference it.
 */

import type * as HTTP from "node:http";
import type {Socket} from "node:net";

import {
	createOrderedDispatch,
	dispatchFetchEvent,
	dispatchWebSocketClose,
	dispatchWebSocketOpen,
	drainWebSocketMessageWork,
	errorToResponse,
	kBindRelay,
	kGetUpgradeResult,
	type ShovelFetchEvent,
	type ShovelServiceWorkerRegistration,
	type ShovelWebSocketConnection,
	toArrayBuffer,
	type WebSocketRelay,
} from "@b9g/platform/runtime";
import {getLogger} from "@logtape/logtape";

import {writeBody} from "./_body.js";
import {buildRequestURL} from "./_request-url.js";

const logger = getLogger(["shovel", "platform", "node", "websocket"]);

/**
 * Largest message accepted, in bytes; a larger one closes the connection with
 * 1009. The same as the Bun adapter's, and well under `ws`'s default of
 * 100 MiB, which lets one client make the server buffer that much per message.
 */
const MAX_MESSAGE_SIZE = 16 * 1024 * 1024;

/**
 * How much may be waiting to go out on a connection, in bytes. A client that
 * stops reading is disconnected when more is sent to it after that; otherwise
 * everything sent to it, such as each message in a busy channel, would stay in
 * the server's memory. The Bun adapter has the same limit.
 */
const MAX_BUFFERED_AMOUNT = 16 * 1024 * 1024;

/** Send on a `ws` socket, or drop it if its client isn't reading. */
function sendOrTerminate(
	ws: any,
	id: string,
	data: string | ArrayBuffer,
): void {
	if (ws.readyState !== ws.OPEN) return;
	if (ws.bufferedAmount > MAX_BUFFERED_AMOUNT) {
		logger.warn(
			"Disconnecting WebSocket {id}: its client is not reading ({bytes} bytes unsent)",
			{id, bytes: ws.bufferedAmount},
		);
		// Not close(): the close frame would wait behind the unsent data
		ws.terminate();
		return;
	}
	ws.send(data);
}

/**
 * Install an upgrade listener. Returns a cleanup function that removes the
 * listener and closes any still-open connections.
 */
export function attachNodeWebSocketHandler(
	httpServer: HTTP.Server,
	registration: ShovelServiceWorkerRegistration,
): () => Promise<void> {
	// Lazy-load `ws` so environments without it don't fail to import this module.
	let wsServerPromise: Promise<{WebSocketServer: any}> | null = null;
	const loadWs = () => {
		if (!wsServerPromise) wsServerPromise = import("ws");
		return wsServerPromise;
	};

	// Per-isolate registry of live connections. Allows cleanup on shutdown and
	// defense-in-depth lookup on close/message (we also receive the connection
	// object directly from dispatch, but storage makes shutdown clean).
	const connections = new Map<
		string,
		{conn: ShovelWebSocketConnection; ws: any}
	>();

	// Per-connection dispatch queues so messages are delivered in order.
	const {
		enqueue,
		enqueueMessage,
		release: releaseDispatch,
		drain: drainDispatch,
	} = createOrderedDispatch();

	const upgradeListener = async (
		req: HTTP.IncomingMessage,
		socket: Socket,
		head: Buffer,
	) => {
		// A hijacked socket has NO error listener until ws's handleUpgrade
		// attaches one — Node's HTTP server removes its own when upgrade
		// listeners exist. A client RST during the handler's awaits would
		// otherwise be an uncaughtException: remote, unauthenticated process
		// kill. Errors here are connection-fatal but never process-fatal.
		socket.on("error", (err: Error) => {
			logger.debug("Upgrade socket error: {error}", {error: err});
		});
		// Request construction can throw on hostile-but-parseable headers
		// (llhttp admits "Host: a b"; the WHATWG URL parser does not). The
		// listener is async and Node discards its promise, so an uncaught
		// throw here is an unhandled rejection (process-fatal by default)
		// AND a leaked hijacked socket.
		let request: Request;
		try {
			const url = buildRequestURL(
				req,
				socket.localAddress ?? "localhost",
				socket.localPort ?? 80,
			);
			const hasBody = req.method !== "GET" && req.method !== "HEAD";
			request = new Request(
				url,
				{
					method: req.method,
					headers: req.headers as HeadersInit,
					body: hasBody ? (req as any) : undefined,
					duplex: hasBody ? "half" : undefined,
				} as RequestInit,
			);
		} catch (_err) {
			writeErrorAndDestroy(socket, 400, "Bad Request");
			return;
		}

		// Track socket death from listener entry: a client that aborts during
		// a slow handler (before our later once("close") guard exists) must
		// not leave the accepted connection's resources leaking.
		let socketClosed = false;
		socket.once("close", () => {
			socketClosed = true;
		});

		// User code first gets the connection in websocketopen, after the
		// relay below is rebound to the live socket, so nothing can be sent
		// or closed through this one.
		const relay: WebSocketRelay = {send() {}, close() {}};

		let event: ShovelFetchEvent;
		let response: Response | null;
		try {
			({event, response} = await dispatchFetchEvent(registration, request, {
				wsRelay: relay,
			}));
		} catch (err) {
			// Preserve HTTPError statuses from auth/validation rejections —
			// matches the regular HTTP path. A bare 500 here would mask
			// 401/403/etc that the user code intentionally threw.
			writeResponseAndDestroy(socket, errorToResponse(err));
			return;
		}

		const conn = event[kGetUpgradeResult]();
		if (!conn) {
			// Handler did not upgrade — write whatever response was produced
			// (typically a 4xx from the handler) and close the socket.
			if (response) {
				writeResponseAndDestroy(socket, response);
			} else {
				writeErrorAndDestroy(socket, 426, "Upgrade Required");
			}
			return;
		}

		// Complete the handshake using `ws`.
		let wsModule;
		try {
			wsModule = await loadWs();
		} catch (err) {
			logger.error(
				"Failed to load `ws` package for WebSocket upgrade: {error}",
				{error: err},
			);
			writeErrorAndDestroy(socket, 500, "WebSocket support unavailable");
			return;
		}

		// Throws on a cookie that can't be encoded, such as half a surrogate
		// pair cut from client input
		let setCookies: string[];
		try {
			setCookies = event.cookieStore.hasChanges()
				? event.cookieStore.getSetCookieHeaders()
				: [];
		} catch (err) {
			writeResponseAndDestroy(socket, errorToResponse(err));
			return;
		}

		const wss = new wsModule.WebSocketServer({
			noServer: true,
			maxPayload: MAX_MESSAGE_SIZE,
		});
		// Carry any Set-Cookie values the handler added via cookieStore onto
		// the 101 handshake. `ws` exposes a "headers" event for adding raw
		// HTTP header lines before it writes the response.
		if (setCookies.length > 0) {
			wss.on("headers", (headers: string[]) => {
				for (const sc of setCookies) {
					if (!isHeaderSafe(sc)) {
						logger.warn("Dropping Set-Cookie with CR/LF on upgrade");
						continue;
					}
					headers.push(`Set-Cookie: ${sc}`);
				}
			});
		}
		// handleUpgrade destroys the socket without invoking the callback when
		// the client aborts mid-handshake — release the connection's resources
		// on socket close if the callback never ran, or its BC subscriptions
		// (and buffered frames) leak forever.
		if (socketClosed || socket.destroyed) {
			// Client aborted during dispatch/module load: handleUpgrade would
			// destroy the socket without invoking its callback, and our close
			// guard below would never have been attached.
			conn._releaseSubscriptions();
			releaseDispatch(conn.id);
			return;
		}
		let upgraded = false;
		socket.once("close", () => {
			if (!upgraded) {
				conn._releaseSubscriptions();
				releaseDispatch(conn.id);
			}
		});
		wss.handleUpgrade(req, socket, head, (ws: any) => {
			upgraded = true;
			connections.set(conn.id, {conn, ws});

			// Bind the connection's relay to the live socket.
			conn[kBindRelay]({
				send(id, data) {
					sendOrTerminate(ws, id, data);
				},
				close(_id, code, reason) {
					ws.close(code ?? 1000, reason ?? "");
				},
			});

			// First on the connection's queue, so it runs before any message
			enqueue(conn.id, () => dispatchWebSocketOpen(registration, conn));

			ws.on("message", (data: Buffer, isBinary: boolean) => {
				const payload = isBinary ? toArrayBuffer(data) : data.toString("utf8");
				enqueueMessage(registration, conn, payload);
			});

			ws.on("close", (code: number, reason: Buffer) => {
				enqueue(conn.id, async () => {
					try {
						await dispatchWebSocketClose(
							registration,
							conn,
							code,
							reason.toString("utf8"),
							// 1006 ("abnormal closure") is the only code RFC 6455
							// defines for a missing/incomplete close handshake;
							// every other code — including app-defined 4000-4999
							// — implies a close frame was exchanged cleanly.
							code !== 1006,
						);
					} finally {
						connections.delete(conn.id);
						releaseDispatch(conn.id);
					}
				});
			});

			ws.on("error", (err: Error) => {
				logger.error("WebSocket error: {error}", {error: err});
			});
		});
	};

	httpServer.on("upgrade", upgradeListener);

	return async () => {
		httpServer.off("upgrade", upgradeListener);
		// Close any still-open connections gracefully, and WAIT (bounded) for
		// their close events: the websocketclose dispatch is enqueued from the
		// ws "close" callback, which fires after the closing handshake — an
		// immediate drain would run before those tasks exist, and user close
		// handlers (presence removal, DB writes) would race server/database
		// shutdown.
		const closePromises: Array<Promise<void>> = [];
		for (const {ws} of connections.values()) {
			try {
				closePromises.push(
					new Promise<void>((resolve) => {
						ws.once("close", resolve);
						setTimeout(resolve, 2000);
					}),
				);
				ws.close(1001, "Server shutting down");
			} catch (_err) {
				/* best-effort */
			}
		}
		await Promise.allSettled(closePromises);
		// Terminate anything still open: a client that never answers the
		// close frame would otherwise hold its hijacked socket (and
		// httpServer.close()) hostage for ws's internal 30s timeout.
		for (const {ws} of connections.values()) {
			try {
				ws.terminate();
			} catch (_err) {
				/* best-effort */
			}
		}
		// Now the close dispatches are enqueued; drain them.
		await drainDispatch();
		await drainWebSocketMessageWork();
	};
}

/**
 * Pool-mode WS handler: supervisor owns the real socket; workers own the
 * runtime `ShovelWebSocketConnection`. Inbound frames are forwarded into
 * the pool, outbound frames arrive via the pool's `sendFrame` callback.
 */
export function attachNodePoolWebSocketHandler(
	httpServer: HTTP.Server,
	pool: {
		handleUpgradeRequest?: (request: Request) => Promise<
			Response | {upgrade: true; connectionID: string}
		>;
		setWebSocketHandlers?: (h: {
			sendFrame: (id: string, data: string | ArrayBuffer) => void;
			closeConnection: (id: string, code?: number, reason?: string) => void;
		}) => void;
		sendWebSocketOpen?: (id: string) => void;
		sendWebSocketMessage?: (id: string, data: string | ArrayBuffer) => void;
		sendWebSocketClose?: (
			id: string,
			code: number,
			reason: string,
			wasClean: boolean,
		) => void;
	},
): () => Promise<void> {
	if (typeof pool.handleUpgradeRequest !== "function") {
		// Pool without upgrade support: refuse the upgrade and destroy the
		// socket. (Node with NO upgrade listener destroys hijacked sockets
		// itself; a listener that does nothing would hold every spurious
		// Upgrade request open forever — an unauthenticated FD-exhaustion
		// vector.)
		const refuse = (_req: HTTP.IncomingMessage, socket: Socket) => {
			// Guard the hijacked socket (see the real listeners): writeError's
			// end() defers behind a microtask, so a client RST in that window
			// would hit a listener-less socket → uncaughtException.
			socket.on("error", () => {});
			writeErrorAndDestroy(socket, 426, "WebSocket upgrades not supported");
		};
		httpServer.on("upgrade", refuse);
		return async () => {
			httpServer.off("upgrade", refuse);
		};
	}
	let wsServerPromise: Promise<{WebSocketServer: any}> | null = null;
	const loadWs = () => {
		if (!wsServerPromise) wsServerPromise = import("ws");
		return wsServerPromise;
	};

	// connectionID → live ws socket
	const liveSockets = new Map<string, any>();

	// The worker dispatches websocketopen only after the ws:open this adapter
	// sends once the socket is live, so every frame it sends is for a live
	// socket or one that has since closed. Frames for an id with no socket
	// are dropped: there is nothing to buffer for.
	if (pool.setWebSocketHandlers) {
		pool.setWebSocketHandlers({
			sendFrame(connectionID, data) {
				const ws = liveSockets.get(connectionID);
				if (ws) sendOrTerminate(ws, connectionID, data);
			},
			closeConnection(connectionID, code, reason) {
				liveSockets.get(connectionID)?.close(code ?? 1000, reason ?? "");
			},
		});
	}

	const upgradeListener = async (
		req: HTTP.IncomingMessage,
		socket: Socket,
		head: Buffer,
	) => {
		// A hijacked socket has NO error listener until ws's handleUpgrade
		// attaches one — Node's HTTP server removes its own when upgrade
		// listeners exist. A client RST during the handler's awaits would
		// otherwise be an uncaughtException: remote, unauthenticated process
		// kill. Errors here are connection-fatal but never process-fatal.
		socket.on("error", (err: Error) => {
			logger.debug("Upgrade socket error: {error}", {error: err});
		});
		// Request construction can throw on hostile-but-parseable headers
		// (llhttp admits "Host: a b"; the WHATWG URL parser does not). The
		// listener is async and Node discards its promise, so an uncaught
		// throw here is an unhandled rejection (process-fatal by default)
		// AND a leaked hijacked socket.
		let request: Request;
		try {
			const url = buildRequestURL(
				req,
				socket.localAddress ?? "localhost",
				socket.localPort ?? 80,
			);
			const hasBody = req.method !== "GET" && req.method !== "HEAD";
			request = new Request(
				url,
				{
					method: req.method,
					headers: req.headers as HeadersInit,
					body: hasBody ? (req as any) : undefined,
					duplex: hasBody ? "half" : undefined,
				} as RequestInit,
			);
		} catch (_err) {
			writeErrorAndDestroy(socket, 400, "Bad Request");
			return;
		}

		// Track socket death from listener entry (see the direct-mode note).
		let socketClosed = false;
		socket.once("close", () => {
			socketClosed = true;
		});

		let result: any;
		try {
			result = await pool.handleUpgradeRequest!(request);
		} catch (err) {
			writeResponseAndDestroy(socket, errorToResponse(err));
			return;
		}

		if (result && typeof result === "object" && result.upgrade === true) {
			const connectionID = result.connectionID as string;
			const setCookieHeaders = result.setCookieHeaders as string[] | undefined;
			try {
				const wsModule = await loadWs();
				if (socketClosed || socket.destroyed) {
					// Client aborted while the worker was accepting: synthesize
					// the close now — the once("close") guard below would never
					// fire for an already-dead socket. The connection never
					// opened, so the worker drops it without any event.
					pool.sendWebSocketClose?.(
						connectionID,
						1006,
						"handshake aborted",
						false,
					);
					return;
				}
				const wss = new wsModule.WebSocketServer({
					noServer: true,
					maxPayload: MAX_MESSAGE_SIZE,
				});
				if (setCookieHeaders?.length) {
					wss.on("headers", (headers: string[]) => {
						for (const sc of setCookieHeaders) {
							if (!isHeaderSafe(sc)) {
								logger.warn("Dropping Set-Cookie with CR/LF on upgrade");
								continue;
							}
							headers.push(`Set-Cookie: ${sc}`);
						}
					});
				}
				// Mirror the direct-mode guard: handleUpgrade destroys the socket
				// without invoking the callback on a client abort or malformed
				// handshake. The worker already registered the connection —
				// synthesize a close so it drops it.
				let upgraded = false;
				socket.once("close", () => {
					if (!upgraded) {
						pool.sendWebSocketClose?.(
							connectionID,
							1006,
							"handshake aborted",
							false,
						);
					}
				});
				wss.handleUpgrade(req, socket, head, (ws: any) => {
					upgraded = true;
					liveSockets.set(connectionID, ws);
					// Before any ws:message, so websocketopen comes first
					pool.sendWebSocketOpen?.(connectionID);
					ws.on("message", (data: Buffer, isBinary: boolean) => {
						// ws keeps reading until the client answers a close
						if (ws.readyState !== ws.OPEN) return;
						const payload = isBinary
							? toArrayBuffer(data)
							: data.toString("utf8");
						pool.sendWebSocketMessage?.(connectionID, payload);
					});
					ws.on("close", (code: number, reason: Buffer) => {
						liveSockets.delete(connectionID);
						pool.sendWebSocketClose?.(
							connectionID,
							code,
							reason.toString("utf8"),
							// `code !== 1006` — see direct-mode close handler
							// above for rationale.
							code !== 1006,
						);
					});
					ws.on("error", (err: Error) => {
						logger.error("Pool WebSocket error: {error}", {error: err});
					});
				});
			} catch (err) {
				logger.error("Failed to complete pool WS handshake: {error}", {
					error: err,
				});
				// The worker has already accepted the upgrade. Synthesize a
				// close back through the pool so the worker drops the
				// connection instead of leaking it as a phantom.
				pool.sendWebSocketClose?.(
					connectionID,
					1011,
					"WebSocket handshake failed",
					false,
				);
				writeErrorAndDestroy(socket, 500, "WebSocket support unavailable");
			}
			return;
		}

		if (result instanceof Response) {
			writeResponseAndDestroy(socket, result);
		} else {
			writeErrorAndDestroy(socket, 426, "Upgrade Required");
		}
	};

	httpServer.on("upgrade", upgradeListener);

	return async () => {
		httpServer.off("upgrade", upgradeListener);
		const closePromises: Array<Promise<void>> = [];
		for (const ws of liveSockets.values()) {
			try {
				closePromises.push(
					new Promise<void>((resolve) => {
						ws.once("close", resolve);
						setTimeout(resolve, 2000);
					}),
				);
				ws.close(1001, "Server shutting down");
			} catch (_err) {
				/* best-effort */
			}
		}
		// Bounded wait so sendWebSocketClose round-trips reach the workers,
		// then terminate stragglers — a client that never answers the close
		// frame would hold httpServer.close() hostage for ws's 30s timeout.
		await Promise.allSettled(closePromises);
		for (const ws of liveSockets.values()) {
			try {
				ws.terminate();
			} catch (_err) {
				/* best-effort */
			}
		}
	};
}

/**
 * Raw 101-handshake headers bypass Headers validation, so header values must
 * be screened for CR/LF ourselves — an untrusted cookie path/domain reaching
 * serializeCookie verbatim would otherwise inject arbitrary response headers.
 */
function isHeaderSafe(value: string): boolean {
	return !/[\r\n]/.test(value);
}

/** How long a rejected upgrade's connection may go without activity, in ms. */
const REJECT_IDLE_TIMEOUT = 30_000;

/** How long the client has to close its side once the response is sent. */
const REJECT_LINGER = 1000;

/**
 * Answer an upgrade request with a plain HTTP response. We can't use
 * http.ServerResponse here because the socket is already hijacked for upgrade.
 */
function writeResponseAndDestroy(socket: Socket, response: Response): void {
	// Node's HTTP timeouts no longer apply to a hijacked socket, and ending our
	// side leaves it open until the client ends theirs. A client that never
	// does would hold a file descriptor for good.
	socket.setTimeout(REJECT_IDLE_TIMEOUT, () => socket.destroy());
	socket.once("finish", () => {
		// Not at once: destroying a socket with unread input resets the
		// connection, which can lose the response on its way to the client
		const timer = setTimeout(() => socket.destroy(), REJECT_LINGER);
		socket.once("close", () => clearTimeout(timer));
	});

	const {status} = response;
	const headerLines: string[] = [
		`HTTP/1.1 ${status} ${response.statusText || httpStatusText(status)}`,
		"Connection: close",
	];
	// The end of the connection marks the end of the body: a proxied
	// response's own length and encoding may not fit the body as decoded here.
	if (!response.body) headerLines.push("Content-Length: 0");
	response.headers.forEach((value, key) => {
		// Set-Cookie is handled below: Headers.forEach comma-joins repeated
		// values, which corrupts cookies (including any Expires date).
		const lower = key.toLowerCase();
		if (
			lower === "content-length" ||
			lower === "content-encoding" ||
			lower === "transfer-encoding" ||
			lower === "connection" ||
			lower === "set-cookie"
		) {
			return;
		}
		headerLines.push(`${key}: ${value}`);
	});
	for (const sc of response.headers.getSetCookie()) {
		if (!isHeaderSafe(sc)) continue;
		headerLines.push(`Set-Cookie: ${sc}`);
	}

	(async () => {
		socket.write(headerLines.join("\r\n") + "\r\n\r\n");
		if (response.body) await writeBody(socket, response.body);
		// end() rather than destroy(), so that what's written is flushed first
		socket.end();
	})().catch(() => socket.destroy());
}

function writeErrorAndDestroy(
	socket: Socket,
	status: number,
	message: string,
): void {
	// One HTTP/1.1 formatter: delegate so the framing (and its
	// flush-before-FIN behavior) has a single implementation.
	writeResponseAndDestroy(
		socket,
		new Response(message, {status, statusText: httpStatusText(status)}),
	);
}

function httpStatusText(status: number): string {
	switch (status) {
		case 200:
			return "OK";
		case 400:
			return "Bad Request";
		case 403:
			return "Forbidden";
		case 404:
			return "Not Found";
		case 426:
			return "Upgrade Required";
		case 500:
			return "Internal Server Error";
		default:
			return "";
	}
}
