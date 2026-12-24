/**
 * IDBVersionChangeEvent implementation.
 */

import {assertBrand} from "./brand.js";

const kOldVersion = Symbol("oldVersion");
const kNewVersion = Symbol("newVersion");

export interface IDBVersionChangeEvent {
	[kOldVersion]: number;
	[kNewVersion]: number | null;
}

export class IDBVersionChangeEvent extends Event {
	constructor(
		type: string,
		init?: {
			oldVersion?: number;
			newVersion?: number | null;
			bubbles?: boolean;
			cancelable?: boolean;
		},
	) {
		super(type, {
			bubbles: init?.bubbles ?? false,
			cancelable: init?.cancelable ?? false,
		});
		this[kOldVersion] = init?.oldVersion ?? 0;
		this[kNewVersion] = init?.newVersion ?? null;
	}

	get oldVersion(): number {
		assertBrand(this, kOldVersion);
		return this[kOldVersion];
	}

	get newVersion(): number | null {
		assertBrand(this, kOldVersion);
		return this[kNewVersion];
	}

	get [Symbol.toStringTag](): string {
		return "IDBVersionChangeEvent";
	}
}
