/** Host parsing. Each function returns undefined for a host that is invalid. */

import {domainToASCII} from "./idna.js";
import {C0_CONTROL, percentDecode, percentEncode} from "./percent.js";

const FORBIDDEN_HOST = /[\0\t\n\r #/:<>?@[\\\]^|]/;
const FORBIDDEN_DOMAIN = /[\0-\x20#%/:<>?@[\\\]^|\x7f]/;

/** Lowercase, and with a last label that can't be a number */
const PLAIN_DOMAIN = /^(?:[a-z0-9_-]+\.)*[a-z][a-z0-9_-]*$/;
const ENDS_IN_NUMBER = /(?:^|\.)(?:[0-9]+|0[xX][0-9a-fA-F]*)\.?$/;

export function parseHost(input: string, special: boolean): string | undefined {
	if (input.startsWith("[")) {
		if (!input.endsWith("]")) return undefined;
		const pieces = parseIPv6(input.slice(1, -1));
		return pieces && `[${serializeIPv6(pieces)}]`;
	}

	if (!special) {
		if (FORBIDDEN_HOST.test(input)) return undefined;
		return percentEncode(input, C0_CONTROL);
	}

	if (PLAIN_DOMAIN.test(input)) return input;

	// Invalid UTF-8 decodes to U+FFFD, which no domain may contain
	const domain = domainToASCII(percentDecode(input));
	if (!domain || FORBIDDEN_DOMAIN.test(domain)) return undefined;
	return ENDS_IN_NUMBER.test(domain) ? parseIPv4(domain) : domain;
}

function parseIPv4(input: string): string | undefined {
	const parts = input.split(".");
	if (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
	if (parts.length > 4) return undefined;

	let address = 0;
	for (let i = 0; i < parts.length; i++) {
		const number = parseIPv4Number(parts[i]);
		const last = i === parts.length - 1;
		// The last part fills all the bytes that are left
		const limit = last ? 256 ** (4 - i) : 256;
		if (number === undefined || number >= limit) return undefined;
		address += last ? number : number * 256 ** (3 - i);
	}

	return [24, 16, 8, 0].map((shift) => (address >>> shift) & 0xff).join(".");
}

function parseIPv4Number(part: string): number | undefined {
	if (/^0[xX][0-9a-fA-F]*$/.test(part)) {
		return part.length === 2 ? 0 : parseInt(part.slice(2), 16);
	}
	if (/^0[0-7]*$/.test(part)) return parseInt(part, 8);
	if (/^[1-9][0-9]*$/.test(part)) return parseInt(part, 10);
	return undefined;
}

const IPV4_SUFFIX =
	/^(.*:)((?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3})$/;

function parseIPv6(input: string): number[] | undefined {
	// A trailing IPv4 address stands for the last two pieces
	const ipv4 = IPV4_SUFFIX.exec(input);
	if (ipv4) {
		const bytes = ipv4[2].split(".").map(Number);
		const high = (bytes[0] << 8) | bytes[1];
		const low = (bytes[2] << 8) | bytes[3];
		input = `${ipv4[1]}${high.toString(16)}:${low.toString(16)}`;
	}

	const halves = input.split("::");
	if (halves.length > 2) return undefined;
	const [head, tail = []] = halves.map((half) =>
		half === "" ? [] : half.split(":"),
	);
	const missing = 8 - head.length - tail.length;
	// "::" stands for at least one piece
	if (halves.length === 2 ? missing < 1 : missing !== 0) return undefined;

	const pieces = [...head, ...Array<string>(missing).fill("0"), ...tail];
	if (!pieces.every((piece) => /^[0-9a-fA-F]{1,4}$/.test(piece))) {
		return undefined;
	}
	return pieces.map((piece) => parseInt(piece, 16));
}

function serializeIPv6(pieces: number[]): string {
	// Compress the first of the longest runs of two or more zeros
	let start = -1;
	let length = 1;
	for (let i = 0; i < pieces.length; i++) {
		let end = i;
		while (end < pieces.length && pieces[end] === 0) end++;
		if (end - i > length) {
			start = i;
			length = end - i;
		}
		i = Math.max(i, end - 1);
	}

	const hex = pieces.map((piece) => piece.toString(16));
	if (start === -1) return hex.join(":");
	return `${hex.slice(0, start).join(":")}::${hex.slice(start + length).join(":")}`;
}
