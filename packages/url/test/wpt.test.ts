/**
 * The Web Platform Tests' data for URL, from the url/resources directory of
 * https://github.com/web-platform-tests/wpt at db49fbe837e0. The suite's own
 * test files run in packages/shovel-wpt.
 */

import {describe, expect, test} from "bun:test";

import {URL} from "../src/index.js";
import idnaData from "./IdnaTestV2.json";
import settersData from "./setters_tests.json";
import toASCIIData from "./toascii.json";
import scriptData from "./urltestdata-javascript-only.json";
import urlData from "./urltestdata.json";

const PROPERTIES = [
	"href",
	"origin",
	"protocol",
	"username",
	"password",
	"host",
	"hostname",
	"port",
	"pathname",
	"search",
	"hash",
] as const;

interface URLTest {
	input: string;
	base: string | null;
	failure?: true;
	[property: string]: unknown;
}

interface ToASCIITest {
	input: string;
	output: string | null;
}

interface SetterTest {
	href: string;
	new_value: string;
	expected: Record<string, string>;
}

/** The data has comments between the tests, as plain strings */
function withoutComments<T>(data: unknown[]): T[] {
	return data.filter((item) => typeof item !== "string") as T[];
}

describe("URL parsing", () => {
	const tests = withoutComments<URLTest>([...urlData, ...scriptData]);
	for (const [i, expected] of tests.entries()) {
		const base = expected.base ?? undefined;
		test(`#${i}: ${JSON.stringify(expected.input)} with ${JSON.stringify(base)}`, () => {
			expect(URL.canParse(expected.input, base)).toBe(!expected.failure);
			if (expected.failure) {
				expect(() => new URL(expected.input, base)).toThrow(TypeError);
				expect(URL.parse(expected.input, base)).toBeNull();
				return;
			}
			const url = new URL(expected.input, base);
			for (const property of PROPERTIES) {
				if (property in expected) {
					expect(`${property} ${url[property]}`).toBe(
						`${property} ${expected[property]}`,
					);
				}
			}
			// Parsing the result changes nothing
			expect(new URL(url.href).href).toBe(url.href);
		});
	}
});

describe("URL setters", () => {
	for (const [property, data] of Object.entries(settersData)) {
		if (property === "comment") continue;
		const tests = withoutComments<SetterTest>(data as unknown[]);
		for (const [i, {href, new_value: value, expected}] of tests.entries()) {
			test(`${property} #${i}: ${JSON.stringify(href)} to ${JSON.stringify(value)}`, () => {
				const url = new URL(href);
				(url as unknown as Record<string, string>)[property] = value;
				for (const [name, result] of Object.entries(expected)) {
					expect(`${name} ${url[name as "href"]}`).toBe(`${name} ${result}`);
				}
			});
		}
	}
});

describe("domains", () => {
	const tests = withoutComments<ToASCIITest>([...toASCIIData, ...idnaData]);
	for (const [i, {input, output}] of tests.entries()) {
		// new URL() can't be asked for an empty host
		if (input === "") continue;
		// The data can be for a newer Unicode version than the runtime's
		const unknown = output !== null && /\p{Cn}/u.test(input);
		test.skipIf(unknown)(`#${i}: ${JSON.stringify(input)}`, () => {
			const url = URL.parse(`https://${input}/x`);
			expect(url?.host ?? null).toBe(output);
		});
	}
});
