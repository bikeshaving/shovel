/** Percent-encoding and decoding, always as UTF-8. */

// Each set is written as runs of what it encodes, so that one replace() call
// handles neighbouring characters together. Lone surrogates never get here.
export const C0_CONTROL = /[^\x20-\x7e]+/g;
export const FRAGMENT = /[^\x21\x23-\x3b\x3d\x3f-\x5f\x61-\x7e]+/g;
export const QUERY = /[^\x21\x24-\x3b\x3d\x3f-\x7e]+/g;
export const SPECIAL_QUERY = /[^\x21\x24-\x26\x28-\x3b\x3d\x3f-\x7e]+/g;
export const PATH = /[^\x21\x24-\x3b\x3d\x40-\x5d\x5f\x61-\x7a\x7c\x7e]+/g;
export const USERINFO = /[^\x21\x24-\x2e\x30-\x39\x41-\x5a\x5f\x61-\x7a\x7e]+/g;

/** What encodeURIComponent() leaves alone and form encoding does not */
const FORM_EXTRAS = /[!'()~]|%20/g;
const FORM_SAFE = /^[\w*. -]*$/;

export function percentEncode(input: string, set: RegExp): string {
	return input.replace(set, encodeRun);
}

function encodeRun(run: string): string {
	const encoded = encodeURIComponent(run);
	return encoded.includes("'") ? encoded.replaceAll("'", "%27") : encoded;
}

export function encodeForm(input: string): string {
	if (FORM_SAFE.test(input)) {
		return input.includes(" ") ? input.replaceAll(" ", "+") : input;
	}
	return encodeURIComponent(input).replace(FORM_EXTRAS, encodeFormExtra);
}

function encodeFormExtra(char: string): string {
	return char === "%20"
		? "+"
		: `%${char.charCodeAt(0).toString(16).toUpperCase()}`;
}

/** Decode one name or value of application/x-www-form-urlencoded. */
export function decodeForm(input: string): string {
	if (input.includes("+")) input = input.replaceAll("+", " ");
	return percentDecode(input);
}

const LONE_PERCENT = /%(?![0-9a-fA-F]{2})/g;
const ESCAPES = /(?:%[0-9a-fA-F]{2})+/g;

/** Decode escapes as UTF-8, with U+FFFD for the bytes that aren't. */
export function percentDecode(input: string): string {
	if (!input.includes("%")) return input;
	try {
		return decodeURIComponent(input.replace(LONE_PERCENT, "%25"));
	} catch (_err) {
		return input.replace(ESCAPES, decodeInvalid);
	}
}

/** The standard's UTF-8 decoder, over a run of escapes. */
function decodeInvalid(escapes: string): string {
	let output = "";
	let cp = 0;
	let needed = 0;
	let lower = 0x80;
	let upper = 0xbf;
	for (let i = 1; i < escapes.length; i += 3) {
		const byte = parseInt(escapes.slice(i, i + 2), 16);
		if (needed > 0) {
			if (byte >= lower && byte <= upper) {
				cp = (cp << 6) | (byte & 0x3f);
				lower = 0x80;
				upper = 0xbf;
				if (--needed === 0) output += String.fromCodePoint(cp);
				continue;
			}
			// Not a continuation: the sequence ends here, and this byte starts anew
			output += "\ufffd";
			needed = 0;
			lower = 0x80;
			upper = 0xbf;
		}

		if (byte < 0x80) {
			output += String.fromCharCode(byte);
		} else if (byte >= 0xc2 && byte <= 0xdf) {
			needed = 1;
			cp = byte & 0x1f;
		} else if (byte >= 0xe0 && byte <= 0xef) {
			needed = 2;
			cp = byte & 0xf;
			if (byte === 0xe0) lower = 0xa0;
			if (byte === 0xed) upper = 0x9f;
		} else if (byte >= 0xf0 && byte <= 0xf4) {
			needed = 3;
			cp = byte & 0x7;
			if (byte === 0xf0) lower = 0x90;
			if (byte === 0xf4) upper = 0x8f;
		} else {
			output += "\ufffd";
		}
	}
	return needed > 0 ? `${output}\ufffd` : output;
}

const SURROGATE = /[\ud800-\udfff]/;
const LONE_SURROGATE = /\p{Surrogate}/gu;

/** Web IDL's conversion to USVString. */
export function toUSVString(value: unknown): string {
	// Not String(), which accepts symbols
	const string = typeof value === "string" ? value : `${value as string}`;
	return SURROGATE.test(string)
		? string.replace(LONE_SURROGATE, "\ufffd")
		: string;
}
