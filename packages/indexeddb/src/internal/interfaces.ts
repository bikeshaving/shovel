/**
 * Makes the classes look like Web IDL interfaces from the outside.
 *
 * The classes in this directory are ordinary classes: their constructors take
 * arguments, their methods are not enumerable, and three of them inherit from
 * SafeEventTarget. The Web IDL binding rules say otherwise, and code written
 * for browsers can observe the difference:
 *
 * - attributes and operations are enumerable properties of the prototype;
 * - `Object.prototype.toString` gives `[object <Interface>]`;
 * - an interface without a constructor throws a TypeError when called, with
 *   or without `new`, and has a `length` of 0;
 * - an interface that inherits from EventTarget has EventTarget.prototype as
 *   the prototype of its own prototype.
 *
 * `defineInterface` returns the public interface object for a class. It
 * shares the class's prototype, so `instanceof` works with either, and the internal code goes on constructing the class directly.
 */

import {SafeEventTarget} from "./event-target.js";

interface InterfaceOptions {
	/** The public interface object this one inherits from */
	parent?: abstract new (...args: any) => any;

	/** The interface inherits from EventTarget directly */
	eventTarget?: boolean;

	/**
	 * What `new Interface(...args)` does. Without it the interface cannot be
	 * constructed, which is the case for most of them.
	 */
	construct?: (args: unknown[]) => object;

	/**
	 * Operations whose `length` should not count every parameter: Web IDL
	 * counts required arguments only, and a parameter the class declares may
	 * be optional in the interface.
	 */
	lengths?: Record<string, number>;
}

function makeEnumerable(target: object, skip: string[]): void {
	for (const key of Object.getOwnPropertyNames(target)) {
		// Names with a leading underscore are internal, not part of the interface
		if (skip.includes(key) || key.startsWith("_")) continue;
		const descriptor = Object.getOwnPropertyDescriptor(target, key)!;
		if (descriptor.enumerable || !descriptor.configurable) continue;
		Object.defineProperty(target, key, {...descriptor, enumerable: true});
	}
}

export function defineInterface<T extends abstract new (...args: any) => any>(
	Class: T,
	name: string,
	options: InterfaceOptions = {},
): T {
	const prototype = Class.prototype;
	const {construct} = options;

	// A method cannot be called with `new`, so this has to be a function expression
	const Interface = {
		// eslint-disable-next-line object-shorthand
		[name]: function (...args: unknown[]) {
			if (construct && new.target) return construct(args);
			throw new TypeError("Illegal constructor");
		},
	}[name] as unknown as T;

	// Static operations, such as IDBKeyRange.only()
	for (const key of Object.getOwnPropertyNames(Class)) {
		if (key === "length" || key === "name" || key === "prototype") continue;
		Object.defineProperty(Interface, key, {
			...Object.getOwnPropertyDescriptor(Class, key)!,
			enumerable: true,
		});
	}

	makeEnumerable(prototype, ["constructor"]);
	for (const [key, length] of Object.entries(options.lengths ?? {})) {
		Object.defineProperty(prototype[key], "length", {
			value: length,
			configurable: true,
		});
	}
	Object.defineProperty(prototype, Symbol.toStringTag, {
		value: name,
		writable: false,
		enumerable: false,
		configurable: true,
	});
	Object.defineProperty(prototype, "constructor", {
		value: Interface,
		writable: true,
		enumerable: false,
		configurable: true,
	});
	Object.defineProperty(Interface, "prototype", {
		value: prototype,
		writable: false,
		enumerable: false,
		configurable: false,
	});

	if (options.eventTarget) {
		// Keep SafeEventTarget's dispatch, and put EventTarget.prototype where
		// the binding rules want it
		for (const key of Object.getOwnPropertyNames(SafeEventTarget.prototype)) {
			if (key === "constructor") continue;
			Object.defineProperty(
				prototype,
				key,
				Object.getOwnPropertyDescriptor(SafeEventTarget.prototype, key)!,
			);
		}
		Object.setPrototypeOf(prototype, EventTarget.prototype);
		Object.setPrototypeOf(Interface, EventTarget);
	} else if (options.parent) {
		Object.setPrototypeOf(Interface, options.parent);
	}

	return Interface;
}
