# @b9g/url

`URL` and `URLSearchParams` in plain JavaScript, by the [WHATWG URL standard](https://url.spec.whatwg.org/). No dependencies and no native code, so they behave the same in every runtime, and they work in realms that have neither class.

```js
import {URL, URLSearchParams} from "@b9g/url";

const url = new URL("../posts?page=2", "https://example.com/api/users/");
url.pathname; // "/api/posts"
url.searchParams.get("page"); // "2"
```

The package does not install globals. The classes have the standard's whole API except `URL.createObjectURL()` and `URL.revokeObjectURL()`, which belong to the runtime's Blob store.

An instance works wherever a string is expected, such as `fetch(url)` or the runtime's own `new URL(url)`. It is not an `instanceof` the runtime's `URL`, so an API that checks for that, such as Node's `fs`, needs `url.href`. `@b9g/match-pattern` takes it as it is. TypeScript also wants `url.href` for the runtime's APIs with Bun's types, whose `URLSearchParams` has a `toJSON()` that the standard does not.

## Conformance

The package's tests run the [Web Platform Tests](https://github.com/web-platform-tests/wpt)' current data for parsing, setters and domains. All of it passes, except 7 cases that use characters from Unicode 18, which are skipped on a runtime that has Unicode 17.

The suite's own test files also run, unmodified, at the commit that this repository pins. Of 2,104 subtests, 2,091 pass, including every Web IDL check. What does not is listed in [`url.json`](../shovel-wpt/test/expectations/url.json): 9 expect a domain with invalid Punycode to be rejected, which the standard has since changed, 2 are about Bun's `formData()`, and 2 come from how the tests are set up here.

International domains are fully supported. JavaScript's own `normalize()` and Unicode property escapes do most of the work of UTS #46, and about 4 KB of tables cover the rest: bidirectional text, joining characters and viramas.

## Performance

An `http(s)` URL that is already in its normal form, as almost every request's is, is recognized by one RegExp and split only when a part of it is read. Everything else goes through the full parser.

| Benchmark | Node | Node native | Bun | Bun native |
|---|---|---|---|---|
| `new URL()`, a request URL | 117 ns | 354 ns | 121 ns | 65 ns |
| `new URL()`, a path with a base | 208 ns | 291 ns | 217 ns | 124 ns |
| `new URL()`, needs normalizing | 1.5 µs | 0.5 µs | 1.5 µs | 0.2 µs |
| `new URL()`, international domain | 3.9 µs | 0.8 µs | 3.6 µs | 0.9 µs |
| Read `pathname` | 4.5 ns | 9.9 ns | 2.8 ns | 22 ns |
| Set `pathname`, read `href` | 113 ns | 364 ns | 99 ns | 251 ns |
| `new URL().searchParams.get()` | 372 ns | 457 ns | 385 ns | 326 ns |

So it is faster than Node's own `URL` for ordinary URLs, and slower than Bun's at parsing. Measured on Node 26.13 and Bun 1.5.0; see `bench/url.bench.js`.

## License

MIT
