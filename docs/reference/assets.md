# @b9g/assets

Static asset pipeline with content-based hashing.

---

## Import Attributes

Import assets using [import attributes](https://github.com/tc39/proposal-import-attributes):

```typescript
import logo from "./logo.svg" with { type: "asset", assetBase: "/assets/" };
import styles from "./styles.css" with { type: "asset", assetBase: "/assets/" };
import client from "./client.ts" with { type: "asset", assetBase: "/assets/" };

// logo = "/assets/logo-a1b2c3d4.svg"
// styles = "/assets/styles-e5f6g7h8.css"
// client = "/assets/client-i9j0k1l2.js"
```

### Attributes

| Attribute | Type | Description |
|-----------|------|-------------|
| `assetBase` | `string` | Required. URL path prefix |
| `assetName` | `string` | Override output filename |
| `type` | `"asset"` \| `"css"` | `"asset"` marks an asset import so TypeScript can type it (see [TypeScript](#typescript)); `"css"` extracts CSS from a JS bundle |

`type: "asset"` is optional at build time: an import with only `assetBase` is still an asset import. Use `type: "asset"` because it is the form TypeScript can type.

### Custom Filenames

```typescript
import favicon from "./favicon.ico" with {
  type: "asset",
  assetBase: "/",
  assetName: "favicon.ico"
};
// Returns: "/favicon.ico" (no hash)
```

### CSS Extraction

```typescript
import clientJs from "./client.ts" with { type: "asset", assetBase: "/assets/" };
import clientCss from "./client.ts" with { type: "css", assetBase: "/assets/" };
```

### TypeScript

Asset imports evaluate to URL strings. With TypeScript 7.1 or later, declare that once in your project, for example in `src/assets.d.ts`:

```typescript
declare module "*" with { type: "asset" } {
  const url: string;
  export default url;
}
```

Any import with `type: "asset"` is then typed as `string`, whatever the file, including `.ts` entry points that TypeScript would otherwise type as the module's own exports. The other attributes (`assetBase`, `assetName`) can be present. Imports without `type: "asset"` resolve as before.

Notes:

- TypeScript versions before 7.1 report a syntax error for this declaration, so only add the file once your project uses TypeScript 7.1+. Until then, declare the file types you import by extension, and put `// @ts-expect-error` above a `.ts` asset import, which an extension cannot cover:

  ```typescript
  declare module "*.css" {
    const url: string;
    export default url;
  }
  ```
- `type: "css"` imports are not covered by this declaration.
- Glob imports (`"./public/**/*"`) return an object mapping paths to URLs, but the declaration types them as `string` if they carry `type: "asset"`. Leave `type: "asset"` off glob imports.
- Do not declare `declare module "*"` without attributes. Under TypeScript 7.1 it also matches every import that has attributes, including `with { type: "json" }`, and types it with that declaration.
- Shovel's packages do not ship these declarations. They are global to your program, so they belong in your project, where you can change them.

---

## Supported File Types

### Transpiled

- TypeScript: `.ts`, `.tsx`, `.mts`, `.cts`
- JavaScript: `.js`, `.jsx`, `.mjs`, `.cjs`
- CSS: `.css`

### Static

- Images: `.svg`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.ico`
- Fonts: `.woff`, `.woff2`, `.ttf`, `.otf`, `.eot`
- Media: `.mp4`, `.webm`, `.mp3`, `.ogg`

---

## Assets Middleware

```typescript
import { assets } from "@b9g/assets/middleware";

router.use(assets());
```

### Options

| Option | Type | Default |
|--------|------|---------|
| `manifestPath` | `string` | `"assets.json"` |
| `cacheControl` | `string` | `"public, max-age=31536000, immutable"` |

---

## Asset Manifest

Generated at `[outdir]/server/assets.json`:

```json
{
  "assets": {
    "./logo.svg": {
      "source": "./logo.svg",
      "output": "assets/logo-a1b2c3d4.svg",
      "url": "/assets/logo-a1b2c3d4.svg",
      "hash": "a1b2c3d4",
      "size": 1234,
      "type": "image/svg+xml"
    }
  }
}
```

---

## Build Output

```
dist/
├── public/
│   ├── assets/
│   │   ├── app-abc123.js
│   │   └── styles-xyz789.css
│   └── favicon.ico
└── server/
    └── assets.json
```

---

## See Also

- [Middleware](./middleware.md) - Request processing
- [Router](./router.md) - URL routing

