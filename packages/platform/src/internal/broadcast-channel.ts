/**
 * The BroadcastChannel that apps see, from @b9g/broadcastchannel, and what
 * carries its messages out of this isolate: a backend such as Redis, or else
 * the postMessage relay between a server's workers.
 */

import {
	type BroadcastChannel,
	createBroadcastScope,
} from "@b9g/broadcastchannel";

import type {BroadcastChannelBackend} from "./broadcast-channel-backend.js";

type Relay = (channelName: string, data: unknown) => void;

let relay: Relay | null = null;
let backend: BroadcastChannelBackend | null = null;

// workerd drops a timer when the request that set it ends, and the message
// with it, so there a message is a microtask.
const isWorkerd = globalThis.navigator?.userAgent === "Cloudflare-Workers";

const {setImmediate} = globalThis;

function queueTask(callback: () => void): void {
	if (isWorkerd) queueMicrotask(callback);
	else if (typeof setImmediate === "function") setImmediate(callback);
	else setTimeout(callback, 0);
}

/** How many messages are on their way to a channel of this isolate. */
let queued = 0;

const scope = createBroadcastScope({
	queueTask(callback) {
		queued++;
		queueTask(() => {
			queued--;
			callback();
		});
	},
});

export type ShovelBroadcastChannel = BroadcastChannel;
export const ShovelBroadcastChannel = scope.BroadcastChannel;

/**
 * Set the relay function for cross-worker message forwarding.
 * Called by startWorkerMessageLoop or Bun worker template.
 */
export function setBroadcastChannelRelay(fn: Relay): void {
	relay = fn;
	updateTransport();
}

/**
 * @internal Wait until the messages already posted have reached their
 * channels, and those that their listeners post in turn, up to `timeout` ms.
 * For shutdown: a listener may write to a database that is about to close.
 */
export async function drainBroadcastMessages(timeout: number): Promise<void> {
	const deadline = performance.now() + timeout;
	while (queued > 0 && performance.now() < deadline) {
		await new Promise<void>((resolve) => queueTask(resolve));
	}
}

/**
 * Deliver a message from relay/backend to all local instances on a channel.
 * Does NOT re-relay — prevents infinite loops.
 */
export function deliverBroadcastMessage(
	channelName: string,
	data: unknown,
): void {
	scope.deliver(channelName, data);
}

// Whether a backend is currently installed (adapters use this to avoid
// clobbering a more capable backend installed by another entrypoint in the
// same isolate — e.g. the WS DO's id-carrying backend vs the worker fetch
// handler's null-id one).
export function hasBroadcastChannelBackend(): boolean {
	return backend !== null;
}

/**
 * Set a pluggable backend for cross-process BroadcastChannel relay.
 * When set, publish goes through the backend instead of postMessage relay.
 *
 * Every live channel moves to the new backend: those made before any backend
 * existed (a module-scope `new BroadcastChannel(...)` runs at module
 * evaluation), and those on a previous one (Cloudflare installs a null-id
 * backend on the first HTTP request, then the WS DO installs one carrying its
 * DO id).
 */
export function setBroadcastChannelBackend(b: BroadcastChannelBackend): void {
	backend = b;
	updateTransport();
}

function updateTransport(): void {
	if (backend) {
		scope.setTransport(backend);
	} else if (relay) {
		// Messages from other workers come in by deliverBroadcastMessage()
		scope.setTransport({publish: relay, subscribe: () => () => {}});
	} else {
		scope.setTransport(null);
	}
}
