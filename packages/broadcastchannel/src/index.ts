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
 */

/** Carries messages between scopes. */
export interface BroadcastTransport {
	/**
	 * Send a message to the other scopes. It must not come back to this one.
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

	/** Replace the transport, moving the channels that are open to it. */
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

const kName = Symbol("name");
const kClosed = Symbol("closed");
const kHandlers = Symbol("handlers");

interface ChannelSlots {
	[kName]: string;
	[kClosed]: boolean;
	[kHandlers]: Map<string, Handler>;
}

type Channel = EventTarget & ChannelSlots;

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

	// The open channels of each name, in the order they were made, which is the
	// order a message reaches them
	const open = new Map<string, Set<Channel>>();
	const subscriptions = new Map<string, () => void>();
	let transport = options.transport ?? null;

	function subscribe(name: string): void {
		if (transport === null) return;
		subscriptions.set(
			name,
			transport.subscribe(name, (data) => deliver(name, data, null)),
		);
	}

	function unsubscribe(name: string): void {
		const stop = subscriptions.get(name);
		subscriptions.delete(name);
		stop?.();
	}

	function deliver(name: string, data: unknown, from: Channel | null): void {
		for (const channel of open.get(name) ?? []) {
			if (channel === from) continue;
			queueTask(() => {
				// It may have closed since the message was sent
				if (!channel[kClosed]) channel.dispatchEvent(createEvent(data));
			});
		}
	}

	/** Every channel gets a copy of its own. */
	function createEvent(data: unknown): Event {
		let copy: unknown;
		try {
			copy = structuredClone(data);
		} catch (_error) {
			return new MessageEvent("messageerror", {origin: origin()});
		}
		return new MessageEvent("message", {data: copy, origin: origin()});
	}

	function serialize(message: unknown): unknown {
		try {
			return structuredClone(message);
		} catch (error) {
			// Anything else was thrown by the message itself, as from a getter
			if ((error as Error | null)?.name !== "DataCloneError") throw error;
			if (error instanceof DOMException) throw error;
			throw new DOMException((error as Error).message, "DataCloneError");
		}
	}

	class BroadcastChannel extends EventTarget {
		constructor(name: string) {
			requireArgument("construct 'BroadcastChannel'", arguments.length);
			super();
			const channel = this as unknown as Channel;
			channel[kName] = `${name}`;
			channel[kClosed] = false;
			channel[kHandlers] = new Map();

			const channels = open.get(channel[kName]);
			if (channels) {
				channels.add(channel);
			} else {
				open.set(channel[kName], new Set([channel]));
				subscribe(channel[kName]);
			}
		}

		get name(): string {
			return check(this)[kName];
		}

		get onmessage(): MessageHandler {
			return getHandler(check(this), "message");
		}

		set onmessage(value: MessageHandler) {
			setHandler(check(this), "message", value);
		}

		get onmessageerror(): MessageHandler {
			return getHandler(check(this), "messageerror");
		}

		set onmessageerror(value: MessageHandler) {
			setHandler(check(this), "messageerror", value);
		}

		postMessage(message: any): void {
			const channel = check(this);
			requireArgument(
				"execute 'postMessage' on 'BroadcastChannel'",
				arguments.length,
			);
			if (channel[kClosed]) {
				throw new DOMException(
					"BroadcastChannel is closed",
					"InvalidStateError",
				);
			}
			const data = serialize(message);
			deliver(channel[kName], data, channel);
			transport?.publish(channel[kName], data);
		}

		close(): void {
			const channel = check(this);
			if (channel[kClosed]) return;
			channel[kClosed] = true;
			const channels = open.get(channel[kName]);
			channels?.delete(channel);
			if (channels?.size === 0) {
				open.delete(channel[kName]);
				unsubscribe(channel[kName]);
			}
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
			for (const name of subscriptions.keys()) {
				try {
					unsubscribe(name);
				} catch (_error) {
					// The old transport may already be shut down
				}
			}
			transport = value;
			for (const name of open.keys()) subscribe(name);
		},
	};
}

function getQueueTask(): (callback: () => void) => void {
	// setTimeout waits a millisecond or more in most runtimes
	return typeof globalThis.setImmediate === "function"
		? (callback) => {
			globalThis.setImmediate(callback);
		}
		: (callback) => {
			globalThis.setTimeout(callback, 0);
		};
}

function requireArgument(action: string, count: number): void {
	if (count > 0) return;
	throw new TypeError(
		`Failed to ${action}: 1 argument required, but only 0 present.`,
	);
}

function check(value: object): Channel {
	if (!Object.hasOwn(value, kName)) throw new TypeError("Illegal invocation");
	return value as Channel;
}

function getHandler(channel: Channel, type: string): MessageHandler {
	return (channel[kHandlers].get(type)?.callback ?? null) as MessageHandler;
}

/**
 * An event handler attribute: it runs in turn with the listeners, from where
 * it was first set, and keeps that place when it is replaced.
 */
function setHandler(channel: Channel, type: string, value: unknown): void {
	const handlers = channel[kHandlers];
	const handler = handlers.get(type);
	const isCallback =
		typeof value === "function" ||
		(typeof value === "object" && value !== null);
	if (!isCallback) {
		if (handler) channel.removeEventListener(type, handler.listener);
		handlers.delete(type);
	} else if (handler) {
		handler.callback = value;
	} else {
		const added: Handler = {
			callback: value,
			listener(event) {
				const {callback} = added;
				if (typeof callback === "function") callback.call(channel, event);
			},
		};
		handlers.set(type, added);
		channel.addEventListener(type, added.listener);
	}
}
