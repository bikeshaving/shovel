/** Punycode, RFC 3492, for labels without their `xn--` prefix. */

const BASE = 36;
const T_MIN = 1;
const T_MAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;

function adapt(delta: number, count: number, first: boolean): number {
	delta = Math.floor(delta / (first ? DAMP : 2));
	delta += Math.floor(delta / count);
	let k = 0;
	while (delta > ((BASE - T_MIN) * T_MAX) >> 1) {
		delta = Math.floor(delta / (BASE - T_MIN));
		k += BASE;
	}
	return k + Math.floor(((BASE - T_MIN + 1) * delta) / (delta + SKEW));
}

function threshold(k: number, bias: number): number {
	return Math.min(Math.max(k - bias, T_MIN), T_MAX);
}

export function encodePunycode(label: string): string {
	const input = Array.from(label, (char) => char.codePointAt(0)!);
	let output = "";
	for (const cp of input) {
		if (cp < 0x80) output += String.fromCharCode(cp);
	}
	const basic = output.length;
	if (basic > 0) output += "-";

	let handled = basic;
	let n = INITIAL_N;
	let delta = 0;
	let bias = INITIAL_BIAS;
	while (handled < input.length) {
		let next = Infinity;
		for (const cp of input) {
			if (cp >= n && cp < next) next = cp;
		}
		delta += (next - n) * (handled + 1);
		n = next;
		for (const cp of input) {
			if (cp < n) delta++;
			if (cp !== n) continue;
			let q = delta;
			for (let k = BASE; ; k += BASE) {
				const t = threshold(k, bias);
				if (q < t) break;
				output += toDigit(t + ((q - t) % (BASE - t)));
				q = Math.floor((q - t) / (BASE - t));
			}
			output += toDigit(q);
			bias = adapt(delta, handled + 1, handled === basic);
			delta = 0;
			handled++;
		}
		delta++;
		n++;
	}
	return output;
}

/** Punycode's digits are a-z, then 0-9 */
function toDigit(value: number): string {
	return String.fromCharCode(value < 26 ? value + 97 : value + 22);
}

/** The decoded label, or undefined if the input is not valid Punycode. */
export function decodePunycode(input: string): string | undefined {
	// What comes before the last hyphen is copied as it is, so check it here
	if (/[^\0-\x7f]/.test(input)) return undefined;
	const split = input.lastIndexOf("-");
	const output = Array.from(input.slice(0, Math.max(split, 0)), (char) =>
		char.charCodeAt(0),
	);

	let n = INITIAL_N;
	let i = 0;
	let bias = INITIAL_BIAS;
	let index = split > 0 ? split + 1 : 0;
	while (index < input.length) {
		const start = i;
		let weight = 1;
		for (let k = BASE; ; k += BASE) {
			const code = input.charCodeAt(index++);
			const digit = code >= 97 && code <= 122
				? code - 97
				: code >= 48 && code <= 57 ? code - 22 : -1;
			if (digit === -1) return undefined;
			i += digit * weight;
			if (i > 0x7fffffff) return undefined;
			const t = threshold(k, bias);
			if (digit < t) break;
			weight *= BASE - t;
		}
		const count = output.length + 1;
		bias = adapt(i - start, count, start === 0);
		n += Math.floor(i / count);
		if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return undefined;
		i %= count;
		output.splice(i++, 0, n);
	}

	let label = "";
	for (const cp of output) label += String.fromCodePoint(cp);
	return label;
}
