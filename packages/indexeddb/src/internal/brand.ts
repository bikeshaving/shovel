/**
 * The brand check of a Web IDL interface.
 *
 * A symbol-keyed slot reads as undefined on an object that lacks it, so the
 * public members check their receiver before they touch one.
 */

/**
 * Throw a TypeError unless the object holds the slot itself. An own slot is
 * required: `Object.create(request)` inherits every slot and is still not a
 * request.
 */
export function assertBrand(object: object, slot: symbol): void {
	if (object == null || !Object.hasOwn(object, slot)) {
		throw new TypeError("Illegal invocation");
	}
}
