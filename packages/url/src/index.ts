/**
 * URL and URLSearchParams in plain JavaScript, by the WHATWG URL standard.
 */

import {parseHost} from "./internal/host.js";
import {
	encodeQuery,
	findPort,
	isSpecial,
	matchSerialized,
	parseURL,
	serializeHost,
	serializeOrigin,
	serializeURL,
	setFileHost,
	setPath,
	setPort,
	splitSerialized,
	stripTabsAndNewlines,
	type URLRecord,
} from "./internal/parser.js";
import {
	decodeForm,
	encodeForm,
	FRAGMENT,
	percentEncode,
	toUSVString,
	USERINFO,
} from "./internal/percent.js";

function requireArguments(
	method: string,
	required: number,
	actual: number,
): void {
	if (actual < required) {
		throw new TypeError(
			`${method} requires ${required} argument${required === 1 ? "" : "s"}, ` +
				`but only ${actual} present`,
		);
	}
}

/**
 * Give a class what Web IDL gives an interface and class syntax does not:
 * enumerable members, a toStringTag, and lengths that leave out optional
 * arguments.
 */
function defineInterface(
	constructor: {prototype: object},
	name: string,
	lengths: Record<string, number>,
): void {
	const {prototype} = constructor;
	for (const object of [constructor, prototype]) {
		for (const key of Object.getOwnPropertyNames(object)) {
			if (
				["constructor", "length", "name", "prototype"].includes(key)
			) continue;
			Object.defineProperty(object, key, {enumerable: true});
			const member = Object.getOwnPropertyDescriptor(object, key)!.value;
			if (typeof member === "function" && Object.hasOwn(lengths, key)) {
				Object.defineProperty(member, "length", {value: lengths[key]});
			}
		}
	}
	Object.defineProperty(constructor, "length", {value: lengths.constructor});
	Object.defineProperty(prototype, Symbol.toStringTag, {
		value: name,
		configurable: true,
	});
}

// ---------------------------------------------------------------------------
// URLSearchParams
// ---------------------------------------------------------------------------

/** Names at even indexes, each followed by its value */
const kList = Symbol("list");

/** Called after a change, with the new serialization */
const kOnChange = Symbol("onChange");

export interface URLSearchParams {
	[kList]: string[];
	[kOnChange]: ((query: string) => void) | null;
	readonly [Symbol.toStringTag]: string;
	[Symbol.iterator]: () => URLSearchParamsIterator<[string, string]>;
}

export class URLSearchParams {
	constructor(
		init?:
			string |
			Iterable<Iterable<string>> |
			Record<string, string> |
			globalThis.URLSearchParams,
	) {
		this[kOnChange] = null;
		if (init === undefined) {
			this[kList] = [];
		} else if (
			init !== null && (typeof init === "object" || typeof init === "function")
		) {
			this[kList] = listFromObject(init);
		} else {
			const query = toUSVString(init);
			this[kList] = parseForm(query.startsWith("?") ? query.slice(1) : query);
		}
	}

	get size(): number {
		return this[kList].length / 2;
	}

	append(name: string, value: string): void {
		requireArguments("append()", 2, arguments.length);
		this[kList].push(toUSVString(name), toUSVString(value));
		notify(this);
	}

	delete(name: string, value?: string): void {
		requireArguments("delete()", 1, arguments.length);
		name = toUSVString(name);
		if (value !== undefined) value = toUSVString(value);
		const list = this[kList];
		let kept = 0;
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name && (value === undefined || list[i + 1] === value)) {
				continue;
			}
			list[kept++] = list[i];
			list[kept++] = list[i + 1];
		}
		list.length = kept;
		notify(this);
	}

	get(name: string): string | null {
		requireArguments("get()", 1, arguments.length);
		name = toUSVString(name);
		const list = this[kList];
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name) return list[i + 1];
		}
		return null;
	}

	getAll(name: string): string[] {
		requireArguments("getAll()", 1, arguments.length);
		name = toUSVString(name);
		const list = this[kList];
		const values: string[] = [];
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name) values.push(list[i + 1]);
		}
		return values;
	}

	has(name: string, value?: string): boolean {
		requireArguments("has()", 1, arguments.length);
		name = toUSVString(name);
		if (value !== undefined) value = toUSVString(value);
		const list = this[kList];
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name && (value === undefined || list[i + 1] === value)) {
				return true;
			}
		}
		return false;
	}

	set(name: string, value: string): void {
		requireArguments("set()", 2, arguments.length);
		name = toUSVString(name);
		value = toUSVString(value);
		const list = this[kList];
		let kept = 0;
		let found = false;
		for (let i = 0; i < list.length; i += 2) {
			const matches = list[i] === name;
			if (matches && found) continue;
			list[kept++] = list[i];
			list[kept++] = matches ? value : list[i + 1];
			found ||= matches;
		}
		list.length = kept;
		if (!found) list.push(name, value);
		notify(this);
	}

	sort(): void {
		const list = this[kList];
		const pairs: Array<[string, string]> = [];
		for (let i = 0; i < list.length; i += 2) {
			pairs.push([list[i], list[i + 1]]);
		}
		// By code units, which is how strings compare
		pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		// In place, so that an iterator over the list carries on
		for (let i = 0; i < pairs.length; i++) {
			[list[i * 2], list[i * 2 + 1]] = pairs[i];
		}
		notify(this);
	}

	forEach(
		callback: (value: string, name: string, parent: URLSearchParams) => void,
		thisArg?: unknown,
	): void {
		if (typeof callback !== "function") {
			throw new TypeError("forEach() requires a function");
		}
		// The callback may change the list
		for (let i = 0; i < this[kList].length; i += 2) {
			callback.call(thisArg, this[kList][i + 1], this[kList][i], this);
		}
	}

	entries(): URLSearchParamsIterator<[string, string]> {
		return createIterator(this, (list, i) => [list[i], list[i + 1]]);
	}

	keys(): URLSearchParamsIterator<string> {
		return createIterator(this, (list, i) => list[i]);
	}

	values(): URLSearchParamsIterator<string> {
		return createIterator(this, (list, i) => list[i + 1]);
	}

	toString(): string {
		return serializeForm(this[kList]);
	}
}

// The same function as entries(), as the standard has it
Object.defineProperty(URLSearchParams.prototype, Symbol.iterator, {
	value: URLSearchParams.prototype.entries,
	writable: true,
	configurable: true,
	enumerable: false,
});

defineInterface(URLSearchParams, "URLSearchParams", {
	constructor: 0,
	delete: 1,
	forEach: 1,
	has: 1,
});

function notify(params: URLSearchParams): void {
	params[kOnChange]?.(params.toString());
}

function listFromObject(init: object): string[] {
	const list: string[] = [];
	const iterator = (init as Iterable<unknown>)[Symbol.iterator];
	if (iterator != null) {
		for (const pair of init as Iterable<unknown>) {
			if (
				pair === null ||
				(typeof pair !== "object" && typeof pair !== "function") ||
				typeof (pair as Iterable<unknown>)[Symbol.iterator] !== "function"
			) {
				throw new TypeError("Each query pair must be iterable");
			}
			const items = Array.from(pair as Iterable<unknown>, toUSVString);
			if (items.length !== 2) {
				throw new TypeError("Each query pair must be a name and a value");
			}
			list.push(items[0], items[1]);
		}
		return list;
	}

	// Two keys can become the same name, and then the last value wins
	const record = new Map<string, string>();
	for (const key of Reflect.ownKeys(init)) {
		if (Object.getOwnPropertyDescriptor(init, key)?.enumerable) {
			record.set(
				toUSVString(key),
				toUSVString((init as Record<string | symbol, unknown>)[key]),
			);
		}
	}
	for (const [name, value] of record) list.push(name, value);
	return list;
}

function parseForm(query: string): string[] {
	const list: string[] = [];
	let start = 0;
	while (start < query.length) {
		let end = query.indexOf("&", start);
		if (end === -1) end = query.length;
		if (end > start) {
			const equals = query.indexOf("=", start);
			if (equals === -1 || equals >= end) {
				list.push(decodeForm(query.slice(start, end)), "");
			} else {
				list.push(
					decodeForm(query.slice(start, equals)),
					decodeForm(query.slice(equals + 1, end)),
				);
			}
		}
		start = end + 1;
	}
	return list;
}

function serializeForm(list: string[]): string {
	let output = "";
	for (let i = 0; i < list.length; i += 2) {
		if (i > 0) output += "&";
		output += `${encodeForm(list[i])}=${encodeForm(list[i + 1])}`;
	}
	return output;
}

const kParams = Symbol("params");
const kIndex = Symbol("index");
const kSelect = Symbol("select");

export interface URLSearchParamsIterator<T> extends IterableIterator<T> {
	[kParams]: URLSearchParams;
	[kIndex]: number;
	[kSelect]: (list: string[], index: number) => T;
}

const IteratorPrototype = Object.getPrototypeOf(
	Object.getPrototypeOf([][Symbol.iterator]()),
);

// Inherits [Symbol.iterator]() and the iterator helpers
const URLSearchParamsIteratorPrototype = Object.create(IteratorPrototype, {
	next: {
		value: function next(
			this: URLSearchParamsIterator<unknown>,
		): IteratorResult<unknown> {
			// Read afresh each time, since the list may have changed
			const list = this[kParams][kList];
			const index = this[kIndex];
			if (index >= list.length) return {value: undefined, done: true};
			this[kIndex] = index + 2;
			return {value: this[kSelect](list, index), done: false};
		},
		writable: true,
		configurable: true,
		enumerable: true,
	},
	[Symbol.toStringTag]: {value: "URLSearchParams Iterator", configurable: true},
});

function createIterator<T>(
	params: URLSearchParams,
	select: (list: string[], index: number) => T,
): URLSearchParamsIterator<T> {
	const iterator = Object.create(URLSearchParamsIteratorPrototype);
	iterator[kParams] = params;
	iterator[kIndex] = 0;
	iterator[kSelect] = select;
	return iterator;
}

// ---------------------------------------------------------------------------
// URL
// ---------------------------------------------------------------------------

/** The serialization, or null when it has to be made again from the record */
const kHref = Symbol("href");

/** The parts, or null when they have not been needed yet */
const kRecord = Symbol("record");
const kSearchParams = Symbol("searchParams");

export interface URL {
	[kHref]: string | null;
	[kRecord]: URLRecord | null;
	[kSearchParams]: URLSearchParams | null;
	readonly [Symbol.toStringTag]: string;
}

export class URL {
	constructor(url: string | globalThis.URL, base?: string | globalThis.URL) {
		requireArguments("URL constructor", 1, arguments.length);
		const input = toUSVString(url);
		this[kSearchParams] = null;
		// A URL that is whole needs no base, but the base still has to be valid
		const href = base === undefined ? matchSerialized(input) : null;
		if (href !== null) {
			this[kHref] = href;
			this[kRecord] = null;
			return;
		}

		const record = parseWithBase(input, base);
		if (record === null) {
			throw new TypeError(
				base === undefined
					? `Invalid URL: ${JSON.stringify(input)}`
					: `Invalid URL: ${JSON.stringify(input)} with base ${JSON.stringify(`${base}`)}`,
			);
		}
		this[kHref] = null;
		this[kRecord] = record;
	}

	get href(): string {
		return getHref(this);
	}

	set href(value: string) {
		const input = toUSVString(value);
		const record = parseURL(input, null);
		if (record === null) {
			throw new TypeError(`Invalid URL: ${JSON.stringify(input)}`);
		}
		this[kHref] = null;
		this[kRecord] = record;
		updateSearchParams(this);
	}

	get origin(): string {
		return serializeOrigin(getRecord(this));
	}

	get protocol(): string {
		return `${getRecord(this).scheme}:`;
	}

	set protocol(value: string) {
		const input = `${stripTabsAndNewlines(toUSVString(value))}:`;
		const record = beginChange(this);
		const match = /^([a-zA-Z][a-zA-Z0-9+\-.]*):/.exec(input);
		if (match === null) return;
		const scheme = match[1].toLowerCase();
		if (isSpecial(scheme) !== isSpecial(record.scheme)) return;
		if (scheme === "file" && (hasCredentials(record) || record.port !== "")) {
			return;
		}
		if (record.scheme === "file" && record.host === "") return;
		record.scheme = scheme;
		// The port may be the new scheme's default
		setPort(record, record.port);
	}

	get username(): string {
		return getRecord(this).username;
	}

	set username(value: string) {
		const username = toUSVString(value);
		const record = beginChange(this);
		if (canHaveCredentialsOrPort(record)) {
			record.username = percentEncode(username, USERINFO);
		}
	}

	get password(): string {
		return getRecord(this).password;
	}

	set password(value: string) {
		const password = toUSVString(value);
		const record = beginChange(this);
		if (canHaveCredentialsOrPort(record)) {
			record.password = percentEncode(password, USERINFO);
		}
	}

	get host(): string {
		return serializeHost(getRecord(this));
	}

	set host(value: string) {
		const input = toUSVString(value);
		setHost(beginChange(this), input, true);
	}

	get hostname(): string {
		return getRecord(this).host ?? "";
	}

	set hostname(value: string) {
		const input = toUSVString(value);
		setHost(beginChange(this), input, false);
	}

	get port(): string {
		return getRecord(this).port;
	}

	set port(value: string) {
		const input = toUSVString(value);
		const record = beginChange(this);
		if (!canHaveCredentialsOrPort(record)) return;
		if (input === "") record.port = "";
		else setPort(record, leadingDigits(stripTabsAndNewlines(input)));
	}

	get pathname(): string {
		return getRecord(this).path;
	}

	set pathname(value: string) {
		const input = stripTabsAndNewlines(toUSVString(value));
		const record = beginChange(this);
		if (record.opaque) return;
		setPath(record, input, []);
		// Without a host, an empty path would leave nothing after the scheme
		if (record.path === "" && record.host === null) record.path = "/";
	}

	get search(): string {
		const {query} = getRecord(this);
		return query ? `?${query}` : "";
	}

	set search(value: string) {
		const input = toUSVString(value);
		const record = beginChange(this);
		record.query = input === ""
			? null
			: encodeQuery(
				stripTabsAndNewlines(input.startsWith("?") ? input.slice(1) : input),
				record,
			);
		updateSearchParams(this);
	}

	get searchParams(): URLSearchParams {
		let params = this[kSearchParams];
		if (!params) {
			const {query} = getRecord(this);
			params = this[kSearchParams] = new URLSearchParams(`?${query ?? ""}`);
			params[kOnChange] = (query) => {
				beginChange(this).query = query === "" ? null : query;
			};
		}
		return params;
	}

	get hash(): string {
		const {fragment} = getRecord(this);
		return fragment ? `#${fragment}` : "";
	}

	set hash(value: string) {
		const input = toUSVString(value);
		const record = beginChange(this);
		record.fragment = input === ""
			? null
			: percentEncode(
				stripTabsAndNewlines(input.startsWith("#") ? input.slice(1) : input),
				FRAGMENT,
			);
	}

	static canParse(
		url: string | globalThis.URL,
		base?: string | globalThis.URL,
	): boolean {
		requireArguments("URL.canParse()", 1, arguments.length);
		const input = toUSVString(url);
		return (
			(base === undefined && matchSerialized(input) !== null) ||
			parseWithBase(input, base) !== null
		);
	}

	static parse(
		url: string | globalThis.URL,
		base?: string | globalThis.URL,
	): URL | null {
		requireArguments("URL.parse()", 1, arguments.length);
		const record = parseWithBase(toUSVString(url), base);
		if (record === null) return null;
		const result: URL = Object.create(URL.prototype);
		result[kHref] = null;
		result[kRecord] = record;
		result[kSearchParams] = null;
		return result;
	}

	toString(): string {
		return getHref(this);
	}

	toJSON(): string {
		return getHref(this);
	}
}

defineInterface(URL, "URL", {constructor: 1, canParse: 1, parse: 1});

function parseWithBase(input: string, base: unknown): URLRecord | null {
	if (base === undefined) return parseURL(input, null);
	const baseInput = toUSVString(base);
	const baseHref = matchSerialized(baseInput);
	const baseRecord = baseHref === null
		? parseURL(baseInput, null)
		: splitSerialized(baseHref);
	return baseRecord && parseURL(input, baseRecord);
}

function getHref(url: URL): string {
	return (url[kHref] ??= serializeURL(getRecord(url)));
}

function getRecord(url: URL): URLRecord {
	return (url[kRecord] ??= splitSerialized(url[kHref]!));
}

/** The record, for changing: href will be made again from it. */
/**
 * Convert a setter's value before calling this: the conversion can run code
 * that reads href, which would store the old one again.
 */
function beginChange(url: URL): URLRecord {
	const record = getRecord(url);
	url[kHref] = null;
	return record;
}

function updateSearchParams(url: URL): void {
	const params = url[kSearchParams];
	if (params === null) return;
	const list = parseForm(getRecord(url).query ?? "");
	// In place, so that an iterator over the list carries on
	params[kList].length = 0;
	for (const item of list) params[kList].push(item);
}

function hasCredentials(record: URLRecord): boolean {
	return record.username !== "" || record.password !== "";
}

function canHaveCredentialsOrPort(record: URLRecord): boolean {
	return (
		record.host !== null && record.host !== "" && record.scheme !== "file"
	);
}

function leadingDigits(input: string): string {
	return /^[0-9]*/.exec(input)![0];
}

function setHost(record: URLRecord, value: string, withPort: boolean): void {
	if (record.opaque) return;
	const special = isSpecial(record.scheme);
	const input = stripTabsAndNewlines(value);
	const authority = input.slice(
		0,
		input.search(special ? /[/\\?#]|$/ : /[/?#]|$/),
	);
	if (record.scheme === "file") {
		if (authority === "") record.host = "";
		else setFileHost(record, authority);
		return;
	}

	const colon = findPort(authority);
	if (colon !== -1 && (colon === 0 || !withPort)) return;
	const hostname = colon === -1 ? authority : authority.slice(0, colon);
	if (
		hostname === "" && (special || hasCredentials(record) || record.port !== "")
	) {
		return;
	}
	const host = parseHost(hostname, special);
	if (host === undefined) return;
	record.host = host;
	if (colon !== -1) setPort(record, leadingDigits(authority.slice(colon + 1)));
}
