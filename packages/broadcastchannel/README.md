# @b9g/broadcastchannel

[`BroadcastChannel`](https://developer.mozilla.org/en-US/docs/Web/API/BroadcastChannel) for any JavaScript realm, with a pluggable transport that carries messages between realms, processes or machines. No dependencies.

```js
import {createBroadcastScope} from "@b9g/broadcastchannel";

const {BroadcastChannel} = createBroadcastScope();

const a = new BroadcastChannel("news");
const b = new BroadcastChannel("news");
b.onmessage = (event) => console.log(event.data); // "hello"
a.postMessage("hello");
```

A scope is a set of channels that hear one another. The package installs no globals.

## Transports

A transport connects a scope to others. It has two methods:

```js
const scope = createBroadcastScope({
  transport: {
    // Send a message to the other scopes, but not back to this one
    publish(name, data) {
      process.send({name, data});
    },
    // The first channel of a name has opened. Call deliver(data) for each
    // message from elsewhere. The function returned is called when the last
    // channel of that name closes.
    subscribe(name, deliver) {
      const listener = (message) => {
        if (message.name === name) deliver(message.data);
      };
      process.on("message", listener);
      return () => process.off("message", listener);
    },
  },
});
```

`scope.deliver(name, data)` hands in a message without a subscription, and `scope.setTransport(transport)` changes the transport and moves the open channels to it.

`data` has already been copied, and each channel that receives it gets another copy, so a transport must not change it. If a transport crosses a boundary by JSON, only what JSON can hold gets through.

## Other realms

Everything the class needs from its realm can be passed in, for a sandbox or a page that has its own classes:

```js
createBroadcastScope({
  origin: () => location.origin,
  queueTask,
  EventTarget,
  MessageEvent,
  DOMException,
  structuredClone,
});
```

They default to the globals. `queueTask` defaults to `setImmediate()`, or to `setTimeout()` where there is none. Which scopes may hear one another, for instance only those of the same origin, is up to the transport.

## Conformance

All 20 subtests of the [Web Platform Tests](https://github.com/web-platform-tests/wpt/tree/master/webmessaging/broadcastchannel) that can run without a document pass. Those that need frames, workers or blobs are not run.

## License

MIT
