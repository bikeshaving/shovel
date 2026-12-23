/**
 * Web Platform Dev Server
 *
 * Node.js HTTP server for development of browser Service Worker apps.
 * This file is dynamically imported and NEVER included in the browser bundle.
 *
 * Routes:
 * - /sw.js → the built Service Worker
 * - /__shovel/events → the current build's ID, sent again after each rebuild
 * - /__shovel/client.js → live reload; the worker adds it to the app's pages
 * - files in dist/public → static assets
 * - other page loads → HTML shell that registers the worker
 */

import {createHash} from "node:crypto";
import {readFile, realpath} from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import {isIP, type AddressInfo} from "node:net";
import {dirname, join, sep} from "node:path";
import type {DevServerOptions, DevServer} from "@b9g/platform/module";
import {getLogger} from "@logtape/logtape";
import mime from "mime";

const logger = getLogger(["shovel", "platform"]);

// ============================================================================
// PAGES
// ============================================================================

/**
 * Live reload. When the build changes, the page installs the new worker, waits
 * for it to take over, and reloads.
 *
 * The first message can already announce a new worker, if the build finished
 * between the page's load and this connection.
 */
const CLIENT_SCRIPT = `let build;

function settled(worker) {
	return new Promise((resolve) => {
		const check = () => {
			if (worker.state === "activated" || worker.state === "redundant") {
				resolve(worker.state);
			}
		};
		worker.addEventListener("statechange", check);
		check();
	});
}

async function update(next) {
	const changed = build !== undefined && build !== next;
	build = next;
	const registration = await navigator.serviceWorker?.getRegistration();
	if (registration) {
		await registration.update();
		const worker = registration.installing || registration.waiting;
		if (worker) {
			if ((await settled(worker)) === "activated") {
				location.reload();
			} else {
				console.error("[shovel] The new Service Worker could not be installed");
			}
			return;
		}
	}
	if (changed) location.reload();
}

function connect() {
	const events = new EventSource("/__shovel/events");
	events.addEventListener("build", (event) => {
		update(event.data).catch((error) => {
			console.error("[shovel] The Service Worker could not be updated:", error);
		});
	});
	events.addEventListener("error", () => {
		// The browser reconnects by itself unless it has given up
		if (events.readyState === EventSource.CLOSED) setTimeout(connect, 2000);
	});
}

connect();
`;

/**
 * The page the server sends when no worker has answered: on the first visit,
 * or when the app did not handle the URL.
 */
const SHELL = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shovel Dev</title>
<style>
	body { font-family: system-ui, sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; color: #666; background: #f5f5f5; }
</style>
</head>
<body>
<p id="status">Starting the Service Worker…</p>
<script type="module" src="/__shovel/client.js"></script>
<script type="module">
const RELOADED = "shovel:reloaded";
const show = (text) => { document.getElementById("status").textContent = text; };

async function start() {
	if (!("serviceWorker" in navigator)) {
		show(isSecureContext
			? "This browser does not support Service Workers."
			: "Service Workers need HTTPS or localhost. Open this page at http://localhost:" + location.port + ".");
		return;
	}
	// Read before the worker can claim the page: it controls this page only if
	// it was asked for it and did not answer
	if (navigator.serviceWorker.controller) {
		show("The app did not respond to " + location.pathname + ".");
		return;
	}
	const registration = await navigator.serviceWorker.register("/sw.js");
	const worker = registration.installing || registration.waiting || registration.active;
	await new Promise((resolve, reject) => {
		const check = () => {
			if (worker.state === "activated") resolve();
			if (worker.state === "redundant") reject(new Error("it could not be installed. See the console of the worker."));
		};
		worker.addEventListener("statechange", check);
		check();
	});
	// Not again, or a browser set to bypass the worker would reload forever
	if (sessionStorage.getItem(RELOADED)) {
		sessionStorage.removeItem(RELOADED);
		show("The Service Worker is running, but the browser does not use it for this page.");
		return;
	}
	sessionStorage.setItem(RELOADED, "1");
	location.reload();
}

start().catch((error) => {
	console.error(error);
	show("The Service Worker did not start: " + error.message);
});
</script>
</body>
</html>`;

// ============================================================================
// REQUESTS
// ============================================================================

/**
 * Whether a request's Host names this machine.
 *
 * Any website can point a DNS name of its own at a developer's machine and
 * then read responses as its own origin. It cannot do that with an IP address
 * or with localhost.
 */
function isAllowedHost(header: string | undefined, host: string): boolean {
	if (!header) return false;
	let hostname;
	try {
		({hostname} = new URL(`http://${header}`));
	} catch (error) {
		logger.debug("Invalid Host header: {error}", {error});
		return false;
	}
	return (
		hostname === "localhost" ||
		hostname.endsWith(".localhost") ||
		hostname === host.toLowerCase() ||
		isIP(hostname.replace(/^\[|\]$/g, "")) !== 0
	);
}

/** The decoded path of a request, or null if it is malformed */
function getPathname(req: IncomingMessage): string | null {
	try {
		const path = decodeURIComponent((req.url ?? "/").split("?", 1)[0]);
		return path.startsWith("/") && !path.includes("\0") ? path : null;
	} catch (error) {
		logger.debug("Invalid request path: {error}", {error});
		return null;
	}
}

/** Read a file inside `root`. Returns null if there is none at that path. */
async function readPublicFile(
	root: string,
	pathname: string,
): Promise<Buffer | null> {
	try {
		// Compare real paths, so neither ".." nor a symlink can leave the root
		const realRoot = await realpath(root);
		const file = await realpath(join(realRoot, pathname));
		if (!file.startsWith(realRoot + sep)) return null;
		return await readFile(file);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (["ENOENT", "ENOTDIR", "EISDIR", "ENAMETOOLONG"].includes(code)) {
			return null;
		}
		throw error;
	}
}

function isPageLoad(req: IncomingMessage): boolean {
	const mode = req.headers["sec-fetch-mode"];
	return mode
		? mode === "navigate"
		: !!req.headers.accept?.includes("text/html");
}

function getBaseURL(host: string, port: number): string {
	if (host === "0.0.0.0" || host === "::") host = "localhost";
	return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

/**
 * Create a development server for browser Service Worker apps.
 */
export async function createWebDevServer(
	options: DevServerOptions,
): Promise<DevServer> {
	const {port, host, workerPath} = options;

	// workerPath is e.g. dist/server/worker.js → public is dist/public
	const publicDir = join(dirname(dirname(workerPath)), "public");

	// Kept in memory because a failed rebuild deletes the file, and the last
	// good build should stay available until there is a new one
	let script: Buffer;
	let buildID: string;
	const load = async (path: string) => {
		script = await readFile(path);
		buildID = createHash("sha256").update(script).digest("hex").slice(0, 16);
	};
	await load(workerPath);

	const clients = new Set<ServerResponse>();
	const sendBuild = (client: ServerResponse) => {
		client.write(`event: build\ndata: ${buildID}\n\n`);
	};

	async function handle(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const send = (status: number, type: string, body: string | Buffer) => {
			res.writeHead(status, {
				"Content-Type": type,
				"Content-Length": Buffer.byteLength(body),
				// Names without a hash can change between builds
				"Cache-Control": "no-cache",
			});
			res.end(req.method === "HEAD" ? undefined : body);
		};

		if (!isAllowedHost(req.headers.host, host)) {
			send(
				403,
				"text/plain",
				"Forbidden host. Use localhost, an IP address, or the name given with --host.",
			);
			return;
		}
		if (req.method !== "GET" && req.method !== "HEAD") {
			send(405, "text/plain", "Method Not Allowed");
			return;
		}
		const pathname = getPathname(req);
		if (pathname === null) {
			send(400, "text/plain", "Bad Request");
			return;
		}

		if (pathname === "/sw.js") {
			send(200, "text/javascript", script);
			return;
		}
		if (pathname === "/__shovel/client.js") {
			send(200, "text/javascript", CLIENT_SCRIPT);
			return;
		}
		if (pathname === "/__shovel/events") {
			res.writeHead(200, {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
			});
			if (req.method === "HEAD") {
				res.end();
				return;
			}
			clients.add(res);
			res.on("close", () => clients.delete(res));
			sendBuild(res);
			return;
		}

		const file = await readPublicFile(publicDir, pathname);
		if (file) {
			const type = mime.getType(pathname) ?? "application/octet-stream";
			send(200, type, file);
		} else if (isPageLoad(req)) {
			send(200, "text/html", SHELL);
		} else {
			// Not the shell: the worker would store it as if it were the asset
			send(404, "text/plain", "Not Found");
		}
	}

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			logger.error("Dev server error: {error}", {error});
			if (!res.headersSent) {
				res.writeHead(500, {"Content-Type": "text/plain"});
			}
			res.end("Internal Server Error");
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	return {
		// The port is not the requested one if that was 0
		url: getBaseURL(host, (server.address() as AddressInfo).port),

		async reload(newWorkerPath: string) {
			await load(newWorkerPath);
			for (const client of clients) sendBuild(client);
		},

		async close() {
			const closed = new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
			// close() alone waits for browsers to drop their connections
			server.closeAllConnections();
			await closed;
		},
	};
}
