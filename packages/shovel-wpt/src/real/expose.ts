/** Define a global the way a browser does: writable, not enumerable. */
export function expose(name: string, value: unknown): void {
	Object.defineProperty(globalThis, name, {
		value,
		writable: true,
		configurable: true,
		enumerable: false,
	});
}
