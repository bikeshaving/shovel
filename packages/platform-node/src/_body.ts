import type * as HTTP from "node:http";
import type {Socket} from "node:net";

/**
 * Write a response body to a connection, without ending it. Reads only as fast
 * as the client does, and stops when the client goes away: otherwise the rest
 * of the body, which may be endless, would collect in memory.
 */
export async function writeBody(
	destination: HTTP.ServerResponse | Socket,
	body: ReadableStream<Uint8Array>,
): Promise<void> {
	const reader = body.getReader();
	// A read that is waiting for data then finishes with `done`
	const cancel = () => {
		reader.cancel().catch(() => {});
	};
	if (destination.destroyed) {
		cancel();
		return;
	}
	let wake: (() => void) | null = null;
	const onDrain = () => wake?.();
	const onClose = () => {
		cancel();
		wake?.();
	};
	destination.on("drain", onDrain);
	destination.on("close", onClose);
	try {
		for (;;) {
			const {done, value} = await reader.read();
			if (done || destination.destroyed) return;
			if (!destination.write(value) && !destination.destroyed) {
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		}
	} finally {
		destination.off("drain", onDrain);
		destination.off("close", onClose);
	}
}
