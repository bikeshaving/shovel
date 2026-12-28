/**
 * The Web Platform Tests for BroadcastChannel, run with the real
 * testharness.js. See src/real/suite.ts.
 */

import {defineSuite} from "../src/real/suite.js";

defineSuite("BroadcastChannel", {
	"broadcastchannel:local": "broadcastchannel.json",
});
