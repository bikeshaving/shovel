import {describe, expect, it} from "bun:test";

import {
	IDBCursor,
	IDBDatabase,
	IDBFactory,
	IDBKeyRange,
	IDBObjectStore,
	IDBOpenDBRequest,
	IDBRequest,
	IDBTransaction,
	IDBVersionChangeEvent,
	MemoryBackend,
} from "../src/index.js";

function settle(request: any): Promise<any> {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

describe("interface objects", () => {
	it("IDBFactory is constructed with a backend and nothing else", () => {
		expect(new IDBFactory(new MemoryBackend())).toBeInstanceOf(IDBFactory);
		expect(() => new (IDBFactory as any)()).toThrow(TypeError);
		expect(() => (IDBFactory as any)(new MemoryBackend())).toThrow(TypeError);
		expect(IDBFactory.length).toBe(0);
	});

	it("the other interfaces cannot be constructed", () => {
		for (const Interface of [
			IDBDatabase,
			IDBTransaction,
			IDBObjectStore,
			IDBRequest,
			IDBOpenDBRequest,
			IDBCursor,
			IDBKeyRange,
		]) {
			expect(() => new (Interface as any)()).toThrow(TypeError);
			expect(Interface.length).toBe(0);
		}
	});

	it("objects made internally are instances of the public interfaces", async () => {
		const factory = new IDBFactory(new MemoryBackend());
		const open = factory.open("db", 1);
		expect(open).toBeInstanceOf(IDBOpenDBRequest);
		expect(open).toBeInstanceOf(IDBRequest);
		expect(open).toBeInstanceOf(EventTarget);
		open.onupgradeneeded = () => {
			const store = open.result.createObjectStore("store");
			expect(store).toBeInstanceOf(IDBObjectStore);
			expect(store.constructor).toBe(IDBObjectStore);
			expect(open.transaction).toBeInstanceOf(IDBTransaction);
		};
		const db = await settle(open);
		expect(db).toBeInstanceOf(IDBDatabase);
		expect(Object.prototype.toString.call(db)).toBe("[object IDBDatabase]");
		expect(IDBKeyRange.only(1)).toBeInstanceOf(IDBKeyRange);
	});

	it("attributes are enumerable getters on the prototype", () => {
		const range = IDBKeyRange.bound(1, 2);
		expect(Object.keys(range)).toEqual([]);
		const keys: string[] = [];
		for (const key in range) keys.push(key);
		expect(keys).toEqual(
			expect.arrayContaining(["lower", "upper", "lowerOpen", "upperOpen"]),
		);
		expect(() => (IDBKeyRange.prototype as any).lower).toThrow(TypeError);
	});

	it("IDBVersionChangeEvent takes an optional init", () => {
		const bare = new IDBVersionChangeEvent("versionchange");
		expect([bare.oldVersion, bare.newVersion]).toEqual([0, null]);
		const full = new IDBVersionChangeEvent("versionchange", {
			oldVersion: 1,
			newVersion: 2,
		});
		expect([full.oldVersion, full.newVersion]).toEqual([1, 2]);
		expect(full).toBeInstanceOf(Event);
		expect(IDBVersionChangeEvent.length).toBe(1);
	});
});

describe("open() after an upgrade", () => {
	it("success comes after promise reactions queued during upgradeneeded", async () => {
		const factory = new IDBFactory(new MemoryBackend());
		const order: string[] = [];
		const open = factory.open("db", 1);
		let upgraded: Promise<void> = Promise.resolve();
		open.onupgradeneeded = () => {
			open.result.createObjectStore("store");
			// A chain of reactions, as an async function awaiting would make
			upgraded = Promise.resolve()
				.then(() => {})
				.then(() => {})
				.then(() => {})
				.then(() => {})
				.then(() => {
					order.push("reactions");
				});
		};
		const done = new Promise<void>((resolve) => {
			open.onsuccess = () => {
				order.push("success");
				resolve();
			};
		});
		await done;
		await upgraded;
		expect(order).toEqual(["reactions", "success"]);
	});

	it("success comes before requests made in the upgrade's complete handler", async () => {
		const factory = new IDBFactory(new MemoryBackend());
		const order: string[] = [];
		const open = factory.open("db", 1);
		const counted = new Promise<void>((resolve) => {
			open.onupgradeneeded = () => {
				const db = open.result;
				db.createObjectStore("store");
				open.transaction!.oncomplete = () => {
					order.push("complete");
					const count = db.transaction("store").objectStore("store").count();
					count.onsuccess = () => {
						order.push("count");
						resolve();
					};
				};
			};
		});
		open.onsuccess = () => order.push("success");
		await counted;
		expect(order).toEqual(["complete", "success", "count"]);
	});
});
