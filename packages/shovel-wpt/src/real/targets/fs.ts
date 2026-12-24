/**
 * Shovel's filesystem, as the origin private file system the tests ask for
 * with `navigator.storage.getDirectory()`.
 */

import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

import {
	ShovelDirectoryHandle,
	ShovelFileHandle,
	ShovelHandle,
} from "../../../../filesystem/src/index.js";
import {MemoryDirectory} from "../../../../filesystem/src/memory.js";
import {expose} from "../expose.js";
import {install as installIndexedDB} from "./indexeddb.js";

export async function install(backendName: string): Promise<void> {
	let root: FileSystemDirectoryHandle;
	if (backendName === "node") {
		const {NodeFSDirectory} =
			await import("../../../../filesystem/src/node-fs.js");
		root = new NodeFSDirectory(mkdtempSync(join(tmpdir(), "wpt-fs-")));
	} else {
		root = new MemoryDirectory("");
	}

	const globals = globalThis as any;
	if (typeof globals.navigator === "undefined") expose("navigator", {});
	Object.defineProperty(globals.navigator, "storage", {
		value: {getDirectory: async () => root},
		configurable: true,
	});

	// One file stores handles in a database, as an app on Shovel could
	await installIndexedDB("memory");

	// The package's handle classes, under the names the platform gives them
	expose("FileSystemHandle", ShovelHandle);
	expose("FileSystemFileHandle", ShovelFileHandle);
	expose("FileSystemDirectoryHandle", ShovelDirectoryHandle);
}
