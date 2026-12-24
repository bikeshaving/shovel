const ROOM = "room:lobby";

self.addEventListener("fetch", (event) => {
	if (event.request.headers.get("upgrade")?.toLowerCase() === "websocket") {
		event.upgradeWebSocket();
		return;
	}
	event.respondWith(new Response("not found", {status: 404}));
});

self.addEventListener("websocketopen", (event) => {
	const ws = event.source;
	ws.subscribe(ROOM);
	ws.send(JSON.stringify({type: "ready", id: ws.id}));
});
