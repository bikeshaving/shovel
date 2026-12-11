/**
 * The Web Platform Tests for the File System API, run with the real
 * testharness.js against the memory and Node directories. See
 * src/real/suite.ts.
 */

import {defineSuite} from "../src/real/suite.js";

defineSuite("File System", {
	"fs:memory": "fs-memory.json",
	"fs:node": "fs-node.json",
});
