/** What the Web Platform Tests' data in wpt.test.ts does not cover. */

import {describe, expect, test} from "bun:test";

import {URL, URLSearchParams} from "../src/index.js";

describe("URL", () => {
	test("the fast path accepts only what is already serialized", () => {
		const cases: Array<[input: string, href: string]> = [
			["http://a.example/b\\c", "http://a.example/b/c"],
			["http://a.example/b/../c", "http://a.example/c"],
			["http://a.example/b/%2E%2e", "http://a.example/"],
			["http://a.example/.well-known/x", "http://a.example/.well-known/x"],
			["http://a.example/...", "http://a.example/..."],
			["http://a.example:80/", "http://a.example/"],
			["http://a.example:80", "http://a.example/"],
			["https://a.example:80", "https://a.example:80/"],
			["http://a.example:8080", "http://a.example:8080/"],
			["http://a.example?q", "http://a.example/?q"],
			["http://a.example/?q='", "http://a.example/?q=%27"],
			["http://a.example/#`", "http://a.example/#%60"],
			["http://a.example/^", "http://a.example/%5E"],
			["http://A.example/", "http://a.example/"],
			["http://1.2.3/", "http://1.2.0.3/"],
			["http://a.0x10/", ""],
			["http://a.example/\n", "http://a.example/"],
			["http://a.example\n", "http://a.example/"],
		];
		for (const [input, href] of cases) {
			expect(URL.parse(input)?.href ?? "").toBe(href);
			expect(URL.canParse(input)).toBe(href !== "");
			if (href) expect(new URL(input).href).toBe(href);
		}
	});

	test("resolving a clean path keeps only the base's origin", () => {
		const base = "https://user:pass@a.example:8080/b/c?d#e";
		expect(new URL("/x?y#z", base).href).toBe(
			"https://user:pass@a.example:8080/x?y#z",
		);
		expect(new URL("/x\\y", base).pathname).toBe("/x/y");
		expect(new URL("//other/x", base).href).toBe("https://other/x");
	});

	test("changing one URL leaves others made from the same strings alone", () => {
		const url = new URL("https://a.example/b?c=1");
		const relative = new URL("/d", url.href);
		url.host = "other";
		url.searchParams.set("c", "2");
		expect(url.href).toBe("https://other/b?c=2");
		expect(relative.href).toBe("https://a.example/d");
	});

	test("works with the runtime's own classes", () => {
		// Bun's types want a toJSON() on searchParams, which is not standard
		const url = new URL("https://a.example/b?c=1") as unknown as globalThis.URL;
		expect(new globalThis.URL(url).href).toBe(url.href);
		expect(new Request(url).url).toBe(url.href);
		expect(JSON.stringify({url})).toBe('{"url":"https://a.example/b?c=1"}');
		expect(new URL(new globalThis.URL("https://a.example/")).host).toBe(
			"a.example",
		);
		expect([...new globalThis.URLSearchParams(url.searchParams)]).toEqual([
			["c", "1"],
		]);
	});

	test("takes linear time on long hostile input", () => {
		const long = 100_000;
		const inputs = [
			`http://${"a.".repeat(20_000)}!/${"/.a".repeat(20_000)}\\`,
			`http://a.example/${" ".repeat(long)}x`,
			`http://a.example/${"\x01".repeat(long)}x`,
			`${" ".repeat(long)}http://a.example/${" ".repeat(long)}`,
			`foo:${" ".repeat(long)}x`,
			`foo:x${" ".repeat(long)}?${" ".repeat(long)}x`,
		];
		for (const input of inputs) {
			const start = performance.now();
			const url = URL.parse(input);
			expect(performance.now() - start).toBeLessThan(500);
			expect(url?.href).toBe(globalThis.URL.parse(input)?.href);
		}
	});

	test("parses a path too long for a RegExp", () => {
		const path = "/a".repeat(5_000_000);
		expect(new URL(`http://a.example${path}`).pathname === path).toBe(true);
		expect(new URL(`http://A.example${path}`).pathname === path).toBe(true);
		expect(new URL(path, "http://a.example").pathname === path).toBe(true);
		expect(URL.canParse(`http://a.example${path}`)).toBe(true);
	});

	test("rejects xn-- labels that are not ASCII", () => {
		for (const host of ["xn--é-", "xn--ü-.example", "xn--日本-", "xn--é-a"]) {
			expect(URL.canParse(`http://${host}/`)).toBe(false);
		}
	});

	test("setters may be given a value that reads the same URL", () => {
		const cases = {
			hash: "x",
			host: "b.example",
			hostname: "b.example",
			password: "x",
			pathname: "/x",
			port: "81",
			protocol: "http",
			search: "x",
			username: "x",
		};
		for (const [name, text] of Object.entries(cases)) {
			const url = new URL("https://a.example/b");
			const expected = new globalThis.URL(url.href);
			const value = {
				toString() {
					void url.href;
					return text;
				},
			};
			Reflect.set(url, name, value);
			Reflect.set(expected, name, text);
			expect(url.href).toBe(expected.href);
		}
	});
});

describe("instances", () => {
	const url = (): URL => new URL("https://a.example/?a=1");

	test("have no own keys, as in browsers", () => {
		const changed = url();
		changed.hash = "x";
		changed.searchParams.append("b", "2");
		const objects: object[] = [
			url(),
			new URL("/b", "https://a.example/"),
			URL.parse("https://a.example/")!,
			changed,
			changed.searchParams,
			new URLSearchParams("a=1"),
			new URLSearchParams("a=1").entries(),
		];
		for (const object of objects) expect(Reflect.ownKeys(object)).toEqual([]);
	});

	test("a URL makes empty URLSearchParams", () => {
		expect(new URLSearchParams(url() as any).toString()).toBe("");
	});

	test("work when frozen", () => {
		const frozen = Object.freeze(url());
		expect(frozen.host).toBe("a.example");
		Object.freeze(frozen.searchParams).set("a", "2");
		expect(frozen.href).toBe("https://a.example/?a=2");
	});

	test("members throw for other objects", () => {
		const fake = Object.create(URL.prototype);
		expect(() => fake.href).toThrow(TypeError);
		expect(() => {
			fake.href = "https://a.example/";
		}).toThrow(TypeError);
		expect(() => Object.create(URLSearchParams.prototype).size).toThrow(
			TypeError,
		);
		expect(() => URLSearchParams.prototype.keys.call({} as any)).toThrow(
			TypeError,
		);
	});
});

describe("URLSearchParams", () => {
	test("url.searchParams and url.search follow each other", () => {
		const url = new URL("https://a.example/?a=1&a=2");
		const params = url.searchParams;
		params.append("b", "x y");
		expect(url.href).toBe("https://a.example/?a=1&a=2&b=x+y");
		params.delete("a", "1");
		expect(url.search).toBe("?a=2&b=x+y");
		url.search = "?c=3";
		expect(url.searchParams).toBe(params);
		expect([...params]).toEqual([["c", "3"]]);
		params.delete("c");
		expect(url.href).toBe("https://a.example/");
		url.href = "https://b.example/?d";
		expect(params.get("d")).toBe("");
	});

	test("reading searchParams does not change the query", () => {
		const url = new URL("https://a.example/?a=%20b&&c");
		expect(url.searchParams.get("a")).toBe(" b");
		expect(url.href).toBe("https://a.example/?a=%20b&&c");
	});

	test("decodes invalid UTF-8 beside other text", () => {
		const params = new URLSearchParams("日本%ff=%E6%97&%zz=%41");
		expect([...params]).toEqual([["日本\ufffd", "\ufffd"], ["%zz", "A"]]);
	});

	test("serializes every ASCII character as the runtime does", () => {
		const text = Array.from({length: 128}, (_, i) => String.fromCharCode(i))
			.join("");
		for (const value of [text, ...text, "a b", "é", "\ud800"]) {
			expect(new URLSearchParams([[value, value]]).toString()).toBe(
				new globalThis.URLSearchParams([[value, value]]).toString(),
			);
		}
	});

	test("rejects pairs that are not pairs", () => {
		for (const init of [[["a"]], [["a", "b", "c"]], ["ab"], [null]]) {
			expect(() => new URLSearchParams(init as [])).toThrow(TypeError);
		}
	});

	test("iterators see changes made while they run", () => {
		const params = new URLSearchParams("a=1&b=2");
		const seen: string[] = [];
		for (const [name] of params) {
			seen.push(name);
			if (name === "a") params.append("c", "3");
		}
		expect(seen).toEqual(["a", "b", "c"]);
	});
});
