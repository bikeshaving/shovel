/**
 * IDBVersionChangeEvent implementation.
 */

export class IDBVersionChangeEvent extends Event {
	#oldVersion: number;
	#newVersion: number | null;

	get oldVersion(): number {
		return this.#oldVersion;
	}

	get newVersion(): number | null {
		return this.#newVersion;
	}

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
		this.#oldVersion = init?.oldVersion ?? 0;
		this.#newVersion = init?.newVersion ?? null;
	}

	get [Symbol.toStringTag](): string {
		return "IDBVersionChangeEvent";
	}
}
