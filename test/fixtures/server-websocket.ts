/// <reference types="@b9g/platform" />
self.addEventListener("fetch", (event) => {
	if (event.request.headers.get("upgrade") === "websocket") {
		event.upgradeWebSocket();
		return;
	}
	event.respondWith(
		new Response("dev http", {
			headers: {"content-type": "text/plain"},
		}),
	);
});

self.addEventListener("websocketopen", (event) => {
	const ws = event.source;
	ws.send("dev welcome");
});

self.addEventListener("websocketmessage", (event) => {
	event.source.send("dev echo: " + event.data);
});
