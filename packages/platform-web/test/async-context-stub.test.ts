import {test, expect, describe, afterAll} from "bun:test";
import {
	AsyncContext,
	AsyncSnapshot,
	AsyncVariable,
} from "../src/async-context-stub.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("without a native AsyncContext", () => {
	test("a value is visible inside run()", () => {
		const variable = new AsyncVariable<string>({name: "v"});
		expect(variable.name).toBe("v");
		expect(variable.get()).toBeUndefined();
		const result = variable.run(
			"outer",
			(suffix: string) => {
				const inner = variable.run("inner", () => variable.get());
				return [inner, variable.get() + suffix];
			},
			"!",
		);
		expect(result).toEqual(["inner", "outer!"]);
		expect(variable.get()).toBeUndefined();
	});

	test("the value is restored when the callback throws", () => {
		const variable = new AsyncVariable<string>();
		expect(() =>
			variable.run("a", () => {
				throw new Error("no");
			}),
		).toThrow("no");
		expect(variable.get()).toBeUndefined();
	});

	test("defaultValue is returned by get() but not getStore()", () => {
		const variable = new AsyncVariable<string>({defaultValue: "default"});
		expect(variable.get()).toBe("default");
		expect(variable.getStore()).toBeUndefined();
	});

	test("a concurrent run never sees another one's value", async () => {
		const variable = new AsyncVariable<number>();
		const seen: Array<number | undefined> = [];
		await Promise.all(
			Array.from({length: 20}, (_, i) =>
				variable.run(i, async () => {
					expect(variable.get()).toBe(i);
					for (let turn = 0; turn < 5; turn++) {
						await (turn % 2 ? sleep(i % 3) : null);
						seen.push(variable.get());
						// Another run in the middle of this one's continuations
						variable.run(-1, () => {});
					}
				}),
			),
		);
		expect(seen).toHaveLength(100);
		expect(new Set(seen)).toEqual(new Set([undefined]));
	});

	test("a snapshot carries values over an await", async () => {
		const a = new AsyncContext.Variable<string>();
		const b = new AsyncContext.Variable<string>();
		const results = await a.run("a", async () => {
			const snapshot = new AsyncSnapshot();
			const wrapped = AsyncSnapshot.wrap(function (this: string, x: number) {
				return [this, x, a.get()];
			});
			await sleep(1);
			return b.run("b", () => [
				a.get(),
				snapshot.run((x: number) => [x, a.get(), b.get()], 1),
				b.get(),
				wrapped.call("this", 2),
			]);
		});
		expect(results).toEqual([
			undefined,
			[1, "a", undefined],
			"b",
			["this", 2, "a"],
		]);
	});
});

describe("with a native AsyncContext", () => {
	const root = globalThis as {AsyncContext?: unknown};

	afterAll(() => {
		delete root.AsyncContext;
	});

	test("the native one is used, so values survive an await", async () => {
		// The Node version of the package stands in for the browser's
		const {AsyncContext: native} = await import("@b9g/async-context");
		root.AsyncContext = native;
		// @ts-expect-error The query makes this a second copy of the module
		const module = await import("../src/async-context-stub.js?native");
		const {AsyncVariable: Variable, AsyncSnapshot: Snapshot} =
			module as typeof import("../src/async-context-stub.js");

		const variable = new Variable<string>({defaultValue: "default"});
		const values = await Promise.all(
			["a", "b"].map((value) =>
				variable.run(value, async () => {
					await sleep(2);
					const read = Snapshot.wrap(() => variable.get());
					return [variable.get(), variable.run("other", read)];
				}),
			),
		);
		expect(values).toEqual([
			["a", "a"],
			["b", "b"],
		]);
		expect(variable.get()).toBe("default");
	});
});
