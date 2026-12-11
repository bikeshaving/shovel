/**
 * Browser APIs that Web Platform Tests reach for and this runtime lacks.
 *
 * None of these is part of the API under test. They exist so that a test
 * file loads and its other subtests run; anything that genuinely needs the
 * missing feature still fails. Keep this list short and say why each is here.
 */

const globals = globalThis as any;

/**
 * FileReader: tests read a stored Blob back with it. A real, if minimal,
 * implementation over Blob.arrayBuffer() and Blob.text().
 */
if (typeof globals.FileReader === "undefined") {
	globals.FileReader = class FileReader extends EventTarget {
		result: unknown;
		error: unknown;
		readyState: number;
		onload: ((event: Event) => void) | null;
		onerror: ((event: Event) => void) | null;
		onloadend: ((event: Event) => void) | null;

		constructor() {
			super();
			this.result = null;
			this.error = null;
			this.readyState = 0;
			this.onload = null;
			this.onerror = null;
			this.onloadend = null;
		}

		#read(promise: Promise<unknown>): void {
			this.readyState = 1;
			promise.then(
				(result) => {
					this.result = result;
					this.#finish("load");
				},
				(error) => {
					this.error = error;
					this.#finish("error");
				},
			);
		}

		#finish(type: "load" | "error"): void {
			this.readyState = 2;
			for (const name of [type, "loadend"] as const) {
				// The handler attribute runs as a listener, so it sees event.target
				const handler = this[`on${name}`];
				const listener = (event: Event): void => handler?.call(this, event);
				this.addEventListener(name, listener, {once: true});
				this.dispatchEvent(new Event(name));
				this.removeEventListener(name, listener);
			}
		}

		readAsArrayBuffer(blob: Blob): void {
			this.#read(blob.arrayBuffer());
		}

		readAsText(blob: Blob): void {
			this.#read(blob.text());
		}
	};
}

/**
 * Geometry and image types: structured-clone.any.js constructs one of each
 * at load time, so without the names the whole file fails to load. These are
 * plain classes that structured clone does not know, so the subtests that
 * store them fail, as they should until the runtime has the real types.
 */
for (const name of [
	"DOMMatrix",
	"DOMMatrixReadOnly",
	"DOMPoint",
	"DOMPointReadOnly",
	"DOMRect",
	"DOMRectReadOnly",
	"DOMQuad",
]) {
	if (typeof globals[name] === "undefined") {
		globals[name] = {
			[name]: class {
				get [Symbol.toStringTag](): string {
					return name;
				}
			},
		}[name];
	}
}
if (typeof globals.ImageData === "undefined") {
	globals.ImageData = class ImageData {
		width: number;
		height: number;
		data: Uint8ClampedArray;
		constructor(width: number, height: number) {
			this.width = width;
			this.height = height;
			this.data = new Uint8ClampedArray(width * height * 4);
		}
	};
}

/**
 * idlharness.js asks what kind of global it is in before deciding which
 * interfaces should exist, and knows only browsers' answers. IndexedDB is
 * exposed to windows and workers alike, so answer "a window", as its sniff
 * expects: a `Window` name on the global.
 */
if (typeof globals.Window === "undefined") {
	globals.Window = function Window() {};
}
