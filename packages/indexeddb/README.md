# @b9g/indexeddb

An implementation of the [IndexedDB API](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API) for JavaScript runtimes that don't have one: servers, workers, and embedded realms. It is written in TypeScript with no native dependencies, and storage is pluggable.

```ts
import {IDBFactory, MemoryBackend} from "@b9g/indexeddb";

const indexedDB = new IDBFactory(new MemoryBackend());

const request = indexedDB.open("notes", 1);
request.onupgradeneeded = () => {
  request.result.createObjectStore("notes", {keyPath: "id", autoIncrement: true});
};
request.onsuccess = () => {
  const db = request.result;
  db.transaction("notes", "readwrite").objectStore("notes").add({text: "hello"});
};
```

The package exports the API's classes (`IDBFactory`, `IDBDatabase`, `IDBTransaction`, `IDBObjectStore`, `IDBIndex`, `IDBCursor`, `IDBCursorWithValue`, `IDBKeyRange`, `IDBRequest`, `IDBOpenDBRequest`, `IDBVersionChangeEvent`). It does not install globals; assign them yourself if you need `globalThis.indexedDB`.

## Backends

| Entry | Backend | Storage | Runs in |
|---|---|---|---|
| `@b9g/indexeddb` or `@b9g/indexeddb/memory` | `MemoryBackend` | In memory, gone when the process ends | Any realm with `structuredClone()` |
| `@b9g/indexeddb/sqlite` | `SQLiteBackend` | One SQLite file per database | Bun (`bun:sqlite`) and Node 22.13 or later (`node:sqlite`) |

```ts
import {IDBFactory} from "@b9g/indexeddb";
import {SQLiteBackend} from "@b9g/indexeddb/sqlite";

const indexedDB = new IDBFactory(new SQLiteBackend("./data/indexeddb"));
```

Neither Bun nor Node 22.13 and later needs anything installed: each has SQLite built in. On older Node, install `better-sqlite3` and the backend uses it instead.

**Blobs on Node.** The SQLite backend stores values with `node:v8`'s serializer. Bun's serializes `Blob` and `File`; Node's does not, so on Node a stored `Blob` reads back as an empty object. The memory backend keeps Blobs on both.

The main entry and the memory backend import no Node modules, so they can be bundled for a browser-like realm. Only the SQLite entry needs Node APIs.

One check depends on the host. Telling a `Proxy` from its target takes `util.types.isProxy`, which Node, Bun and workerd provide. In a realm without it, a proxied array or `Date` is accepted as a key where the specification says to reject it.

## Writing a backend

A backend implements `IDBBackend` from the main entry. The API layer handles requests, events, transaction scheduling, key validation and version changes; the backend stores records under encoded keys.

- **Keys** arrive as `Uint8Array`s encoded so that comparing bytes gives IndexedDB's key order.
- **Values** go through the backend's `codec`, an `IDBValueCodec`. `encode` receives a value the API layer has already cloned and returns whatever the backend wants to store; `decode` returns a fresh value for each read. `MemoryBackend` stores the clone itself; `SQLiteBackend` stores bytes from `node:v8`.
- **Only `open()` is asynchronous.** Every method on a connection, a transaction and a cursor is synchronous, so a backend over remote storage needs either synchronous access to it or a local copy that it loads on open and writes back on commit.

## Conformance

Both backends run the IndexedDB files of the [Web Platform Tests](https://github.com/web-platform-tests/wpt) with the suite's own `testharness.js`, unmodified, one file per process. Of the 1,519 subtests that report a result, 1,505 pass (99.1%), the same for each backend. These runs are on Bun; on Node, the SQLite backend fails the Blob tests as well (see above).

Everything that does not pass is listed in [`packages/shovel-wpt/test/expectations/indexeddb.json`](../shovel-wpt/test/expectations/indexeddb.json):

- **Host types** (8): `DOMMatrix` and the other geometry types, `ImageData` and `XMLHttpRequest` don't exist in Bun or Node, so values of those types can't be stored.
- **Prototype setters** (3): a result is built by assignment, so a setter someone has put on `Object.prototype` is called.
- **Timing** (2): one case needs a microtask checkpoint between two listeners of one event, and one `open()` reports `blocked` where browsers go straight to `upgradeneeded`.
- **The global** (1): the test wants `indexedDB` to be a getter on the global object, which is up to whoever installs it.

One file, for storage buckets, does not load, so its subtests are not in the count.

## With Shovel

On Bun and Node, Shovel installs `self.indexedDB` in the ServiceWorker scope, backed by `SQLiteBackend` with its files under the build's `data` directory. To use another backend, set `indexedDB` in `shovel.json`:

```json
{
  "indexedDB": {"module": "@b9g/indexeddb/memory", "export": "MemoryBackend"}
}
```
