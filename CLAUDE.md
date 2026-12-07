# CoderyProbes — LLM Agent Guide

## What This Is

E2E testing framework for black-box systems. Provides HTTP, SQL, filesystem, TCP, WebSocket probes that record interaction events into proof records (markdown).

## Exports

| Export | Purpose | Auto-init? | Auto-save? |
|--------|---------|-----------|------------|
| `p` | Global lazy proxy | Yes (top-level await) | Yes (exit/beforeExit hooks) |
| `probes()` | Factory for an isolated instance | No | No — must call `.proof.save()` manually |

## Which Export to Use

**Use `p` in test suites.** Auto-init walks up from CWD to find `probes.yml`. Registers `process.on("exit")` and `process.on("beforeExit")` to auto-save proof records.

**Do NOT use `probes()` factory in test suites.** It creates an isolated instance without auto-save. Proof records will NOT be generated unless you explicitly call `.proof.save()`.

## bun test + Proof Records

`bun test` does NOT fire `process.on("exit")` handlers. The `p` export also registers `process.on("beforeExit")` as a fallback. For extra safety, add a preload file:

```toml
# bunfig.toml
[test]
preload = ["./setup.ts"]
```

```ts
// setup.ts
import { afterAll } from "bun:test";
import { p } from "@codery/probes";
afterAll(() => p.proof.save());
```

## Interfaces

Tests access probes via `p.http`, `p.sql`, `p.fs`, `p.tcp`, `p.ws.client` and `p.ws.server` (present when configured), `p.unix`, `p.proof`, plus `p.launch` / `p.configure` / `p.close` for the launcher and lifecycle.

- `p.http.send(opts)` — HTTP request with automatic response recording
- `p.sql.fixture(rows)` / `p.sql.read({ table })` / `p.sql.clear()` — SQLite via `SqliteWrapper` (better-sqlite3); every query is recorded through `onQuery`
- `p.fs.fixture({ path, content })` / `p.fs.read({ path })` / `p.fs.watch({ path })` / `p.fs.reset({ path? })` — Filesystem sandbox (fixture, read, watch, reset; no direct write/exists)
- `p.ws.client.connect({ name, url })` — explicit handle; launch, then connect
- `p.launch({ cmd, ready? })` — start the program under test; `p.close()` stops everything it started
- `p.proof.begin(section)` / `p.proof.end()` — Group proof events into sections
- `p.proof.save()` — Write accumulated events to markdown file

## Config (probes.yml)

```yaml
proof:
  title: "My E2E Suite"
  output: "proof-records.md"

interfaces:
  http:
    client:
      base_url: "http://localhost:4050"
    server:
      port: 4051
  sql:
    path: "/path/to/db.sqlite"

launcher:
  - name: "app"
    cmd: ["cargo", "run", "--", "daemon"]
    ready: { port: 8080 }
    timeout_ms: 10000
    grace_ms: 5000
```

## File Structure

```
src/
├── index.ts            # CLI entry: loads config, starts the MCP server
├── lib.ts              # Exports: p, probes(), ProbesInstanceImpl
├── config.ts           # YAML loading + validation
├── server.ts           # MCP server: one tool per library method
├── capture.ts          # CaptureLog (seq-counted, bounded, non-consuming read/watch)
├── launcher.ts         # Spawns and stops programs under test (launch/stopAll)
├── interfaces/
│   ├── types.ts        # ProbesConfig, ProbesInstance, RecordEvent types
│   ├── record.ts       # Proof record generation (save → markdown)
│   ├── http.ts         # HTTP client + server mock (send, fixture, read, watch, use)
│   ├── sql.ts          # SQLite probe (fixture, read, clear)
│   ├── sql_wrapper.ts  # better-sqlite3 wrapper with onQuery recording
│   ├── fs.ts           # Filesystem sandbox (fixture, read, watch, reset)
│   ├── tcp.ts          # TCP mock servers (send, read, watch)
│   ├── ws_server.ts    # WebSocket server mock (send, read, watch, reset)
│   ├── ws_client.ts    # WebSocket client with explicit connect handles
│   └── unix.ts         # Unix socket client + server (connect, send, read, watch)
tests/
└── record.test.ts      # Proof record tests (uses probes() factory + manual save)
```

## Code Style

- No `unwrap()` outside tests (this is TypeScript — use `?` and null checks)
- No comments unless asked
- No emoji
- Follow existing patterns in neighboring files
