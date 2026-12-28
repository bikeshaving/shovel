import {Database} from "@b9g/zen";
import BunDriver from "@b9g/zen/bun";
import {configure, type LogRecord, reset} from "@logtape/logtape";
import {afterEach, describe, expect, test} from "bun:test";

import {CustomDatabaseStorage, ZenDBFactory} from "../src/runtime.js";

const factories: ZenDBFactory[] = [];

interface Setup {
	zenDB: ZenDBFactory;
	stats: {created: number; closed: number};
}

function setup(): Setup {
	const stats = {created: 0, closed: 0};
	const zenDB = new ZenDBFactory(async (_name) => {
		stats.created++;
		const driver = new BunDriver(":memory:");
		return {
			db: new Database(driver),
			close: async () => {
				stats.closed++;
				await driver.close();
			},
		};
	});
	factories.push(zenDB);
	return {zenDB, stats};
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
	return promise.then(() => {
		throw new Error("expected a rejection");
	}, (err) => err);
}

afterEach(async () => {
	await Promise.all(factories.splice(0).map((zenDB) => zenDB.closeAll()));
});

describe("ZenDBFactory", () => {
	test("open() runs migrations, and open() without a version returns the connection", async () => {
		const {zenDB, stats} = setup();
		const versions: number[][] = [];
		const db = await zenDB.open("main", 2, (e) => {
			versions.push([e.oldVersion, e.newVersion]);
			e.waitUntil(e.db.exec`CREATE TABLE t (id INTEGER)`);
		});
		expect(versions).toEqual([[0, 2]]);
		expect(await zenDB.open("main")).toBe(db);
		expect(await zenDB.open("main", 2)).toBe(db);
		expect(stats.created).toBe(1);
	});

	test("open() without a version waits for an open in progress", async () => {
		const {zenDB, stats} = setup();
		const [a, b] = await Promise.all([
			zenDB.open("main", 1),
			zenDB.open("main"),
		]);
		expect(a).toBe(b);
		expect(stats.created).toBe(1);
	});

	test("open() without a version rejects if the database is not open", async () => {
		const {zenDB, stats} = setup();
		expect((await rejection(zenDB.open("main"))).name).toBe(
			"InvalidStateError",
		);
		await zenDB.open("main", 1);
		await zenDB.close("main");
		expect((await rejection(zenDB.open("main"))).name).toBe(
			"InvalidStateError",
		);
		expect(stats.created).toBe(1);
	});

	test("open() rejects another version, open or opening", async () => {
		const {zenDB} = setup();
		const opening = zenDB.open("main", 2);
		expect((await rejection(zenDB.open("main", 1))).name).toBe("VersionError");
		const db = await opening;
		expect((await rejection(zenDB.open("main", 3))).name).toBe("VersionError");
		// The open connection is unharmed
		expect(await zenDB.open("main")).toBe(db);
	});

	test("open() rejects versions that are not positive integers", async () => {
		const {zenDB, stats} = setup();
		for (const version of [0, -1, 1.5, NaN, Infinity]) {
			expect(await rejection(zenDB.open("main", version))).toBeInstanceOf(
				TypeError,
			);
		}
		expect(stats.created).toBe(0);
	});

	test("a failed migration closes the driver and can be retried", async () => {
		const {zenDB, stats} = setup();
		const failed = zenDB.open("main", 1, (e) => {
			e.waitUntil(Promise.reject(new Error("bad migration")));
		});
		const waiting = rejection(zenDB.open("main"));
		expect((await rejection(failed)).message).toContain("bad migration");
		expect((await waiting).message).toContain("bad migration");
		expect(stats.closed).toBe(1);
		await zenDB.open("main", 1);
		expect(stats.created).toBe(2);
	});

	test("concurrent close() calls close once", async () => {
		const {zenDB, stats} = setup();
		await zenDB.open("main", 1);
		await Promise.all([
			zenDB.close("main"),
			zenDB.close("main"),
			zenDB.closeAll(),
		]);
		expect(stats.closed).toBe(1);
	});
});

describe("self.databases", () => {
	test("shares connections with zenDB and warns once", async () => {
		const records: LogRecord[] = [];
		await configure({
			reset: true,
			sinks: {memory: (record) => records.push(record)},
			loggers: [
				{category: ["shovel"], sinks: ["memory"], lowestLevel: "warning"},
				{category: ["logtape", "meta"], sinks: []},
			],
		});
		try {
			const {zenDB, stats} = setup();
			const databases = new CustomDatabaseStorage(zenDB);
			const db = await zenDB.open("main", 1);
			expect(records).toHaveLength(0);

			expect(databases.get("main")).toBe(db);
			// As before, the version is ignored once the database is open
			expect(await databases.open("main", 5)).toBe(db);
			expect(stats.created).toBe(1);

			expect(records).toHaveLength(1);
			expect(records[0].message.join("")).toContain("self.zenDB");
		} finally {
			await reset();
		}
	});
});
