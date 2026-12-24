import {afterEach, expect, test} from "bun:test";

import {ServiceWorkerPool} from "../src/index.js";

/** A worker that becomes ready by itself, unless told to die first. */
class FakeWorker extends EventTarget {
	received: any[];
	terminated: boolean;

	constructor(behavior: "ready" | "dies" | "exiting" = "ready") {
		super();
		this.received = [];
		this.terminated = false;
		setTimeout(() => {
			if (behavior === "dies") {
				this.exit(1);
			} else {
				this.reply({type: "ready", exiting: behavior === "exiting"});
				if (behavior === "exiting") this.exit(0);
			}
		}, 0);
	}

	postMessage(message: any): void {
		if (this.terminated) return;
		this.received.push(message);
		if (message.type === "shutdown") {
			setTimeout(() => this.reply({type: "shutdown-complete"}), 0);
		}
	}

	terminate(): void {
		this.terminated = true;
		// Bun reports this exit too
		setTimeout(() => this.exit(0), 0);
	}

	reply(data: any): void {
		this.dispatchEvent(Object.assign(new Event("message"), {data}));
	}

	exit(code: number): void {
		this.terminated = true;
		this.dispatchEvent(Object.assign(new Event("close"), {code}));
	}
}

let pool: ServiceWorkerPool;

afterEach(() => pool.terminate());

async function start(
	workerCount: number,
	create: (index: number) => FakeWorker = () => new FakeWorker(),
	onFailure?: (error: Error) => void,
): Promise<FakeWorker[]> {
	const workers: FakeWorker[] = [];
	pool = new ServiceWorkerPool({
		workerCount,
		onFailure,
		createWorker: () => {
			const worker = create(workers.length);
			workers.push(worker);
			return worker as unknown as Worker;
		},
	}, "<unused>");
	await pool.init();
	return workers;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function respond(worker: FakeWorker, body: string): void {
	const {requestID} = worker.received
		.filter((message) => message.type === "request")
		.at(-1);
	worker.reply({
		type: "response",
		requestID,
		response: {status: 200, statusText: "OK", headers: [], body},
	});
}

test("a worker that dies is replaced, and only its requests fail", async () => {
	const workers = await start(2);
	const first = pool.handleRequest(new Request("http://localhost/1"));
	const second = pool.handleRequest(new Request("http://localhost/2"));
	await sleep(1);
	workers[0].exit(1);
	await expect(first).rejects.toThrow("Worker exited with code 1");
	respond(workers[1], "two");
	expect(await (await second).text()).toBe("two");

	await sleep(20);
	expect(workers).toHaveLength(3);
	expect(pool.workerCount).toBe(2);
});

test("requests wait for the replacement of the only worker", async () => {
	const workers = await start(1);
	workers[0].exit(1);
	const response = pool.handleRequest(new Request("http://localhost/"));
	await sleep(20);
	respond(workers[1], "ok");
	expect(await (await response).text()).toBe("ok");
});

test("a dead worker's WebSockets are closed", async () => {
	const workers = await start(1);
	const closed: unknown[] = [];
	pool.setWebSocketHandlers({
		sendFrame() {},
		closeConnection: (...args) => closed.push(args),
	});
	const upgrade = pool.handleUpgradeRequest(new Request("http://localhost/"));
	await sleep(1);
	const {requestID} = workers[0].received[0];
	// eslint-disable-next-line acrocase/acrocase -- a field of the pool's protocol
	workers[0].reply({type: "ws:upgrade", requestID, connectionID: "a"});
	await upgrade;
	workers[0].exit(1);
	expect(closed).toEqual([["a", 1011, "Worker exited"]]);
});

test("reloading and terminating don't start replacements", async () => {
	const workers = await start(2);
	await pool.reloadWorkers("<unused>");
	await sleep(20);
	expect(workers).toHaveLength(4);
	await pool.terminate();
	await sleep(20);
	expect(workers).toHaveLength(4);
});

test("a reload while a replacement is starting leaves one set of workers", async () => {
	const workers = await start(1);
	workers[0].exit(1);
	await pool.reloadWorkers("<unused>");
	await sleep(50);
	expect(pool.workerCount).toBe(1);
	expect(workers.filter((worker) => !worker.terminated)).toHaveLength(1);
});

test("a worker that announces its exit is not replaced", async () => {
	const workers = await start(1, () => new FakeWorker("exiting"));
	await sleep(20);
	expect(workers).toHaveLength(1);
});

test("a worker that exits while starting fails init() at once", async () => {
	await expect(start(1, () => new FakeWorker("dies"))).rejects.toThrow(
		"exited with code 1 before it was ready",
	);
});

test("a failed replacement is retried", async () => {
	const workers = await start(1, (index) =>
		new FakeWorker(index === 1 ? "dies" : "ready"),
	);
	workers[0].exit(1);
	await sleep(400);
	expect(workers).toHaveLength(3);
	expect(pool.ready).toBe(true);
});

test(
	"the pool gives up when no replacement starts, until it is reloaded",
	async () => {
		let broken = false;
		const failed = Promise.withResolvers<Error>();
		const workers = await start(
			1,
			() => new FakeWorker(broken ? "dies" : "ready"),
			failed.resolve,
		);
		broken = true;
		workers[0].exit(1);
		const waiting = pool.handleRequest(new Request("http://localhost/"));
		waiting.catch(() => {});
		expect((await failed.promise).message).toContain("No workers left");
		expect(workers).toHaveLength(6);
		await expect(waiting).rejects.toThrow("No workers left");
		await expect(pool.handleRequest(new Request("http://localhost/"))).rejects
			.toThrow("No workers left");

		broken = false;
		await pool.reloadWorkers("<unused>");
		expect(pool.ready).toBe(true);
	},
	10000,
);
