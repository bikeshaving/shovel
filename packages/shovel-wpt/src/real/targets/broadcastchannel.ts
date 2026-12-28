/** Shovel's BroadcastChannel, in place of the runtime's. */

import {createBroadcastScope} from "../../../../broadcastchannel/src/index.js";
import {expose} from "../expose.js";

export async function install(): Promise<void> {
	const scope = createBroadcastScope({origin: () => self.location.origin});
	expose("BroadcastChannel", scope.BroadcastChannel);
}
