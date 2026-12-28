/**
 * Domain to ASCII, by UTS #46 as the URL standard calls it: non-transitional,
 * with CheckBidi and CheckJoiners, and without CheckHyphens, VerifyDnsLength
 * and UseSTD3ASCIIRules.
 *
 * The mapping table is mostly NFKC and lowercasing, which the runtime has, so
 * only the differences are written here. The Unicode version is therefore the
 * runtime's, except for the data in idna-data.ts.
 */

import {BIDI_CLASSES, JOINING_TYPES, VIRAMAS} from "./idna-data.js";
import {decodePunycode, encodePunycode} from "./punycode.js";

// ---------------------------------------------------------------------------
// Mapping
// ---------------------------------------------------------------------------

/** Assigned code points that are disallowed, besides those mapped to them */
const DISALLOWED =
	/[\p{Cn}\p{Co}\p{Cs}\x80-\x9f\u0600-\u0605\u061c\u06dd\u070f\u0890\u0891\u08e2\u1680\u200e\u200f\u2024-\u2026\u2028-\u202e\u2066-\u2069\u2488-\u249b\u2ff0-\u2fff\u31ef\u33c2\u33c7\u33d8\ufe12\ufe19\ufe30\ufe52\ufff9-\ufffd\u{110bd}\u{110cd}\u{13430}-\u{1343f}\u{1f100}\u{e0001}\u{e0020}-\u{e007f}]/u;
const IGNORED = /\p{Default_Ignorable_Code_Point}/u;

/** Non-transitional processing keeps the joiners, subject to CheckJoiners */
const JOINER = /[\u200c\u200d]/;
const CHEROKEE = /\p{Script=Cherokee}/u;

/** Where case folding differs from lowercasing: iota subscripts, old Cyrillic */
const FOLDED =
	/[\u0345\u037a\u1c80-\u1c88\u1f80-\u1faf\u1fb2-\u1fb4\u1fb7\u1fbc\u1fc2-\u1fc4\u1fc7\u1fcc\u1ff2-\u1ff4\u1ff7\u1ffc]/;

/** What a non-ASCII character maps to, or undefined if it is disallowed. */
export function mapCharacter(char: string): string | undefined {
	if (JOINER.test(char)) return char;
	if (DISALLOWED.test(char)) return undefined;
	if (IGNORED.test(char)) return "";
	if (CHEROKEE.test(char)) return char.toUpperCase();
	if (char === "\u3002" || char === "\uff61") return ".";
	if (char === "\u03c2") return char;

	let mapped = char.normalize("NFKC");
	if (FOLDED.test(char)) mapped = mapped.toUpperCase();
	return mapped.toLowerCase().normalize("NFKC").replace("\u03c2", "\u03c3");
}

// ---------------------------------------------------------------------------
// Character classes
// ---------------------------------------------------------------------------

interface ClassTable {
	starts: number[];
	classes: string[];
}

const tables = new Map<string, ClassTable>();

/** The class of a character in one of the run-length tables. */
function lookUpClass(runs: string, char: string): string {
	let table = tables.get(runs);
	if (!table) {
		table = {starts: [], classes: []};
		let start = 0;
		for (const [, name, length] of runs.matchAll(/([A-Z])([0-9a-z]*)/g)) {
			table.starts.push(start);
			table.classes.push(name);
			start += parseInt(length, 36);
		}
		tables.set(runs, table);
	}

	const cp = char.codePointAt(0)!;
	let low = 0;
	let high = table.starts.length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if (table.starts[middle] <= cp) low = middle;
		else high = middle - 1;
	}
	return table.classes[low];
}

// ---------------------------------------------------------------------------
// Validity
// ---------------------------------------------------------------------------

const NON_ASCII = /[^\0-\x7f]/;
const STARTS_WITH_MARK = /^\p{M}/u;

function isValidLabel(label: string): boolean {
	if (label.normalize("NFC") !== label || STARTS_WITH_MARK.test(label)) {
		return false;
	}

	const chars = Array.from(label);
	for (let i = 0; i < chars.length; i++) {
		const char = chars[i];
		if (char < "\x80") {
			// A decoded label can hold what mapping would have changed or split on
			if (char === "." || (char >= "A" && char <= "Z")) return false;
		} else if (mapCharacter(char) !== char) {
			return false;
		} else if (JOINER.test(char) && !isJoinerAllowed(chars, i)) {
			return false;
		}
	}
	return true;
}

/** The ContextJ rules of RFC 5892, appendix A. */
function isJoinerAllowed(chars: string[], index: number): boolean {
	if (index > 0 && lookUpClass(VIRAMAS, chars[index - 1]) === "V") return true;
	if (chars[index] === "\u200d") return false;

	let before = index - 1;
	while (before >= 0 && lookUpClass(JOINING_TYPES, chars[before]) === "T") {
		before--;
	}
	let after = index + 1;
	while (
		after < chars.length && lookUpClass(JOINING_TYPES, chars[after]) === "T"
	) {
		after++;
	}
	return (
		before >= 0 &&
		after < chars.length &&
		/[LD]/.test(lookUpClass(JOINING_TYPES, chars[before])) &&
		/[RD]/.test(lookUpClass(JOINING_TYPES, chars[after]))
	);
}

/** The Bidi rule of RFC 5893, section 2, over a label's classes. */
const RTL_LABEL = /^R(?:[RAENM]*[RAE])?M*$/;
const LTR_LABEL = /^L(?:[LENM]*[LE])?M*$/;

function hasValidBidi(labels: string[]): boolean {
	const classes = labels.map((label) =>
		Array.from(label, (char) => lookUpClass(BIDI_CLASSES, char)).join(""),
	);
	// Only a domain with right-to-left characters has to follow the rule
	if (!classes.some((label) => /[RA]/.test(label))) return true;
	return classes.every((label) =>
		label === "" ||
		LTR_LABEL.test(label) ||
		(RTL_LABEL.test(label) && !(label.includes("E") && label.includes("A"))),
	);
}

// ---------------------------------------------------------------------------
// ToASCII
// ---------------------------------------------------------------------------

/** The ASCII form of a domain, or undefined if it is not a valid one. */
export function domainToASCII(domain: string): string | undefined {
	// Even Punycode that is invalid is let through, for web compatibility
	if (!NON_ASCII.test(domain)) return domain.toLowerCase();

	let mapped = "";
	for (const char of domain) {
		const replacement = char < "\x80" ? char.toLowerCase() : mapCharacter(char);
		if (replacement === undefined) return undefined;
		mapped += replacement;
	}

	const labels = mapped.normalize("NFC").split(".");
	const decoded: string[] = [];
	for (let i = 0; i < labels.length; i++) {
		let label = labels[i];
		if (label.startsWith("xn--")) {
			const unicode = decodePunycode(label.slice(4));
			// Punycode that decodes to ASCII is not what an encoder would make
			if (unicode === undefined || !NON_ASCII.test(unicode)) return undefined;
			label = unicode;
			if (!isValidLabel(label)) return undefined;
		} else if (NON_ASCII.test(label)) {
			if (!isValidLabel(label)) return undefined;
			labels[i] = `xn--${encodePunycode(label)}`;
		}
		decoded.push(label);
	}

	return hasValidBidi(decoded) ? labels.join(".") : undefined;
}
