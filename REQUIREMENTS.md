# Probes — E2E Testing Framework

> **Version**: 0.X.0 (pre-1.0, requirements document)
>
> This document defines the complete feature set and design intent of the Probes E2E testing framework.
> Where current implementation diverges, this document is authoritative.

---

## 1. Identity

E2E testing framework for black-box systems.
Probes mock external interfaces (HTTP, SQL, filesystem, TCP, WebSocket, Unix sockets).
Every mock interaction is recorded as a timestamped proof event and written to markdown on test completion.

---

## 2. Design Principles

| Principle | Detail |
|-----------|--------|
| **Black-box** | Probes sit outside the application under test. No code injection or instrumentation. |
| **Event-driven proof records** | Every send and receive generates one proof record with a precise ISO timestamp. Polling is forbidden — only file watchers justify polling (no kernel event API available). |
| **Proof origin** | Proof records originate only from probes code (sender-side and receiver-side). Application code never generates proof records. |
| **Declarative configuration** | All interfaces declared in `probes.yml`. Framework provisions mocks and connects them. |
| **Launcher integration** | Framework spawns the application under test and blocks until readiness (a port, HTTP endpoint, or log-line readiness probe). |
| **Real-time observation** | The log-backed interfaces (HTTP, TCP, WebSocket server, WebSocket client, Unix server) append every arrival to an ordered, bounded capture log. Entries are kept in order until reset — the oldest drop once the bound is passed. `read` and `watch` never consume: nothing is lost when nothing is watching. |
| **AI readability** | Every exported function, method, class, and interface carries a JSDoc `@description` explaining *why* and *when* to use it. Source code is documentation for AI agents. |

---

## 3. Usage Model

### Only export: `p`

```ts
import { p } from "@codery/probes";
```

`p` is a global lazy proxy. Behavior:

1. **Auto-discover** — walks up from CWD (up to 20 parent directories) looking for `probes.yml`, `probes.yaml`, or `probes.json`.
2. **Top-level init** — `await autoInit()` at module load ensures the instance is ready before any test runs.
3. **Auto-save** — registers `process.on("exit")` and `process.on("beforeExit")` handlers that save proof records and close the instance (stopping every launched program).
4. **Guard** — accessing any property on `p` before init throws a descriptive error.

`PROBES_SKIP_AUTOINIT` environment variable disables auto-discovery and auto-init.

### The isolated factory: `probes()`

Besides `p`, the package exports one factory:

```ts
import { probes } from "@codery/probes";
```

`probes(config)` validates the config, creates an isolated instance, and
returns it WITHOUT auto-save — call `.proof.save()` yourself. It is for tests
that need an instance apart from `p`. `probesSession()` and `group()` do not
exist in this codebase and must not be invented.

### bun test caveat

`bun test` does not fire `process.on("exit")` handlers.
The `beforeExit` fallback handles most cases.
For extra safety, use a preload file:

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

---

## 4. Configuration (`probes.yml`)

### Top-level schema

```yaml
launcher:         # optional list — each entry started and readied at init, in order
  - cmd: [...]    # argv array, no shell — see Launcher section below

proof:            # required
  output: ""      # default "proof-records.md"
  title: ""       # default "E2E Proof Records"

interfaces:       # at least one interface expected
  capture_limit:  # optional — per-log bound (default 10000)
  http:           # optional
  sql:            # optional
  fs:             # optional
  tcp:            # optional
  ws:             # optional
  unix:           # optional
```

### Validation rules

- `.strict()` — unknown top-level keys rejected
- `sql.path` and `fs.root` — `..` path traversal rejected
- Ports — range 1–65535
- All array configs (`tcp`, `ws.client`, `ws.server`, `unix.server`) — at least one entry, unique names
- All required fields validated by Zod

### `launcher`

A list of programs; each entry:

```yaml
launcher:
  - name: app                          # optional — generated when omitted
    cmd: ["cargo", "run", "--", "daemon"]  # required — argv, runs without a shell
    cwd: "."                           # optional working directory
    env: {}                            # optional extra environment, merged over the process's
    ready: { port: 8080 }              # optional readiness probe:
                                       #   { port } — TCP connect to 127.0.0.1
                                       #   { endpoint: { port, path, method?, status? } } — one HTTP request
                                       #   { log: "listening" } — the captured output contains the text
    timeout_ms: 10000                  # optional readiness deadline (default 10000)
    grace_ms: 5000                     # optional SIGTERM grace on stop (default 5000)
```

The old object form's fields are removed and the validator names them when met:
`launcher.command was removed — use launcher: [{ cmd: [...] }]`, `launcher.ready_socket
was removed — set ready on a launcher program`, `launcher.ready_after_ms was removed —
set ready on a launcher program`, `launcher.poll_interval_ms was removed — readiness
polling is automatic`, `launcher.poll_timeout_ms was removed — use timeout_ms on a
launcher program`.

### `proof`

```yaml
proof:
  output: "proof-records.md"          # default "proof-records.md"
  title: "My Suite"                   # default "E2E Proof Records"
```

### `interfaces.http`

```yaml
interfaces:
  http:
    client:                           # optional — enables send()
      base_url: "http://localhost:3000"
      headers:                        # optional — default headers on all requests
        Authorization: "Bearer x"
      timeout_ms: 5000                # optional
    server:                           # optional — enables fixture()/read()/watch()
      port: 9876
      idle_timeout_ms: 30000          # optional
```

### `interfaces.sql`

```yaml
interfaces:
  sql:
    path: "./data/test.db"            # required
    reset_on_start: true              # optional
    server_port: 4040                 # optional — exposes HTTP query endpoint
    schema_file: "./schema.sql"       # optional — loaded via exec() at init
```

### `interfaces.fs`

```yaml
interfaces:
  fs:
    root: "./test-fixture"            # required
    reset_on_start: true              # optional
```

### `interfaces.tcp`

```yaml
interfaces:
  tcp:                                # array, min 1, unique names
    - name: mongo_mock
      port: 27017
      handshake: mongodb              # "raw" | "mongodb" | "redis" | "postgresql"
      idle_timeout_ms: 30000          # optional
    - name: redis_mock
      port: 6379
      handshake: redis
```

### `interfaces.ws`

```yaml
interfaces:
  ws:
    client:                           # optional — enables ws.client.connect()
      - name: app_ws
        url: "ws://localhost:8080/ws"
    server:                           # optional — enables ws.server methods
      - name: mock_ws
        port: 9001
        idle_timeout_ms: 60000        # optional
```

### `interfaces.unix`

```yaml
interfaces:
  unix:
    client:                           # optional — enables unix.connect()
      path: "/tmp/service.sock"
      timeout_ms: 5000                # optional
    server:                           # optional — enables unix.watch()
      - name: unix_svc
        path: "/tmp/probes.sock"
        idle_timeout_ms: 30000        # optional
```

---

## 5. API Reference

### `p.http`

| Method | Signature | Description |
|--------|-----------|-------------|
| `send` | `({ method, path, headers?, body? }) → HttpResponse` | Send HTTP request from probes to the app under test. Auto-detects JSON body (sets content-type). Records send + response proof events. |
| `fixture` | `({ status, headers?, body? }) → void` | Stage a mock response for the HTTP server. Next incoming request receives this response. Single-shot — consumed once, then 503. |
| `read` | `({ after? }) → CaptureRead<CapturedHttpEntry>` | Every captured request with `seq > after`, without consuming. Returns `entries`, `next` (cursor for the following read), `from` and `truncated`. |
| `watch` | `({ after?, timeout_ms? }) → AsyncIterable<CaptureEntry<CapturedHttpEntry>>` | Iterate the server's ordered capture log. Default waits for the next arrival; pass `after` to replay. Default timeout 30s. Any number of watchers; iterator `return()` stops only that watcher. |
| `reset` | `() → void` | Clear captured requests and staged response. |

Auto-inject `content-type: application/json` on `send()` when body is an object and no content-type header is set.

### `p.sql`

| Method | Signature | Description |
|--------|-----------|-------------|
| `fixture` | `({ table, rows, force_schema? })` or `({ file }) → void` | Seed a table with data. With `force_schema`: drops existing table, creates with inferred column types. Without: throws if table doesn't exist. `file` variant reads YAML (keys = tables, values = row arrays). |
| `read` | `({ table, where?, order_by?, limit? }) → Record<string, unknown>[]` | SELECT * with optional WHERE (AND chained), ORDER BY, LIMIT. Returns `[]` if table doesn't exist. |
| `clear` | `({ table } \| { all } \| no params) → void` | DELETE FROM a specific table, all non-sqlite tables, or only previously seeded tables. |

Column type inference for `fixture` with `force_schema`:

| JS Type | SQL Type |
|---------|----------|
| `null` / `undefined` | TEXT |
| `boolean` | INTEGER |
| `number` (integer) | INTEGER |
| `number` (float) | REAL |
| everything else | TEXT |

NOT NULL constraint added when value is non-null. Booleans stored as 0/1. Objects serialized via `JSON.stringify`.

### `p.fs`

| Method | Signature | Description |
|--------|-----------|-------------|
| `fixture` | `({ path, content }) → void` | Write UTF-8 file under the sandboxed root. Creates parent directories. |
| `read` | `({ path }) → string` | Read UTF-8 file. Throws if not found. |
| `watch` | `({ path, timeout_ms? }) → string` | Watch a file for content changes using `node:fs.watch`. Default timeout 5s. Returns new content. |
| `reset` | `({ path? }) → void` | Delete a specific file/directory, or wipe and recreate the entire root. |

Path traversal blocked at runtime via `safePath()` — resolves then checks prefix matches root.

### `p.tcp`

| Method | Signature | Description |
|--------|-----------|-------------|
| `send` | `({ target, data }) → void` | Broadcast base64-decoded payload to all connected sockets on the named target. Silent no-op if no clients connected. |
| `read` | `({ target?, after? }) → CaptureRead<CapturedTcpData>` | Every captured chunk with `seq > after` on the named target (required when it holds several), without consuming. |
| `watch` | `({ target?, timeout_ms?, after? }) → AsyncIterable<CaptureEntry<CapturedTcpData>>` | Iterate the target's ordered capture log. Default waits for the next chunk; pass `after` to replay. Cancels on iterator `return()`. Default timeout 30s. |

### `p.ws`

#### `p.ws.client`

| Method | Signature | Description |
|--------|-----------|-------------|
| `connect` | `({ name, url }) → WsConnectionHandle` | Open a WebSocket client connection. Returns a handle passed to subsequent methods. |
| `disconnect` | `(handle) → void` | Close the connection. |
| `send` | `(handle, data, binary?) → void` | Send text or, with `binary`, base64-decoded bytes. Throws if the handle is not connected. |
| `read` | `({ name?, after? }) → CaptureRead<CapturedWsMessage>` | Every captured message on the named connection with `seq > after`, without consuming. |
| `watch` | `(handle, timeout_ms?, after?) → AsyncIterable<CapturedWsMessage>` | Iterate the connection's captured messages. Default waits for the next arrival; pass `after` to replay. Default timeout 30s. |
| `reset` | `({ name }) → void` | Clear the named connection's captured messages. |

#### `p.ws.server`

| Method | Signature | Description |
|--------|-----------|-------------|
| `send` | `({ target, data, binary? }) → void` | Send text or, with `binary`, base64-decoded bytes to every client connected to the named target. |
| `read` | `({ target?, after? }) → CaptureRead<CapturedWsMessage>` | Every captured message on the named target with `seq > after`, without consuming. |
| `watch` | `({ target, timeout_ms?, after? }) → AsyncIterable<CaptureEntry<CapturedWsMessage>>` | Iterate the target's ordered capture log. Default waits for the next arrival; pass `after` to replay. Default timeout 30s. |
| `reset` | `({ target }) → void` | Clear the target's captured messages. |

### `p.unix`

| Method | Signature | Description |
|--------|-----------|-------------|
| `connect` | `({ path, timeout_ms? }) → UnixConnectionHandle` | Open a persistent Unix socket connection. Returns a handle. |
| `disconnect` | `(handle) → void` | Close the connection. |
| `send` | `(handle, data) → string \| unknown` | Send data, wait for the response, return it. Auto-detects JSON: an object data is JSON-stringified with `\n`, and the response is parsed as JSON (degrading to the raw string when parsing fails). |
| `read` | `({ target?, after? }) → CaptureRead<CapturedUnixData>` | Every captured datagram on the named server target with `seq > after`, without consuming. |
| `watch` | `({ target?, timeout_ms?, after? }) → AsyncIterable<CaptureEntry<CapturedUnixData>>` | Iterate a server target's ordered capture log. Default waits for the next datagram; pass `after` to replay. Default timeout 30s. |
| `reset` | `({ target }) → void` | Clear the target's captured datagrams. |

### `p.proof`

| Method | Signature | Description |
|--------|-----------|-------------|
| `begin` | `(sectionName: string) → void` | Start a named proof section. All subsequent proof events are tagged under this name. Group proof records by feature under test. |
| `end` | `() → void` | End the current section. Subsequent events are untagged. |
| `save` | `() → void` | Write accumulated events to the configured output file as markdown. Creates parent directories. Called automatically on process exit. |

### `p.configure`

```ts
p.configure(partial: Partial<ProbesConfig>): Promise<ProbesConfig>
```

Merges partial config into the running instance. Only changed interfaces are torn down and rebuilt (hot-swap). Returns the full validated config. Deep-merges `proof`, top-level spreads `interfaces`.

### `p.close`

```ts
p.close(): Promise<void>
```

Idempotent — calling twice is safe. Closes all interfaces and releases resources.

---

## 6. Proof Records

### Event types

```ts
type RecordEvent =
  | { kind: "send";   time: string; interface: string; action: string; path?: string; data?: string }
  | { kind: "response"; time: string; interface: string; raw?: string; parsed?: unknown }
  | { kind: "recv";   time: string; source: string; data: unknown };
```

- **send** — probes-initiated action (http request, sql fixture, tcp send, staged response, etc.)
- **response** — response received by probes from an external system
- **recv** — data received by a probes mock from the application under test

### Lifecycle

1. **Probes code** pushes events into a shared `RecordBuffer` during interface operations.
2. **`begin(name)` / `end()`** in test code group events by feature section.
3. **`save()`** (called automatically on process exit) writes all events to markdown.

### Markdown output format

```markdown
# Suite Title

**Date:** 2026-05-19T12:34:56.789Z
**Events:** 42
**Duration:** 1234ms

---

## Section Name                       <-- one per begin/end block

| # | Time | Direction | Step | Detail |
|---|------|-----------|------|--------|
| 1 | 12:34:56.789 | Send | http.send | `GET /profile` |
| 2 | 12:34:56.801 | Recv | sql:users | Table query |
| 3 | 12:34:56.812 | Response | http response | `200 {"name":"..."}` |

<details><summary>2. Recv sql:users</summary>

```json
[{"id": 1, "name": "Alice"}]
```

</details>

---
```

Rules:
- Events sorted chronologically by ISO time string.
- Sections: each `begin()`/`end()` pair gets a `##` heading, summary table, expandable details.
- No sections: flat `### Sequence` format.
- Untagged events (no active section) grouped under `(setup)` when any sections exist.
- Expandable `<details>`: only for response `parsed` data and non-string recv data. Send events never expandable.
- Detail truncation: send events 200 chars, others 300 chars. Newlines collapsed to spaces.
- Time column extracts time portion from ISO string (everything after `T`).
- Control characters stripped (0x00–0x08, 0x0b–0x0c, 0x0e–0x1f). Tab (0x09), newline (0x0a), CR (0x0d) preserved.
- Output parent directories created via `mkdirSync({ recursive: true })`.

---

## 7. Proof Record Generation Guide

For each interface operation listed below, the probes code MUST generate the specified proof events.

### HTTP proof events

| Operation | Event 1 | Event 2 |
|-----------|---------|---------|
| `send()` | **send** `{ interface: "http", action: "send", data: "METHOD /path [body]" }` | **response** `{ interface: "http", raw: "STATUS body_truncated" }` |
| `fixture()` | **send** `{ interface: "http", action: "fixture", data: "body_or_null" }` | — |
| Server receives request | **recv** `{ source: "http:request", data: [{ method, path, headers, body }] }` | — |

### SQL proof events

| Operation | Event |
|-----------|-------|
| `fixture()` | **send** `{ interface: "sql", action: "fixture", path: table, data: "N rows" }` |
| `clear()` | **send** `{ interface: "sql", action: "clear", data: "table: X" \| "all tables" \| "seeded tables" }` |
| Any query via wrapper listener | **recv** `{ source: "sql:<table>", data: rows \| { changes, lastInsertRowid } }` |

### FS proof events

FS operations use `_record` parameter on the factory but do not currently push proof events.
This is acceptable — filesystem operations are test setup/fixturing, not interactions with the app under test.

### TCP proof events

| Operation | Event |
|-----------|-------|
| `send()` | — |
| Data received | **recv** `{ source: "tcp:data", data: { target, remote, data } }` — `data` is the chunk decoded as UTF-8 |

### WebSocket proof events

| Operation | Event |
|-----------|-------|
| `send()` | — |
| Data received | **recv** `{ source: "ws.client:message" \| "ws:message", data: { connection \| target, remote, type, data } }` — client rows carry `connection`, server rows carry `target`; `data` holds the text message, or the base64 bytes for a binary frame |

### Unix proof events

| Operation | Event |
|-----------|-------|
| `send()` (client) | **send** `{ interface: "unix", action: "send", data: payload_truncated }` followed by **response** `{ interface: "unix", raw: response_truncated }` |
| Data received (server) | **recv** `{ source: "unix:data", data: { target, data } }` — `data` is the datagram decoded as UTF-8 |

---

## 8. AsyncIterable Watch Pattern

Used by the capture-log interfaces: HTTP, TCP, the WebSocket server, the WebSocket client, and the Unix server. Every interface is log-backed: nothing uses the legacy single-entry watch.

```ts
// Usage
for await (const msg of p.tcp.watch({ target: "redis_mock", timeout_ms: 5000 })) {
  // msg is a CaptureEntry<CapturedTcpData> — { seq, at, entry }
}
```

Implementation contract:

1. **Ordered log** — every arrival is appended with the next `seq` and kept in order until `reset()`. The log is bounded: past the bound the oldest entries drop. Nothing is lost when nothing is watching.
2. **Watch never consumes** — by default a watcher waits for the next arrival: its cursor starts at the log's end when `watch` is called. Pass `after` to replay every entry with `seq > after` first. Any number of watchers may watch the same target; none drains the log for the others.
3. **Read never consumes** — `read({ target?, after? })` returns every entry with `seq > after`, plus `next` (the cursor for the following read), `from` (the seq the window starts at), and `truncated`.
4. **Timeout** — a `next()` that waits for a new entry and sees none within `timeout_ms` (default 30 000) rejects. Replayed entries resolve immediately; the timeout applies only to waiting.
5. **Iterator `return()`** — stops that watcher only. The log keeps every entry.
6. **Reset** — empties the log and restarts the count at 1; watchers keep following arrivals in the new epoch.

---

## 9. Connection Handle Pattern

Persistent connections (Unix client, WebSocket client, WebSocket server client) use explicit connect → handle → pass-to-methods:

```ts
// Unix
const conn = await p.unix.connect({ path: "/tmp/service.sock" });
const resp = await p.unix.send(conn, { data: { cmd: "status" } });
await p.unix.disconnect(conn);

// WebSocket client
const ws = await p.ws.client.connect({ name: "app_ws", url: "ws://localhost:8080/ws" });
await p.ws.client.send(ws, { data: "hello" });
for await (const msg of p.ws.client.watch(ws, { timeout_ms: 5000 })) {
  // ...
}
await p.ws.client.disconnect(ws);
```

Rules:
- `connect()` is explicit and visible in test code. No hidden init or constructor-side connection.
- The handle is opaque — consumer treats it as a token.
- `send()` and `watch()` throw if the handle is not connected.
- `disconnect()` is idempotent — calling on an already-closed handle is safe.

---

## 10. JSON Auto-Detection

On `send()` methods that carry arbitrary data:

- If `data` is an object → JSON-stringify it, append `\n`, set content-type to `application/json`.
- Parse the response as JSON. If parsing fails, return the raw string instead (graceful degradation).
- If `data` is a string → send as-is, no content-type injection, return response as string.

This applies to:
- `p.http.send({ body })` — auto-injects content-type for object bodies
- `p.unix.send({ data })` — stringify + parse cycle
- `p.ws.client.send({ data })` / `p.ws.server.send({ data })` — auto-stringify objects

---

## 11. SQLite Query Wrapper

The probes SQL interface uses a TypeScript wrapper around `bun:sqlite` that adds query interception hooks:

```ts
interface SqliteWrapper extends bun:sqlite.Database {
  /**
   * @description Register a listener that fires on every query execution.
   * Receives the SQL string and the result (rows for SELECT, { changes, lastInsertRowid } for mutations).
   */
  onQuery(listener: (sql: string, result: unknown) => void): void;
}
```

The wrapper proxies every execution method (`prepare().all()/.run()/.get()`, `exec()`) and fires listeners after execution.
The probes SQL interface registers a proof record listener that pushes `recv` events for every query.

---

## 12. Escape Hatches

There is no `.raw` property: the public surface (section 5) is the interface methods, and library-native objects are not exposed.

The one escape hatch is `http.use(adapter)` — replace HTTP methods with a partial adapter and get the patched surface back, for stubbing or wrapping sends in tests. Every other interface is used only through its documented methods.

---

## 13. Launcher

- Each `launcher` list entry is spawned from its `cmd` argv array — no shell.
- `env` entries are merged over the spawning process's environment; `cwd` sets the child's working directory.
- Both output streams are captured, in arrival order, into a 1 MiB ring per program (`program.output()`).
- Readiness (when `ready` is set):
  - `{ port }` → a successful TCP connect to 127.0.0.1.
  - `{ endpoint: { port, path, method?, status? } }` → one HTTP request; success is any 2xx unless `status` names another code.
  - `{ log }` → the captured output contains the text.
- Past `timeout_ms` (default 10000), or if the program exits before it is ready, the launch rejects with an error carrying the captured output (and the exit status, if it ended) and the program is stopped.
- `stop()` sends one SIGTERM, waits `grace_ms` (default 5000), then sends SIGKILL; it resolves with the exit status. Stop, the readiness deadline, and instance close resolve from process death; only `exited` also waits for the output pipes to close.
- Each child's `{ pid, name }` is written to `.probes-pids.json` next to the config while it runs; entries are removed when the program exits. At startup the file is recovered: one SIGTERM per pid, a one-second wait, SIGKILL to survivors, file emptied — before anything new starts.
- One proof record is written on start (`launch:start`) and one on exit (`launch:exit`).
- Instance `close()` stops every live program; programs are removed from the registry when they exit.

---

## 14. TCP Handshakes

Plugin registry with auto-registered built-in modules:

| Module | Protocol | Behavior |
|--------|----------|----------|
| `raw` | None | No-op. Connection passes through immediately. Default when no handshake specified. |
| `mongodb` | MongoDB wire protocol | Detects OP_MSG (2013), OP_QUERY (2004), OP_COMMAND (2010), OP_COMMANDREPLY (2011). Responds with BSON `ismaster` (`ok: 1, ismaster: true, maxWireVersion: 17, minWireVersion: 0, maxBsonObjectSize: 16777216`). After handshake, connection passes through. |
| `redis` | RESP | Parses RESP protocol. PING→PONG. AUTH/CLIENT/CONFIG/INFO/COMMAND→OK. Single-response flag prevents duplicate replies. 5s timeout. |
| `postgresql` | PostgreSQL 3.0 | Handles startup message (protocol 196608). SSL request (80877103)→N (rejects SSL). Sends AuthenticationOk, ParameterStatus (server_version 15.0, client_encoding UTF8, DateStyle ISO,MDY), BackendKeyData, ReadyForQuery (idle). |

On handshake failure: socket destroyed, connection terminated.

---

## 15. Code Style

**AI documentation**: Every exported function, method, class, and interface MUST have a JSDoc `@description` summarizing its purpose and intended use. The docstring is consumed by AI agents reading the source — describe *why* and *when*, not *how*.

**No body comments**: Inline comments within function bodies are not permitted. The source code itself, with well-named identifiers and JSDoc, is the documentation.

**TypeScript conventions**:
- Use `?` and null checks — no `unwrap()` outside test files.
- Follow existing patterns in neighboring files.
- No emoji in source or documentation.

---

## 16. Implementation Status

This document defines target state; the table records what the code implements:

| Requirement | Status |
|-------------|--------|
| Single export `p` | **Met** — `p` for test suites; `probes()` is the documented isolated factory (no auto-save). `probesSession()` and `group()` do not exist. |
| `fixture()` method name | **Met** — `fixture()` on HTTP, SQL, and FS; no `put()` anywhere. |
| JSON auto-detection in `send()` | **Met** — Unix `send()` JSON-encodes objects and parses JSON replies; no `send_json()`. |
| Connection handle pattern | **Met** — Unix and WS client use explicit `connect()`/`disconnect()` handles; the WS client does not auto-connect in init. |
| `connect()` / `disconnect()` on persistent interfaces | **Met** — implemented on Unix and WS client. |
| SQLite query wrapper with `onQuery()` | **Met** — `SqliteWrapper` (better-sqlite3) backs the SQL interface and exposes `onQuery`. |
| Proof records on all SQL queries | **Met** — the wrapper's `onQuery` records every query, reads included. |
| Backward-compatible flat keys | **Met** — no flat-key migration; removed launcher fields are refused by name. |
| Legacy `interfaces.record` config key | **Met** — the key is refused by name (`interfaces.record was removed — proof records are configured with the top-level proof block`); `proof` is the config block. |
| JSDoc on all exports | **Met** — every exported type, interface, class, function and const across `src/` carries a `@description`. |
