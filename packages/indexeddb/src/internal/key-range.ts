/**
 * IDBKeyRange implementation.
 */

import {assertBrand} from "./brand.js";
import {DataError} from "./errors.js";
import {compareKeys, encodeKey, validateKey} from "./key.js";
import {kToSpec} from "./symbols.js";
import type {EncodedKey, KeyRangeSpec} from "./types.js";

const kLower = Symbol("lower");
const kUpper = Symbol("upper");
const kLowerOpen = Symbol("lowerOpen");
const kUpperOpen = Symbol("upperOpen");
const kLowerEncoded = Symbol("lowerEncoded");
const kUpperEncoded = Symbol("upperEncoded");

export interface IDBKeyRange {
	[kLower]: IDBValidKey | undefined;
	[kUpper]: IDBValidKey | undefined;
	[kLowerOpen]: boolean;
	[kUpperOpen]: boolean;
	[kLowerEncoded]: EncodedKey | undefined;
	[kUpperEncoded]: EncodedKey | undefined;
}

export class IDBKeyRange {
	constructor(
		lower: IDBValidKey | undefined,
		upper: IDBValidKey | undefined,
		lowerOpen: boolean,
		upperOpen: boolean,
	) {
		this[kLower] = lower;
		this[kUpper] = upper;
		this[kLowerOpen] = lowerOpen;
		this[kUpperOpen] = upperOpen;

		if (lower !== undefined) {
			this[kLowerEncoded] = encodeKey(lower);
		}
		if (upper !== undefined) {
			this[kUpperEncoded] = encodeKey(upper);
		}

		// Validate range: lower must be <= upper
		if (this[kLowerEncoded] && this[kUpperEncoded]) {
			const cmp = compareKeys(this[kLowerEncoded], this[kUpperEncoded]);
			if (cmp > 0) {
				throw DataError("The lower key is greater than the upper key");
			}
			if (cmp === 0 && (lowerOpen || upperOpen)) {
				throw DataError(
					"The lower and upper keys are equal but one bound is open",
				);
			}
		}
	}

	get lower(): IDBValidKey | undefined {
		assertBrand(this, kLower);
		return this[kLower];
	}

	get upper(): IDBValidKey | undefined {
		assertBrand(this, kLower);
		return this[kUpper];
	}

	get lowerOpen(): boolean {
		assertBrand(this, kLower);
		return this[kLowerOpen];
	}

	get upperOpen(): boolean {
		assertBrand(this, kLower);
		return this[kUpperOpen];
	}

	static only(value: IDBValidKey): IDBKeyRange {
		if (arguments.length === 0) {
			throw new TypeError(
				"Failed to execute 'only' on 'IDBKeyRange': 1 argument required, but only 0 present.",
			);
		}
		const key = validateKey(value);
		return new IDBKeyRange(key, key, false, false);
	}

	static lowerBound(lower: IDBValidKey, open = false): IDBKeyRange {
		if (arguments.length === 0) {
			throw new TypeError(
				"Failed to execute 'lowerBound' on 'IDBKeyRange': 1 argument required, but only 0 present.",
			);
		}
		return new IDBKeyRange(validateKey(lower), undefined, open, true);
	}

	static upperBound(upper: IDBValidKey, open = false): IDBKeyRange {
		if (arguments.length === 0) {
			throw new TypeError(
				"Failed to execute 'upperBound' on 'IDBKeyRange': 1 argument required, but only 0 present.",
			);
		}
		return new IDBKeyRange(undefined, validateKey(upper), true, open);
	}

	static bound(
		lower: IDBValidKey,
		upper: IDBValidKey,
		lowerOpen = false,
		upperOpen = false,
	): IDBKeyRange {
		if (arguments.length < 2) {
			throw new TypeError(
				"Failed to execute 'bound' on 'IDBKeyRange': 2 arguments required, but only " +
					arguments.length +
					" present.",
			);
		}
		return new IDBKeyRange(
			validateKey(lower),
			validateKey(upper),
			lowerOpen,
			upperOpen,
		);
	}

	/**
	 * Check if a key is within this range.
	 */
	includes(key: IDBValidKey): boolean {
		assertBrand(this, kLower);
		if (arguments.length === 0) {
			throw new TypeError(
				"Failed to execute 'includes' on 'IDBKeyRange': 1 argument required, but only 0 present.",
			);
		}
		const encoded = encodeKey(validateKey(key));
		return includesEncoded(this, encoded);
	}

	/** @internal - Convert to backend spec */
	[kToSpec](): KeyRangeSpec {
		return {
			lower: this[kLowerEncoded],
			upper: this[kUpperEncoded],
			lowerOpen: this.lowerOpen,
			upperOpen: this.upperOpen,
		};
	}
}

function includesEncoded(range: IDBKeyRange, encoded: EncodedKey): boolean {
	if (range[kLowerEncoded]) {
		const cmp = compareKeys(encoded, range[kLowerEncoded]);
		if (range.lowerOpen ? cmp <= 0 : cmp < 0) return false;
	}
	if (range[kUpperEncoded]) {
		const cmp = compareKeys(encoded, range[kUpperEncoded]);
		if (range.upperOpen ? cmp >= 0 : cmp > 0) return false;
	}
	return true;
}
