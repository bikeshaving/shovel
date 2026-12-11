/**
 * Runs the hand-written filesystem contract tests against MemoryDirectory and
 * NodeFSDirectory. The Web Platform Tests themselves run from fs-wpt.test.ts.
 */

import {runFilesystemTests} from "../src/runners/filesystem.js";
import {MemoryDirectory} from "../../filesystem/src/memory.js";
import {NodeFSDirectory} from "../../filesystem/src/node-fs.js";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

// Run the contract tests against MemoryDirectory
runFilesystemTests("MemoryDirectory", {
	getDirectory: () => new MemoryDirectory("test-root"),
	cleanup: async () => {
		// MemoryDirectory doesn't need cleanup - each test gets fresh instance
	},
});

// Run the contract tests against NodeFSDirectory
let nodeDirectoryTestDir: string | null = null;

runFilesystemTests("NodeFSDirectory", {
	getDirectory: async () => {
		// Create a temp directory for each test
		nodeDirectoryTestDir = await fs.mkdtemp(path.join(os.tmpdir(), "wpt-fs-"));
		return new NodeFSDirectory(nodeDirectoryTestDir);
	},
	cleanup: async () => {
		if (nodeDirectoryTestDir) {
			await fs.rm(nodeDirectoryTestDir, {recursive: true, force: true});
			nodeDirectoryTestDir = null;
		}
	},
});
