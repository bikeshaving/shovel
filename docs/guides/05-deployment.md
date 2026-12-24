---
title: Deployment
description: Deploy Shovel applications to production
publish: true
---

# Deployment

Shovel applications can be deployed to various platforms. This guide covers production deployment patterns.

## Building for Production

```bash
shovel build src/server.ts
```

This creates a `dist/` directory with your bundled application:

```
dist/
├── server/
│   ├── worker.js      # Bundled ServiceWorker
│   ├── server.js      # Server entry point
│   └── package.json   # Dependencies
└── public/            # Static assets
```

---

## Node.js

### Direct Execution

```bash
cd dist/server
node server.js
```

### With Process Manager (PM2)

```bash
npm install -g pm2

cd dist/server
pm2 start server.js --name my-app -i max
```

PM2 ecosystem file (`ecosystem.config.js`):

```javascript
module.exports = {
  apps: [{
    name: "my-app",
    script: "server.js",
    cwd: "./dist/server",
    instances: "max",
    exec_mode: "cluster",
    env: {
      NODE_ENV: "production",
      PORT: 7777,
    },
  }],
};
```

### Environment Variables

```bash
PORT=8080 HOST=0.0.0.0 node dist/server/server.js
```

---

## Bun

### Direct Execution

```bash
cd dist/server
bun server.js
```

### With Multiple Workers

Configure workers in `shovel.json`:

```json
{
  "workers": 4
}
```

Or via environment variable:

```bash
WORKERS=4 bun dist/server/server.js
```

---

## Docker

### Dockerfile (Node.js)

```dockerfile
FROM node:20-slim AS builder

WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npx shovel build src/server.ts

FROM node:20-slim

WORKDIR /app
COPY --from=builder /app/dist/server ./
COPY --from=builder /app/dist/public ../public

ENV NODE_ENV=production
ENV PORT=7777
ENV HOST=0.0.0.0

EXPOSE 7777
CMD ["node", "server.js"]
```

### Dockerfile (Bun)

```dockerfile
FROM oven/bun:1 AS builder

WORKDIR /app
COPY package.json bun.lockb ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run shovel build src/server.ts

FROM oven/bun:1-slim

WORKDIR /app
COPY --from=builder /app/dist/server ./
COPY --from=builder /app/dist/public ../public

ENV NODE_ENV=production
ENV PORT=7777
ENV HOST=0.0.0.0

EXPOSE 7777
CMD ["bun", "server.js"]
```

### Docker Compose

```yaml
version: "3.8"

services:
  app:
    build: .
    ports:
      - "7777:7777"
    environment:
      - NODE_ENV=production
      - DATABASE_URL=postgres://user:pass@db:5432/myapp
    depends_on:
      - db

  db:
    image: postgres:15
    environment:
      - POSTGRES_USER=user
      - POSTGRES_PASSWORD=pass
      - POSTGRES_DB=myapp
    volumes:
      - postgres_data:/var/lib/postgresql/data

volumes:
  postgres_data:
```

---

## Cloudflare Workers

### Configuration

Set platform in `shovel.json`:

```json
{
  "platform": "cloudflare"
}
```

### Build

```bash
shovel build src/server.ts --platform cloudflare
```

Output structure:

```
dist/
├── server/
│   └── worker.js      # Single bundled worker
└── public/            # Static assets
```

### Wrangler config

Deploying needs a wrangler config that points at the build output. `--save` creates a `wrangler.toml`, or adds the missing settings to the config you have:

```bash
shovel build src/server.ts --platform cloudflare --save
```

Without `--save`, the build only warns about what is missing. The settings are:

| Setting | Value | Why |
|---------|-------|-----|
| `main` | `dist/server/worker.js` | The built worker |
| `compatibility_date` | `2024-09-23` | The first date with full `nodejs_compat` |
| `compatibility_flags` | `["nodejs_compat"]` | Shovel uses `AsyncLocalStorage` |
| `assets.directory` | `dist/public/` | Static assets |
| `assets.binding` | `ASSETS` | Lets the worker read the `public` directory |
| `assets.html_handling` | `none` | Keeps `.html` files readable under their own names |
| `assets.run_worker_first` | `true` | Runs your middleware for static files too |

`--save` only fills gaps: a value you set is never changed, and comments and formatting are kept. Like wrangler, it reads `wrangler.json`, then `wrangler.jsonc`, then `wrangler.toml`, including in parent directories, but it only edits a file in the project itself. If it can't edit a file safely, it leaves it alone and lists what to add. The `assets` settings are skipped if your worker has no static assets.

With `html_handling = "none"`, Cloudflare no longer serves `about.html` at `/about` or `index.html` at `/`; those requests go to your worker. Set another value if you want Cloudflare's behavior instead.

With `run_worker_first = true`, every request goes through your app, as on Node and Bun: authentication and other middleware cover static files, and the [assets middleware](./04-assets.md) serves them. With `false`, Cloudflare serves any file in `dist/public/` by itself, which saves a worker request but **skips your middleware**. Only use it if every file there is public.

If your config already has an `[assets]` table with a `directory`, `--save` doesn't add these last two settings, because they would change how your files are served. The build tells you about them instead.

Add your own bindings to the same file:

```toml
name = "my-app"
main = "dist/server/worker.js"
compatibility_date = "2024-09-23"
compatibility_flags = ["nodejs_compat"]

[assets]
directory = "dist/public/"
binding = "ASSETS"
html_handling = "none"
run_worker_first = true

[[d1_databases]]
binding = "DB"
database_name = "my-database"
database_id = "xxx"

[[r2_buckets]]
binding = "UPLOADS"
bucket_name = "my-uploads"
```

### Deploy

```bash
npx wrangler deploy
```

### Bindings

Configure Cloudflare bindings in `shovel.json`:

```json
{
  "databases": {
    "main": {
      "binding": "DB"
    }
  },
  "directories": {
    "uploads": {
      "binding": "UPLOADS"
    }
  }
}
```

---

## Browser Service Worker

The app runs in the visitor's browser, and any static host can serve it.

```bash
shovel build src/server.ts --platform web
```

Output structure:

```
dist/
├── server/
│   └── worker.js      # The Service Worker
└── public/            # Static assets
```

Serve the contents of `dist/public` and `dist/server/worker.js` from the root of the site, over HTTPS, with a page that registers the worker:

```html
<!doctype html>
<script>
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    location.reload();
  });
  navigator.serviceWorker.register("/worker.js");
</script>
```

A browser cannot do everything a server can. The [`@b9g/platform-web` README](https://github.com/bikeshaving/shovel/tree/main/packages/platform-web#limits) lists the limits, which include top-level await, environment variables and `HttpOnly` cookies.

---

## Reverse Proxy

### Nginx

```nginx
upstream shovel_app {
    server 127.0.0.1:7777;
    keepalive 64;
}

server {
    listen 80;
    server_name example.com;

    location / {
        proxy_pass http://shovel_app;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
    }

    location /static/ {
        alias /app/dist/public/;
        expires 1y;
        add_header Cache-Control "public, immutable";
    }
}
```

### Caddy

```
example.com {
    reverse_proxy localhost:7777

    handle /static/* {
        root * /app/dist/public
        file_server
        header Cache-Control "public, max-age=31536000, immutable"
    }
}
```

---

## Health Checks

Add a health check endpoint:

```typescript
router.route("/health").get(() => {
  return Response.json({ ok: true });
});

router.route("/ready").get(async () => {
  try {
    // Check database connection
    const db = databases.get("main");
    await db.get`SELECT 1`;
    return Response.json({ ok: true });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
});
```

### Docker Health Check

```dockerfile
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -f http://localhost:7777/health || exit 1
```

### Kubernetes

```yaml
apiVersion: v1
kind: Pod
spec:
  containers:
    - name: app
      image: my-app:latest
      livenessProbe:
        httpGet:
          path: /health
          port: 7777
        initialDelaySeconds: 5
        periodSeconds: 10
      readinessProbe:
        httpGet:
          path: /ready
          port: 7777
        initialDelaySeconds: 5
        periodSeconds: 10
```

---

## Environment Configuration

### Production shovel.json

```json
{
  "port": "$PORT || 7777",
  "host": "$HOST || 0.0.0.0",
  "workers": "$WORKERS || 4",
  "databases": {
    "main": {
      "module": "$PLATFORM === bun ? @b9g/zen/bun : @b9g/zen/better-sqlite3",
      "url": "$DATABASE_URL"
    }
  },
  "logging": {
    "sinks": {
      "console": {
        "module": "@logtape/logtape",
        "export": "getConsoleSink"
      }
    },
    "loggers": [
      {
        "category": "app",
        "level": "$NODE_ENV === production ? info : debug",
        "sinks": ["console"]
      }
    ]
  }
}
```

### Required Environment Variables

Document required variables for deployment:

```bash
# Required
DATABASE_URL=postgres://user:pass@host:5432/db

# Optional (with defaults)
PORT=7777
HOST=0.0.0.0
WORKERS=4
NODE_ENV=production
```

---

## Graceful Shutdown

Shovel handles SIGINT and SIGTERM for graceful shutdown:

1. Stop accepting new connections
2. Wait for in-flight requests to complete
3. Close database connections
4. Exit cleanly

Configure shutdown timeout in your process manager or orchestrator.

---

## See Also

- [CLI](../reference/cli.md) - Build commands
- [shovel.json](../reference/shovel-json.md) - Configuration reference
- [ZenDB](../reference/zen.md) - Database configuration
- [FileSystem](../reference/filesystem.md) - File storage
