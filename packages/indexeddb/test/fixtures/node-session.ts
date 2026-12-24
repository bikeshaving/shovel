/**
 * Run by node.test.ts under Node, bundled: writes through SQLiteBackend,
 * reopens the files with a new backend, and prints what it reads back.
 */

import {IDBFactory, IDBKeyRange} from "../../src/index.js";
import {SQLiteBackend} from "../../src/sqlite.js";

const directory = process.argv[2];

function request<T>(
	req: {result: T; onsuccess: any; onerror: any; error: any},
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

async function open(): Promise<any> {
	const factory = new IDBFactory(new SQLiteBackend(directory));
	const req = factory.open("app", 1);
	req.onupgradeneeded = () => {
		const store = req.result.createObjectStore("people", {keyPath: "id"});
		store.createIndex("age", "age");
	};
	return request(req);
}

let db = await open();
const tx = db.transaction("people", "readwrite");
const store = tx.objectStore("people");
store.put({
	id: 1,
	name: "Ada",
	age: 36,
	born: new Date(Date.UTC(1815, 11, 10)),
});
store.put({id: 2, name: "Alan", age: 41, tags: new Set(["math"])});
store.put({id: 3, name: "Grace", age: 85, bytes: new Uint8Array([1, 2, 3])});
await new Promise((resolve) => (tx.oncomplete = resolve));
db.close();

// A fresh backend over the same files: what was written must be on disk
db = await open();
const people = db.transaction("people").objectStore("people");
const adults = await request<any[]>(
	people.index("age").getAll(IDBKeyRange.bound(30, 50)),
);
const grace = await request<any>(people.get(3));
const ada = await request<any>(people.get(1));
const alan = await request<any>(people.get(2));
db.close();

process.stdout.write(
	JSON.stringify({
		adults: adults.map((person) => person.name),
		born: ada.born instanceof Date ? ada.born.toISOString() : null,
		tags: alan.tags instanceof Set ? [...alan.tags] : null,
		bytes: grace.bytes instanceof Uint8Array ? [...grace.bytes] : null,
	}),
);
