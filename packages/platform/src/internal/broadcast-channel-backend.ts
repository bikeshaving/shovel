/**
 * BroadcastChannel Backend Interface
 *
 * Pluggable backend for cross-process/cross-machine BroadcastChannel relay.
 * When configured, replaces the postMessage relay (the backend handles both
 * cross-worker and cross-process pub/sub).
 */

import type {BroadcastTransport} from "@b9g/broadcastchannel";

export interface BroadcastChannelBackend extends BroadcastTransport {
	/** Cleanup connections */
	dispose(): Promise<void>;
}
