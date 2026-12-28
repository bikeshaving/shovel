/**
 * The URL parser of https://url.spec.whatwg.org.
 *
 * The standard describes a state machine that walks the input a code point at
 * a time. Here each part is found with a search for its delimiter instead, and
 * a URL that is already in its serialized form is recognized by one RegExp.
 */

import {parseHost} from "./host.js";
import {
	C0_CONTROL,
	FRAGMENT,
	PATH,
	percentEncode,
	QUERY,
	SPECIAL_QUERY,
	USERINFO,
} from "./percent.js";

export interface URLRecord {
	/** Without the colon */
	scheme: string;
	username: string;
	password: string;

	/** Serialized; null if there is none, which is not the same as empty */
	host: string | null;

	/** Empty for none, or for the scheme's default */
	port: string;

	/** Serialized, without the "/." that href may need before it */
	path: string;

	/** Whether the path is opaque, as in `mailto:user@example.com` */
	opaque: boolean;

	/** Without the "?"; null if there is none */
	query: string | null;

	/** Without the "#"; null if there is none */
	fragment: string | null;
}

const DEFAULT_PORTS: Record<string, string> = {
	http: "80",
	https: "443",
	ws: "80",
	wss: "443",
	ftp: "21",
};

export function isSpecial(scheme: string): boolean {
	return scheme === "file" || Object.hasOwn(DEFAULT_PORTS, scheme);
}

// ---------------------------------------------------------------------------
// Fast path
// ---------------------------------------------------------------------------

/**
 * Segments, none of which is a dot segment. A backslash is left out, since a
 * special URL takes it for a slash.
 */
const CLEAN_PATH =
	"(?:/(?!(?:\\.|%2[eE]){1,2}(?:[/?#]|$))[!$-.0-;=@-\\[\\]_a-z|~]*)+";
const TAIL = `${CLEAN_PATH}(?:\\?[!$-&(-;=?-~]*)?(?:#[!#-;=?-_a-~]*)?$`;
// A last label that is a number would make it an IPv4 address
const ORIGIN =
	"^https?://(?:[a-z0-9_-]+\\.)*[a-z][a-z0-9_-]*" +
	"(?::(?!(?:80|443)(?:/|$))[1-9][0-9]{0,3})?";

/** An http(s) URL that parsing would give back unchanged */
const SERIALIZED = new RegExp(ORIGIN + TAIL);

/** One that lacks only the slash after its host */
const SERIALIZED_ORIGIN = new RegExp(`${ORIGIN}$`);
const ONLY_CLEAN_PATH = new RegExp(`^${CLEAN_PATH}$`);

/** A path that resolving against an http(s) URL would give back unchanged */
const ABSOLUTE_PATH = new RegExp(`^(?!//)${TAIL}`);

/** Longer strings overflow the stack that Node gives a RegExp */
const FAST_PATH_LENGTH = 0xffff;

/** The serialization of an http(s) URL that needs no work, or null. */
export function matchSerialized(input: string): string | null {
	if (input.length > FAST_PATH_LENGTH) return null;
	if (SERIALIZED.test(input)) return input;
	return SERIALIZED_ORIGIN.test(input) ? `${input}/` : null;
}

/** Take what matchSerialized() returns apart. */
export function splitSerialized(href: string): URLRecord {
	const schemeEnd = href.charCodeAt(4) === 58 ? 4 : 5;
	const hostStart = schemeEnd + 3;
	const pathStart = href.indexOf("/", hostStart);
	const host = href.slice(hostStart, pathStart);
	const colon = host.indexOf(":");
	const record: URLRecord = {
		scheme: href.slice(0, schemeEnd),
		username: "",
		password: "",
		host: colon === -1 ? host : host.slice(0, colon),
		port: colon === -1 ? "" : host.slice(colon + 1),
		path: "",
		opaque: false,
		query: null,
		fragment: null,
	};
	setTail(record, href.slice(pathStart));
	return record;
}

/** Set path, query and fragment from text that needs no encoding. */
function setTail(record: URLRecord, text: string): void {
	const hash = text.indexOf("#");
	if (hash !== -1) {
		record.fragment = text.slice(hash + 1);
		text = text.slice(0, hash);
	}
	const question = text.indexOf("?");
	if (question !== -1) {
		record.query = text.slice(question + 1);
		text = text.slice(0, question);
	}
	record.path = text;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const TAB_OR_NEWLINE = /[\t\n\r]+/g;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+\-.]*:/;
const SLASHES = /^[/\\]*/;
const DRIVE_LETTER = /^[a-zA-Z][:|]$/;
const STARTS_WITH_DRIVE_LETTER = /^[a-zA-Z][:|](?:[/\\?#]|$)/;

export function stripTabsAndNewlines(input: string): string {
	return input.replace(TAB_OR_NEWLINE, "");
}

/** A RegExp for the end would start again at every space inside. */
function trimControlsAndSpaces(input: string): string {
	let start = 0;
	let end = input.length;
	while (start < end && input.charCodeAt(start) <= 0x20) start++;
	while (end > start && input.charCodeAt(end - 1) <= 0x20) end--;
	return input.slice(start, end);
}

/** Parse a string, or return null if it is not a valid URL. */
export function parseURL(
	input: string,
	base: URLRecord | null,
): URLRecord | null {
	if (
		base !== null &&
		(base.scheme === "https" || base.scheme === "http") &&
		input.length <= FAST_PATH_LENGTH &&
		ABSOLUTE_PATH.test(input)
	) {
		const record = {...base};
		record.query = null;
		record.fragment = null;
		setTail(record, input);
		return record;
	}

	input = stripTabsAndNewlines(trimControlsAndSpaces(input));
	const match = SCHEME.exec(input);
	if (match === null) {
		if (base === null) return null;
		if (base.opaque) {
			if (!input.startsWith("#")) return null;
			return {...base, fragment: percentEncode(input.slice(1), FRAGMENT)};
		}
		return base.scheme === "file"
			? parseFile(input, base)
			: parseRelative(input, base);
	}

	const scheme = match[0].slice(0, -1).toLowerCase();
	const rest = input.slice(match[0].length);
	if (scheme === "file") {
		return parseFile(rest, base?.scheme === "file" ? base : null);
	}
	if (isSpecial(scheme)) {
		// "http:foo" is relative to a base of the same scheme
		return base?.scheme === scheme && !rest.startsWith("//")
			? parseRelative(rest, base)
			: parseAuthority(rest.replace(SLASHES, ""), scheme);
	}
	if (rest.startsWith("//")) return parseAuthority(rest.slice(2), scheme);

	const record = createRecord(scheme);
	if (rest.startsWith("/")) return parsePathOnward(rest, record, []);

	const path = parseQueryAndFragment(rest, record);
	record.opaque = true;
	// A trailing space would be lost when the result is parsed again
	record.path = percentEncode(path, C0_CONTROL).replace(
		/ $/,
		record.query === null && record.fragment === null ? " " : "%20",
	);
	return record;
}

function createRecord(scheme: string): URLRecord {
	return {
		scheme,
		username: "",
		password: "",
		host: null,
		port: "",
		path: "",
		opaque: false,
		query: null,
		fragment: null,
	};
}

function parseRelative(input: string, base: URLRecord): URLRecord | null {
	const special = isSpecial(base.scheme);
	if (special ? /^[/\\]{2}/.test(input) : input.startsWith("//")) {
		return parseAuthority(
			special ? input.replace(SLASHES, "") : input.slice(2),
			base.scheme,
		);
	}
	return resolvePath(input, {...base}, special);
}

/** Resolve input that has no authority against the path in the record. */
function resolvePath(
	input: string,
	record: URLRecord,
	special: boolean,
): URLRecord {
	record.fragment = null;
	const first = input[0];
	if (first === undefined) return record;
	if (first === "#") {
		record.fragment = percentEncode(input.slice(1), FRAGMENT);
		return record;
	}
	if (first === "?") {
		parseQueryAndFragment(input, record);
		return record;
	}

	record.query = null;
	let segments: string[] = [];
	if (first !== "/" && !(special && first === "\\")) {
		segments = splitPath(record.path);
		shorten(segments, record.scheme);
	}
	return parsePathOnward(input, record, segments);
}

function parseFile(input: string, base: URLRecord | null): URLRecord | null {
	if (/^[/\\]{2}/.test(input)) {
		const record = createRecord("file");
		record.host = "";
		const rest = input.slice(2);
		const end = rest.search(/[/\\?#]|$/);
		const host = rest.slice(0, end);
		// "file://C:/" has no host: the drive letter belongs to the path
		if (DRIVE_LETTER.test(host)) return parsePathOnward(rest, record, []);
		if (host !== "" && !setFileHost(record, host)) return null;
		return parsePathOnward(rest.slice(end), record, []);
	}

	const record = base ? {...base} : createRecord("file");
	record.host ??= "";
	if (STARTS_WITH_DRIVE_LETTER.test(input)) {
		record.query = null;
		record.fragment = null;
		return parsePathOnward(input, record, []);
	}
	if (/^[/\\]/.test(input)) {
		record.query = null;
		record.fragment = null;
		// An absolute path stays on the base's drive
		const drive = splitPath(record.path)[0];
		return parsePathOnward(
			input,
			record,
			!STARTS_WITH_DRIVE_LETTER.test(input.slice(1)) &&
				drive !== undefined &&
				isNormalizedDriveLetter(drive)
				? [drive]
				: [],
		);
	}
	if (base === null) return parsePathOnward(input, record, []);
	return resolvePath(input, record, true);
}

export function setFileHost(record: URLRecord, input: string): boolean {
	const host = parseHost(input, true);
	if (host === undefined) return false;
	record.host = host === "localhost" ? "" : host;
	return true;
}

/** Parse what follows the slashes: credentials, host, port, and the rest. */
function parseAuthority(input: string, scheme: string): URLRecord | null {
	const special = isSpecial(scheme);
	const record = createRecord(scheme);
	const end = input.search(special ? /[/\\?#]|$/ : /[/?#]|$/);
	let authority = input.slice(0, end);

	const at = authority.lastIndexOf("@");
	if (at !== -1) {
		const credentials = authority.slice(0, at);
		authority = authority.slice(at + 1);
		if (authority === "") return null;
		const colon = credentials.indexOf(":");
		record.username = percentEncode(
			colon === -1 ? credentials : credentials.slice(0, colon),
			USERINFO,
		);
		if (colon !== -1) {
			record.password = percentEncode(credentials.slice(colon + 1), USERINFO);
		}
	}

	const colon = findPort(authority);
	const hostname = colon === -1 ? authority : authority.slice(0, colon);
	if (hostname === "" && (special || colon !== -1)) return null;
	const host = parseHost(hostname, special);
	if (host === undefined) return null;
	record.host = host;
	if (colon !== -1) {
		const port = authority.slice(colon + 1);
		if (/[^0-9]/.test(port) || !setPort(record, port)) return null;
	}

	return parsePathOnward(input.slice(end), record, []);
}

/** The index of the colon before the port, which is not one in brackets. */
export function findPort(authority: string): number {
	let bracketed = false;
	for (let i = 0; i < authority.length; i++) {
		const char = authority[i];
		if (char === "[") bracketed = true;
		else if (char === "]") bracketed = false;
		else if (char === ":" && !bracketed) return i;
	}
	return -1;
}

/** Set the port from digits. No digits means no port. */
export function setPort(record: URLRecord, digits: string): boolean {
	if (digits === "") return true;
	const port = parseInt(digits, 10);
	if (port > 65535) return false;
	record.port = String(port) === DEFAULT_PORTS[record.scheme]
		? ""
		: String(port);
	return true;
}

function parsePathOnward(
	input: string,
	record: URLRecord,
	segments: string[],
): URLRecord {
	setPath(record, parseQueryAndFragment(input, record), segments);
	return record;
}

/** Set the query and fragment, and return what comes before them. */
function parseQueryAndFragment(input: string, record: URLRecord): string {
	const hash = input.indexOf("#");
	if (hash !== -1) {
		record.fragment = percentEncode(input.slice(hash + 1), FRAGMENT);
		input = input.slice(0, hash);
	}
	const question = input.indexOf("?");
	if (question !== -1) {
		record.query = encodeQuery(input.slice(question + 1), record);
		input = input.slice(0, question);
	}
	return input;
}

export function encodeQuery(query: string, record: URLRecord): string {
	return percentEncode(query, isSpecial(record.scheme) ? SPECIAL_QUERY : QUERY);
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const DOT = /^(?:\.|%2e)$/i;
const DOT_DOT = /^(?:\.|%2e){2}$/i;

/** Set the path from input, continuing after the segments of a base. */
export function setPath(
	record: URLRecord,
	input: string,
	segments: string[],
): void {
	const special = isSpecial(record.scheme);
	if (input === "" && !special && segments.length === 0) {
		record.path = "";
		return;
	}

	if (
		segments.length === 0 &&
		record.scheme !== "file" &&
		input.length <= FAST_PATH_LENGTH &&
		ONLY_CLEAN_PATH.test(input)
	) {
		record.path = input;
		return;
	}

	const separator = special ? /[/\\]/ : "/";
	const parts = input.split(separator);
	// The first slash starts the path rather than ending a segment
	if (parts.length > 1 && parts[0] === "") parts.shift();
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		const last = i === parts.length - 1;
		if (DOT_DOT.test(part)) {
			shorten(segments, record.scheme);
			if (last) segments.push("");
		} else if (DOT.test(part)) {
			if (last) segments.push("");
		} else if (
			record.scheme === "file" &&
			segments.length === 0 &&
			DRIVE_LETTER.test(part)
		) {
			segments.push(`${part[0]}:`);
		} else {
			segments.push(percentEncode(part, PATH));
		}
	}
	record.path = `/${segments.join("/")}`;
}

function splitPath(path: string): string[] {
	return path === "" ? [] : path.slice(1).split("/");
}

function isNormalizedDriveLetter(segment: string): boolean {
	return /^[a-zA-Z]:$/.test(segment);
}

function shorten(segments: string[], scheme: string): void {
	// A drive letter is a root that ".." can't leave
	if (
		scheme === "file" &&
		segments.length === 1 &&
		isNormalizedDriveLetter(segments[0])
	) {
		return;
	}
	segments.pop();
}

// ---------------------------------------------------------------------------
// Serializing
// ---------------------------------------------------------------------------

export function serializeHost(record: URLRecord): string {
	if (record.host === null) return "";
	return record.port === "" ? record.host : `${record.host}:${record.port}`;
}

export function serializeURL(record: URLRecord): string {
	let output = `${record.scheme}:`;
	if (record.host !== null) {
		output += "//";
		if (record.username !== "" || record.password !== "") {
			output += record.username;
			if (record.password !== "") output += `:${record.password}`;
			output += "@";
		}
		output += serializeHost(record);
	} else if (!record.opaque && record.path.startsWith("//")) {
		// Or the path would be read as a host
		output += "/.";
	}
	output += record.path;
	if (record.query !== null) output += `?${record.query}`;
	if (record.fragment !== null) output += `#${record.fragment}`;
	return output;
}

export function serializeOrigin(record: URLRecord): string {
	if (record.scheme === "blob") {
		const inner = parseURL(record.path, null);
		return inner && (inner.scheme === "http" || inner.scheme === "https")
			? serializeOrigin(inner)
			: "null";
	}
	return Object.hasOwn(DEFAULT_PORTS, record.scheme)
		? `${record.scheme}://${serializeHost(record)}`
		: "null";
}
