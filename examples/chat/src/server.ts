/// <reference types="@b9g/platform" />
/**
 * Shovel WebSocket chat — single-room demo of the functional events API.
 *
 * Exercised concepts:
 *  - FetchEvent.upgradeWebSocket({data}) accepts the connection
 *  - websocketopen, websocketmessage and websocketclose, each with
 *    event.source: the connection, carrying its data
 *  - WebSocketConnection.subscribe(channel) — runtime-mediated, hibernation-safe
 *  - BroadcastChannel as the cross-isolate fanout primitive
 *
 * Runs on Node, Bun, and Cloudflare without changes.
 */

const ROOM = "room:lobby";
// One channel for the module's lifetime: BroadcastChannel instances register
// in a process-global map until close(), so constructing one per event leaks
// and makes every publish fan out to all prior instances.
const roomChannel = new BroadcastChannel(ROOM);

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);

	// WebSocket upgrade — accept, naming the user by a short id. A real app
	// would authenticate here: upgradeWebSocket() also takes a promise, and a
	// Response from it rejects the upgrade. A plain GET gets a 426.
	if (url.pathname === "/ws") {
		const user: User = {name: crypto.randomUUID().slice(0, 8)};
		event.upgradeWebSocket({data: user});
		return;
	}

	// HTTP — serve the chat page
	if (url.pathname === "/" || url.pathname === "/index.html") {
		event.respondWith(
			new Response(PAGE, {
				headers: {"content-type": "text/html; charset=utf-8"},
			}),
		);
		return;
	}

	event.respondWith(new Response("not found", {status: 404}));
});

type User = {name: string};

// Join the lobby. Objects posted on a channel reach sockets as JSON.
self.addEventListener("websocketopen", (event: WebSocketOpenEvent<User>) => {
	const {name} = event.source.data;
	event.source.subscribe(ROOM);
	event.source.send(
		JSON.stringify({type: "system", text: `Welcome — you are ${name}`}),
	);
	roomChannel.postMessage({type: "system", text: `${name} joined`});
});

self.addEventListener(
	"websocketmessage",
	(event: WebSocketMessageEvent<User>) => {
		// Parse the inbound text. If it's a chat message, fan it out to the room.
		let payload: {text?: string} | null = null;
		try {
			payload = typeof event.data === "string" ? JSON.parse(event.data) : null;
		} catch (_err) {
			return;
		}
		const text = String(payload?.text ?? "").slice(0, 500);
		if (!text) return;

		const {name} = event.source.data;
		roomChannel.postMessage({type: "message", from: name, text});
	},
);

self.addEventListener("websocketclose", (event: WebSocketCloseEvent<User>) => {
	const {name} = event.source.data;
	roomChannel.postMessage({type: "system", text: `${name} left`});
});

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>Shovel chat</title>
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, -apple-system, sans-serif; }
  body { max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
  h1 { margin: 0 0 0.25rem; font-size: 1.4rem; }
  p.sub { margin: 0 0 1.5rem; color: #888; font-size: 0.9rem; }
  #log {
    height: 60vh; overflow-y: auto; border: 1px solid #888;
    border-radius: 6px; padding: 0.75rem; font-family: ui-monospace, monospace;
    font-size: 0.92rem; line-height: 1.5;
  }
  #log div { margin-bottom: 0.25rem; }
  #log .system { color: #888; font-style: italic; }
  #log .me { color: #0a7; }
  form { display: flex; gap: 0.5rem; margin-top: 1rem; }
  input { flex: 1; padding: 0.5rem 0.75rem; font-size: 1rem;
          border: 1px solid #888; border-radius: 6px; background: transparent;
          color: inherit; }
  button { padding: 0.5rem 1.25rem; font-size: 1rem; border: 1px solid #888;
           border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button:hover { background: rgba(127,127,127,0.1); }
</style>
</head>
<body>
<h1>Shovel chat</h1>
<p class="sub">Open this page in two windows to see the same lobby.</p>
<div id="log"></div>
<form id="form">
  <input id="input" placeholder="type a message…" autocomplete="off" autofocus />
  <button>Send</button>
</form>
<script>
  const log = document.getElementById("log");
  const form = document.getElementById("form");
  const input = document.getElementById("input");

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(proto + "//" + location.host + "/ws");

  let myId = null;

  function append(text, cls) {
    const div = document.createElement("div");
    if (cls) div.className = cls;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
  }

  ws.addEventListener("open", () => append("● connected", "system"));
  ws.addEventListener("close", (e) =>
    append("● disconnected (" + e.code + ")", "system"),
  );
  ws.addEventListener("message", (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === "system") {
      // First system message is the welcome — capture our own id
      if (!myId && m.text && m.text.startsWith("Welcome")) {
        myId = m.text.split(" ").pop();
      }
      append(m.text, "system");
    } else if (m.type === "message") {
      const isMe = m.from === myId;
      append((isMe ? "you" : m.from) + ": " + m.text, isMe ? "me" : "");
    }
  });

  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    ws.send(JSON.stringify({text}));
    input.value = "";
  });
</script>
</body>
</html>
`;
