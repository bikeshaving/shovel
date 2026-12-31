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

/* eslint-disable @b9g/no-private-fields -- instances must have no own keys */
// The classes here use #private fields, unlike the rest of this repository,
// where state is under module-local symbols. Symbols are own keys, and an
// instance must have none, as in browsers: `new URLSearchParams(url)` reads
// each of them, and throws for a symbol. A WeakMap hides state as well, but
// makes `new URL()` about half as slow again.

/** Set what is called after a change, and return the list, for `URL` */
let connectParams: (
	params: URLSearchParams,
	onChange: (query: string) => void,
) => string[];

export interface URLSearchParams {
	readonly [Symbol.toStringTag]: string;
	[Symbol.iterator]: () => URLSearchParamsIterator<[string, string]>;
}

export class URLSearchParams {
	static {
		connectParams = (params, onChange) => {
			params.#onChange = onChange;
			return params.#list;
		};
	}

	/** Names at even indexes, each followed by its value */
	#list: string[];

	/** Called after a change, with the new serialization */
	#onChange: ((query: string) => void) | null;

	constructor(
		init?:
			string |
			Iterable<Iterable<string>> |
			Record<string, string> |
			globalThis.URLSearchParams,
	) {
		this.#onChange = null;
		if (init === undefined) {
			this.#list = [];
		} else if (
			init !== null && (typeof init === "object" || typeof init === "function")
		) {
			this.#list = listFromObject(init);
		} else {
			const query = toUSVString(init);
			this.#list = parseForm(query.startsWith("?") ? query.slice(1) : query);
		}
	}

	get size(): number {
		return this.#list.length / 2;
	}

	append(name: string, value: string): void {
		requireArguments("append()", 2, arguments.length);
		this.#list.push(toUSVString(name), toUSVString(value));
		this.#onChange?.(serializeForm(this.#list));
	}

	delete(name: string, value?: string): void {
		requireArguments("delete()", 1, arguments.length);
		name = toUSVString(name);
		if (value !== undefined) value = toUSVString(value);
		const list = this.#list;
		let kept = 0;
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name && (value === undefined || list[i + 1] === value)) {
				continue;
			}
			list[kept++] = list[i];
			list[kept++] = list[i + 1];
		}
		list.length = kept;
		this.#onChange?.(serializeForm(this.#list));
	}

	get(name: string): string | null {
		requireArguments("get()", 1, arguments.length);
		name = toUSVString(name);
		const list = this.#list;
		for (let i = 0; i < list.length; i += 2) {
			if (list[i] === name) return list[i + 1];
		}
		return null;
	}

	getAll(name: string): string[] {
		requireArguments("getAll()", 1, arguments.length);
		name = toUSVString(name);
		const list = this.#list;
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
		const list = this.#list;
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
		const list = this.#list;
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
		this.#onChange?.(serializeForm(this.#list));
	}

	sort(): void {
		const list = this.#list;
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
		this.#onChange?.(serializeForm(this.#list));
	}

	forEach(
		callback: (value: string, name: string, parent: URLSearchParams) => void,
		thisArg?: unknown,
	): void {
		if (typeof callback !== "function") {
			throw new TypeError("forEach() requires a function");
		}
		// The callback may change the list
		for (let i = 0; i < this.#list.length; i += 2) {
			callback.call(thisArg, this.#list[i + 1], this.#list[i], this);
		}
	}

	entries(): URLSearchParamsIterator<[string, string]> {
		return createIterator(this.#list, (list, i) => [list[i], list[i + 1]]);
	}

	keys(): URLSearchParamsIterator<string> {
		return createIterator(this.#list, (list, i) => list[i]);
	}

	values(): URLSearchParamsIterator<string> {
		return createIterator(this.#list, (list, i) => list[i + 1]);
	}

	toString(): string {
		return serializeForm(this.#list);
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

export interface URLSearchParamsIterator<T> extends IterableIterator<T> {}

const IteratorPrototype = Object.getPrototypeOf(
	Object.getPrototypeOf([][Symbol.iterator]()),
);

class ParamsIterator<T> {
	#list: string[];
	#index: number;
	#select: (list: string[], index: number) => T;

	constructor(list: string[], select: (list: string[], index: number) => T) {
		this.#list = list;
		this.#index = 0;
		this.#select = select;
	}

	next(): IteratorResult<T> {
		const index = this.#index;
		// Read afresh each time, since the list may have changed
		if (index >= this.#list.length) return {value: undefined, done: true};
		this.#index = index + 2;
		return {value: this.#select(this.#list, index), done: false};
	}
}

// Inherits [Symbol.iterator]() and the iterator helpers. Browsers give this
// prototype no constructor of its own.
Object.setPrototypeOf(ParamsIterator.prototype, IteratorPrototype);
delete (ParamsIterator.prototype as {constructor?: unknown}).constructor;
Object.defineProperties(ParamsIterator.prototype, {
	next: {enumerable: true},
	[Symbol.toStringTag]: {value: "URLSearchParams Iterator", configurable: true},
});

function createIterator<T>(
	list: string[],
	select: (list: string[], index: number) => T,
): URLSearchParamsIterator<T> {
	return new ParamsIterator(list, select) as unknown as
		URLSearchParamsIterator<T>;
}

// ---------------------------------------------------------------------------
// URL
// ---------------------------------------------------------------------------

/** Marks a call of the constructor from `URL.parse()`, with a parsed record */
const kParsed = Symbol("parsed");

export interface URL {
	readonly [Symbol.toStringTag]: string;
}

export class URL {
	/** The serialization, or null when it has to be made again from the record */
	#href: string | null;

	/** The parts, or null when they have not been needed yet */
	#record: URLRecord | null;
	#searchParams: URLSearchParams | null;

	/** The list inside #searchParams */
	#searchList: string[] | null;

	constructor(url: string | globalThis.URL, base?: string | globalThis.URL);
	constructor(url: unknown, base?: unknown) {
		this.#href = null;
		this.#record = null;
		this.#searchParams = null;
		this.#searchList = null;
		if (base === kParsed) {
			this.#record = url as URLRecord;
			return;
		}
		requireArguments("URL constructor", 1, arguments.length);
		const input = toUSVString(url);
		// A URL that is whole needs no base, but the base still has to be valid
		const href = base === undefined ? matchSerialized(input) : null;
		if (href !== null) {
			this.#href = href;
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
		this.#record = record;
	}

	get href(): string {
		return this.#getHref();
	}

	set href(value: string) {
		const input = toUSVString(value);
		const record = parseURL(input, null);
		if (record === null) {
			throw new TypeError(`Invalid URL: ${JSON.stringify(input)}`);
		}
		this.#href = null;
		this.#record = record;
		this.#updateSearchParams();
	}

	get origin(): string {
		return serializeOrigin(this.#getRecord());
	}

	get protocol(): string {
		return `${this.#getRecord().scheme}:`;
	}

	set protocol(value: string) {
		const input = `${stripTabsAndNewlines(toUSVString(value))}:`;
		const record = this.#beginChange();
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
		return this.#getRecord().username;
	}

	set username(value: string) {
		const username = toUSVString(value);
		const record = this.#beginChange();
		if (canHaveCredentialsOrPort(record)) {
			record.username = percentEncode(username, USERINFO);
		}
	}

	get password(): string {
		return this.#getRecord().password;
	}

	set password(value: string) {
		const password = toUSVString(value);
		const record = this.#beginChange();
		if (canHaveCredentialsOrPort(record)) {
			record.password = percentEncode(password, USERINFO);
		}
	}

	get host(): string {
		return serializeHost(this.#getRecord());
	}

	set host(value: string) {
		const input = toUSVString(value);
		setHost(this.#beginChange(), input, true);
	}

	get hostname(): string {
		return this.#getRecord().host ?? "";
	}

	set hostname(value: string) {
		const input = toUSVString(value);
		setHost(this.#beginChange(), input, false);
	}

	get port(): string {
		return this.#getRecord().port;
	}

	set port(value: string) {
		const input = toUSVString(value);
		const record = this.#beginChange();
		if (!canHaveCredentialsOrPort(record)) return;
		if (input === "") record.port = "";
		else setPort(record, leadingDigits(stripTabsAndNewlines(input)));
	}

	get pathname(): string {
		return this.#getRecord().path;
	}

	set pathname(value: string) {
		const input = stripTabsAndNewlines(toUSVString(value));
		const record = this.#beginChange();
		if (record.opaque) return;
		setPath(record, input, []);
		// Without a host, an empty path would leave nothing after the scheme
		if (record.path === "" && record.host === null) record.path = "/";
	}

	get search(): string {
		const {query} = this.#getRecord();
		return query ? `?${query}` : "";
	}

	set search(value: string) {
		const input = toUSVString(value);
		const record = this.#beginChange();
		record.query = input === ""
			? null
			: encodeQuery(
				stripTabsAndNewlines(input.startsWith("?") ? input.slice(1) : input),
				record,
			);
		this.#updateSearchParams();
	}

	get searchParams(): URLSearchParams {
		if (this.#searchParams === null) {
			const {query} = this.#getRecord();
			this.#searchParams = new URLSearchParams(`?${query ?? ""}`);
			this.#searchList = connectParams(this.#searchParams, (query) => {
				this.#beginChange().query = query === "" ? null : query;
			});
		}
		return this.#searchParams;
	}

	get hash(): string {
		const {fragment} = this.#getRecord();
		return fragment ? `#${fragment}` : "";
	}

	set hash(value: string) {
		const input = toUSVString(value);
		const record = this.#beginChange();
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
		return new (URL as unknown as new (
			record: URLRecord,
			parsed: symbol
		) => URL)(record, kParsed);
	}

	toString(): string {
		return this.#getHref();
	}

	toJSON(): string {
		return this.#getHref();
	}

	#getHref(): string {
		return (this.#href ??= serializeURL(this.#getRecord()));
	}

	#getRecord(): URLRecord {
		return (this.#record ??= splitSerialized(this.#href!));
	}

	/**
	 * The record, for changing: href will be made again from it. Convert a
	 * setter's value before calling this: the conversion can run code that reads
	 * href, which would store the old one again.
	 */
	#beginChange(): URLRecord {
		const record = this.#getRecord();
		this.#href = null;
		return record;
	}

	#updateSearchParams(): void {
		const list = this.#searchList;
		if (list === null) return;
		const items = parseForm(this.#getRecord().query ?? "");
		// In place, so that an iterator over the list carries on
		list.length = 0;
		for (const item of items) list.push(item);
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
