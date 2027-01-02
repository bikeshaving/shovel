/**
 * BroadcastChannel, by the HTML standard:
 * https://html.spec.whatwg.org/multipage/web-messaging.html#broadcasting-to-other-browsing-contexts
 *
 * The channels of one scope hear one another here. A transport carries their
 * messages to other scopes, which may be in another realm, process or machine.
 *
 * Nothing is read from the global object until a scope is made, and every
 * class it needs can be passed in, so this works in a realm with no Node.js
 * or web APIs of its own.
 *
 * It can share a realm with code that isn't trusted, such as a page's. That
 * code may replace any builtin after the scope is made, so nothing here calls
 * a method it could have replaced: no Map, Set, array method or iterator, only
 * functions taken beforehand and properties of records that are never handed
 * out. Keep it that way; the tests for a hostile realm check it.
 */

const {apply} = Reflect;

/** Carries messages between scopes. */
export interface BroadcastTransport {
	/**
	 * Send a message to the other scopes. It must not come back to this one.
	 * If this or `subscribe()` throws, the code that used the channel gets an
	 * OperationError with the same message, never the error itself.
	 * The data is already a copy, shared with this scope: don't change it.
	 */
	publish(name: string, data: unknown): void;

	/**
	 * Called when the first channel of a name opens. Returns a function that is
	 * called when the last one closes.
	 */
	subscribe(name: string, deliver: (data: unknown) => void): () => void;
}

export interface BroadcastScopeOptions {
	/** Without one, messages stay in the scope. */
	transport?: BroadcastTransport | null;

	/** What an event's origin is. An empty string by default. */
	origin?: () => string;

	/** Run a callback as a task of its own: setImmediate, or else setTimeout. */
	queueTask?: (callback: () => void) => void;

	/** The realm's own classes and functions, by default the global ones. */
	EventTarget?: typeof globalThis.EventTarget;
	MessageEvent?: new (type: string, init?: MessageEventInit) => Event;
	DOMException?: new (message?: string, name?: string) => Error;
	structuredClone?: (value: unknown) => unknown;
}

export interface BroadcastScope {
	/** The class, whose instances hear one another. */
	readonly BroadcastChannel: BroadcastChannelConstructor;

	/** Give a message from elsewhere to this scope's channels only. */
	deliver(name: string, data: unknown): void;

	/**
	 * Replace the transport, moving the channels that are open to it. Does
	 * nothing if it is the current one.
	 */
	setTransport(transport: BroadcastTransport | null): void;
}

type MessageHandler =
	((this: BroadcastChannel, event: MessageEvent) => any) | null;

export interface BroadcastChannel extends EventTarget {
	readonly name: string;
	onmessage: MessageHandler;
	onmessageerror: MessageHandler;
	postMessage(message: any): void;
	close(): void;
}

export interface BroadcastChannelConstructor {
	new (name: string): BroadcastChannel;
	readonly prototype: BroadcastChannel;
}

interface Handler {
	callback: object;
	listener: (event: Event) => void;
}

interface ChannelState {
	readonly name: string;
	readonly channel: EventTarget;
	closed: boolean;
	message: Handler | null;
	messageerror: Handler | null;

	// The open channels of a name are a list, in the order they were made,
	// which is the order a message reaches them
	previous: ChannelState | null;
	next: ChannelState | null;
}

/** A name with open channels. */
interface Entry {
	first: ChannelState | null;
	last: ChannelState | null;

	/** Ends the subscription. Null if there is none. */
	stop: (() => void) | null;
}

/** Make a BroadcastChannel class whose channels hear one another. */
export function createBroadcastScope(
	options: BroadcastScopeOptions = {},
): BroadcastScope {
	const {
		origin = () => "",
		queueTask = getQueueTask(),
		EventTarget = globalThis.EventTarget,
		MessageEvent = globalThis.MessageEvent,
		DOMException = globalThis.DOMException,
		structuredClone = globalThis.structuredClone,
	} = options;

	const {addEventListener, dispatchEvent, removeEventListener} =
		EventTarget.prototype;

	// By name, and with no prototype for a name to be found on
	const entries: Record<string, Entry> = Object.create(null);
	let transport = options.transport ?? null;

	/** Returns what ends the subscription, or null without a transport. */
	function subscribe(name: string): (() => void) | null {
		if (transport === null) return null;
		let active = true;
		const stop = transport.subscribe(name, (data) => {
			if (active) deliver(name, data, null);
		});
		return () => {
			active = false;
			stop();
		};
	}

	/**
	 * Call the transport for code that may not be trusted. What it throws may
	 * belong to another realm, and would give that code the realm's Function.
	 */
	function callTransport<T>(call: () => T): T {
		try {
			return call();
		} catch (error) {
			throw new DOMException(getMessage(error), "OperationError");
		}
	}

	function deliver(
		name: string,
		data: unknown,
		from: ChannelState | null,
	): void {
		let state = entries[name]?.first ?? null;
		for (; state !== null; state = state.next) {
			if (state !== from) queueDelivery(state, data);
		}
	}

	function queueDelivery(state: ChannelState, data: unknown): void {
		queueTask(() => {
			// It may have closed since the message was sent
			if (state.closed) return;
			apply(dispatchEvent, state.channel, [createEvent(data)]);
		});
	}

	/** Every channel gets a copy of its own. */
	function createEvent(data: unknown): Event {
		// With no prototype, since the constructor reads other members as well
		const init = {__proto__: null, data: null as unknown, origin: origin()};
		try {
			init.data = structuredClone(data);
		} catch (_error) {
			return new MessageEvent("messageerror", init);
		}
		return new MessageEvent("message", init);
	}

	function serialize(message: unknown): unknown {
		try {
			return structuredClone(message);
		} catch (error) {
			// Anything else was thrown by the message itself, as from a getter
			if ((error as Error | null)?.name !== "DataCloneError") throw error;
			throw new DOMException(getMessage(error), "DataCloneError");
		}
	}

	/**
	 * Set an event handler attribute. It runs in turn with the listeners, from
	 * where it was first set, and keeps that place when it is replaced.
	 */
	function setHandler(
		state: ChannelState,
		type: "message" | "messageerror",
		value: unknown,
	): void {
		const handler = state[type];
		const isCallback =
			typeof value === "function" ||
			(typeof value === "object" && value !== null);
		if (!isCallback) {
			state[type] = null;
			if (handler !== null) {
				apply(removeEventListener, state.channel, [type, handler.listener]);
			}
		} else if (handler !== null) {
			handler.callback = value;
		} else {
			const added: Handler = {
				callback: value,
				listener(event) {
					const {callback} = added;
					if (typeof callback !== "function") return;
					apply(callback as () => unknown, state.channel, [event]);
				},
			};
			state[type] = added;
			apply(addEventListener, state.channel, [type, added.listener]);
		}
	}

	class BroadcastChannel extends EventTarget {
		// An exception to the house style: a symbol would be an own key, which
		// hands the state to whoever asks for the channel's keys. It is also what
		// makes the members throw for an object that is not a channel.
		// eslint-disable-next-line @b9g/no-private-fields -- see above
		#state: ChannelState;

		constructor(name: string) {
			requireArgument("construct 'BroadcastChannel'", arguments.length);
			const key = `${name}`;
			super();
			const state: ChannelState = {
				name: key,
				channel: this,
				closed: false,
				message: null,
				messageerror: null,
				previous: null,
				next: null,
			};
			this.#state = state;

			// Subscribe before anything else changes, in case it throws. An entry
			// has no subscription if the transport refused it in setTransport().
			let entry = entries[key];
			const stop = entry?.stop ?? callTransport(() => subscribe(key));
			if (entry === undefined) {
				entry = entries[key] = {first: null, last: null, stop: null};
			}
			entry.stop = stop;
			state.previous = entry.last;
			if (entry.last === null) entry.first = state;
			else entry.last.next = state;
			entry.last = state;
		}

		get name(): string {
			return this.#state.name;
		}

		get onmessage(): MessageHandler {
			return (this.#state.message?.callback ?? null) as MessageHandler;
		}

		set onmessage(value: MessageHandler) {
			setHandler(this.#state, "message", value);
		}

		get onmessageerror(): MessageHandler {
			return (this.#state.messageerror?.callback ?? null) as MessageHandler;
		}

		set onmessageerror(value: MessageHandler) {
			setHandler(this.#state, "messageerror", value);
		}

		postMessage(message: any): void {
			const state = this.#state;
			requireArgument(
				"execute 'postMessage' on 'BroadcastChannel'",
				arguments.length,
			);
			if (state.closed) {
				throw new DOMException(
					"BroadcastChannel is closed",
					"InvalidStateError",
				);
			}
			const data = serialize(message);
			deliver(state.name, data, state);
			callTransport(() => transport?.publish(state.name, data));
		}

		close(): void {
			const state = this.#state;
			if (state.closed) return;
			state.closed = true;
			const entry = entries[state.name];
			if (state.previous === null) entry.first = state.next;
			else state.previous.next = state.next;
			if (state.next === null) entry.last = state.previous;
			else state.next.previous = state.previous;
			if (entry.first !== null) return;
			delete entries[state.name];
			callTransport(() => entry.stop?.());
		}
	}

	// Web IDL makes an interface's members enumerable
	const {prototype} = BroadcastChannel;
	for (const key of Object.getOwnPropertyNames(prototype)) {
		if (key === "constructor") continue;
		Object.defineProperty(prototype, key, {enumerable: true});
	}
	Object.defineProperty(prototype, Symbol.toStringTag, {
		value: "BroadcastChannel",
		configurable: true,
	});

	return {
		BroadcastChannel,
		deliver(name, data) {
			deliver(name, data, null);
		},
		setTransport(value) {
			// Leaving a transport and coming straight back can lose messages
			if (value === transport) return;
			for (const name in entries) {
				const entry = entries[name];
				const {stop} = entry;
				entry.stop = null;
				try {
					stop?.();
				} catch (_error) {
					// The old transport may already be shut down
				}
			}
			transport = value;
			let failure: {error: unknown} | null = null;
			for (const name in entries) {
				try {
					entries[name].stop = subscribe(name);
				} catch (error) {
					failure ??= {error};
				}
			}
			if (failure !== null) throw failure.error;
		},
	};
}

function getQueueTask(): (callback: () => void) => void {
	const {setImmediate, setTimeout} = globalThis;
	// setTimeout waits a millisecond or more in most runtimes
	return typeof setImmediate === "function"
		? (callback) => {
			setImmediate(callback);
		}
		: (callback) => {
			setTimeout(callback, 0);
		};
}

function getMessage(error: unknown): string {
	const message = (error as Error | null | undefined)?.message;
	return typeof message === "string" ? message : "";
}

function requireArgument(action: string, count: number): void {
	if (count > 0) return;
	throw new TypeError(
		`Failed to ${action}: 1 argument required, but only 0 present.`,
	);
}
