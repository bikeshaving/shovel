/**
 * A session a web page might run, bundled by portable.test.ts and evaluated
 * in a realm with no Node globals. The outcome is left on `__session__`.
 */
import {IDBFactory, IDBKeyRange, MemoryBackend} from "../../src/index.js";

function settle(request: any): Promise<any> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

async function run(): Promise<string> {
	const factory = new IDBFactory(new MemoryBackend());
	const open = factory.open("page", 1);
	open.onupgradeneeded = () => {
		const store = open.result.createObjectStore("notes", {
			keyPath: "id",
			autoIncrement: true,
		});
		store.createIndex("tag", "tag");
	};
	const db = await settle(open);
	const store = db.transaction("notes", "readwrite").objectStore("notes");
	await settle(
		store.add({tag: "a", when: new Date(0), bytes: new Uint8Array([1, 2])}),
	);
	await settle(store.add({tag: "b", seen: new Map([["k", 1]])}));
	const byTag = await settle(store.index("tag").get("b"));
	const count = await settle(store.count(IDBKeyRange.lowerBound(1)));
	const first = await settle(store.get(1));
	return JSON.stringify({
		id: byTag.id,
		seen: byTag.seen.get("k"),
		count,
		when: first.when.getTime(),
		bytes: Array.from(first.bytes),
	});
}

(globalThis as any).__session__ = run();
