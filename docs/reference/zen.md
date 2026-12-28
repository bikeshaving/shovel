# @b9g/zen

SQL database API with versioned migrations, inspired by [IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API)'s upgrade pattern.

See [ZenDB documentation](https://github.com/bikeshaving/ZenDB) for full API including Zod schemas and relationships.

---

## ZenDBFactory

Global `self.zenDB` opens the databases configured in `shovel.json`. It is shaped like `self.indexedDB`, with promises instead of requests. Shovel installs it on Node and Bun when at least one database is configured.

### open(name: string, version?: number, onUpgrade?: UpgradeCallback): Promise\<Database\>

Opens a database, running migrations if its stored version is older.

```typescript
self.addEventListener("activate", (event) => {
  event.waitUntil(
    self.zenDB.open("main", 1, (event) => {
      event.waitUntil(
        event.db.exec`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)`
      );
    })
  );
});
```

Each worker has one connection per database, which every call shares. Without a version, `open()` resolves to that connection, so request handlers don't repeat the version:

```typescript
const db = await self.zenDB.open("main");
```

| Parameter | Type | Description |
|-----------|------|-------------|
| `name` | `string` | Database name from config |
| `version` | `number` | Target schema version, a positive integer |
| `onUpgrade` | `function` | Migration callback |

**Rejects** with:

- `InvalidStateError` if no version is given and the database isn't open in this worker
- `VersionError` if the database is already open in this worker at another version
- `TypeError` if the version isn't a positive integer

### close(name: string): Promise\<void\>

Closes a database connection. The next `open()` needs a version again.

### closeAll(): Promise\<void\>

Closes all database connections.

### Migrating from self.databases

`self.databases` is deprecated. It still works, shares its connections with `self.zenDB`, and logs a warning the first time it is used. The `databases` key in `shovel.json` stays as it is.

| Before | After |
|--------|-------|
| `self.databases.open("main", 1, onUpgrade)` | `self.zenDB.open("main", 1, onUpgrade)` |
| `self.databases.get("main")` | `await self.zenDB.open("main")` |
| `self.databases.close("main")` | `self.zenDB.close("main")` |

`databases.open()` ignored the version if the database was already open; `zenDB.open()` rejects if it differs.

---

## UpgradeEvent

Passed to the `onUpgrade` callback.

| Property | Type | Description |
|----------|------|-------------|
| `db` | `Database` | Database instance |
| `oldVersion` | `number` | Previous version (0 if new) |
| `newVersion` | `number` | Target version |

### waitUntil(promise: Promise\<any\>): void

Waits for the migration to complete.

```typescript
self.zenDB.open("main", 2, (event) => {
  event.waitUntil(
    (async () => {
      if (event.oldVersion < 1) {
        await event.db.exec`CREATE TABLE users (...)`;
      }
      if (event.oldVersion < 2) {
        await event.db.exec`ALTER TABLE users ADD COLUMN email TEXT`;
      }
    })()
  );
});
```

---

## Database

### exec\`sql\`: Promise\<void\>

Executes SQL without returning results.

```typescript
await db.exec`INSERT INTO users (name) VALUES (${"Alice"})`;
await db.exec`DROP TABLE IF EXISTS old_table`;
```

### all\<T\>\`sql\`: Promise\<T[]\>

Returns all matching rows.

```typescript
const users = await db.all<User>`SELECT * FROM users`;
```

### get\<T\>\`sql\`: Promise\<T | undefined\>

Returns the first matching row or undefined.

```typescript
const user = await db.get<User>`SELECT * FROM users WHERE id = ${1}`;
```

### query\<T\>\`sql\`: Promise\<T[]\>

Alias for `all`.

---

## Configuration

Configure in `shovel.json`:

```json
{
  "databases": {
    "main": {
      "module": "@b9g/zen/bun",
      "url": "sqlite://./data/app.db"
    }
  }
}
```

### Fields

| Field | Type | Description |
|-------|------|-------------|
| `module` | `string` | Driver module path |
| `export` | `string` | Named export (default: `"default"`) |
| `url` | `string` | Database connection URL |

### URL Formats

| Database | Format |
|----------|--------|
| SQLite | `sqlite://./path/to/db.sqlite` |
| PostgreSQL | `postgres://user:pass@host:5432/dbname` |

---

## Drivers

| Module | Description |
|--------|-------------|
| `@b9g/zen/bun` | Bun's built-in SQL client: SQLite, PostgreSQL, MySQL |
| `@b9g/zen/node` | Node's built-in `node:sqlite`, on Node 22.13 or later |
| `@b9g/zen/sqlite` | SQLite through `better-sqlite3` |
| `@b9g/zen/postgres` | PostgreSQL through `postgres` |
| `@b9g/zen/mysql` | MySQL through `mysql2` |

### Cloudflare D1

```json
{
  "databases": {
    "main": { "binding": "DB" }
  }
}
```

---

## See Also

- [shovel.json](./shovel-json.md) - Configuration reference
- [Cache](./cache.md) - Request/Response caching
- [FileSystem](./filesystem.md) - File storage

