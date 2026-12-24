import {greeting} from "./greeting.js";

self.addEventListener("fetch", (event) => {
	event.respondWith(new Response(greeting));
});
