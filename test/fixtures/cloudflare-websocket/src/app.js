self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	const upgrade = event.request.headers.get("upgrade");

	// Only /ws actually upgrades. A request with an Upgrade header to any
	// other path must NOT engage WebSocket machinery — the handler, not the
	// header, decides. (This is the DoS-relevant invariant: the Durable
	// Object is touched only when upgradeWebSocket() is actually called.)
	if (
		url.pathname === "/ws" &&
		upgrade &&
		upgrade.toLowerCase() === "websocket"
	) {
		// Decided asynchronously, as authentication would be
		event.upgradeWebSocket(
			Promise.resolve().then(() =>
				url.searchParams.get("token") === "bad"
					? new Response("Unauthorized", {status: 401})
					: {
							data: {
								name: url.searchParams.get("name") ?? "ada",
								// Too large for the hibernation attachment
								blob: url.searchParams.has("big")
									? "x".repeat(64 * 1024)
									: undefined,
							},
						},
			),
		);
		return;
	}

	event.respondWith(
		new Response("HTTP fallback", {
			headers: {"content-type": "text/plain"},
		}),
	);
});

// Live connections in this isolate, so one socket's handler can reach
// another's (only for exercising subscriptions made outside a connection's
// own dispatch)
const live = new Map();

// Enough long channel names to overflow the hibernation attachment
function subscribeTooMany(connection) {
	for (let i = 0; i < 64; i++) {
		connection.subscribe(`big:${i}:${"c".repeat(1024)}`);
	}
}

self.addEventListener("websocketopen", (event) => {
	const ws = event.source;
	live.set(ws.data.name, ws);
	if (ws.data.name === "watcher") ws.subscribe("closes");
	ws.subscribe("room:lobby");
	ws.send(JSON.stringify({type: "welcome", id: ws.id, name: ws.data.name}));
});

self.addEventListener("websocketmessage", (event) => {
	const [command, arg] = String(event.data).split(" ");
	if (command === "grow") {
		subscribeTooMany(event.source);
		return;
	}
	if (command === "grow-other") {
		subscribeTooMany(live.get(arg));
		event.source.send("grew " + arg);
		return;
	}
	event.source.send(`echo: ${event.data} from ${event.source.data.name}`);
});

// Close codes the server saw, for a "watcher" socket to report
const closes = new BroadcastChannel("closes");

self.addEventListener("websocketclose", (event) => {
	live.delete(event.source.data.name);
	closes.postMessage({closed: event.source.data.name, code: event.code});
});
