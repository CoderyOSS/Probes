# @codery/probes

MCP server and library for E2E continuous testing — launch the program under test, mock its edges (HTTP, SQL, filesystem, TCP, WebSocket, Unix sockets), and read what arrived. Every interaction is recorded as a timestamped proof record and written to markdown when the run ends.

Tested on Bun 1.4.4.

## Install

```bash
bun add @codery/probes
```

## Quick start

One `probes.yml` next to the test files:

```yaml
proof:
  output: "proof-records.md"

interfaces:
  http:
    client:
      base_url: "http://127.0.0.1:47911"
    server:
      port: 47911
```

One test file:

```ts
import { p } from "@codery/probes";

await p.http.fixture({ status: 200, body: { ok: true } });
const res = await p.http.send({ method: "GET", path: "/" });
console.log(res.status, JSON.stringify(res.body));

const log = await p.http.read();
console.log(`${log.entries.length} request captured`);

await p.close();
```

## The `p` proxy

`p` is the export test suites use. Importing it starts nothing by itself: Bun does not evaluate an imported module whose bindings the file never touches, so auto-init — config discovery, pid-file recovery, the launcher list — runs when the suite first accesses `p`.

What happens then:

1. **Auto-discover** — walks up from the current directory (up to 20 parents) looking for `probes.yml`, `probes.yaml`, or `probes.json`.
2. **Auto-init** — builds the instance from the config, recovers leftover pid files, starts and readies every `launcher` entry in order.
3. **Auto-save** — on process `exit`/`beforeExit`, saves proof records and closes the instance (stopping every launched program). `bun test` does not fire `exit` handlers; the `beforeExit` fallback covers it, and a preload file calling `p.proof.save()` in `afterAll` is the belt-and-braces option.
4. **Guard** — accessing anything on `p` before init throws with a descriptive error.

The `PROBES_SKIP_AUTOINIT` environment variable disables auto-discovery and auto-init.

## The capture log

Every interface that receives data — the HTTP server mock, TCP, the WebSocket server, the WebSocket client, the Unix server — appends each arrival to an ordered, bounded log. Nothing is lost when nothing is watching:

- Each entry is `{ seq, at, entry }`; `seq` counts from 1 and restarts at `reset`.
- `read({ target?, after? })` returns every entry with `seq > after` as `{ entries, next, truncated, from }` — `next` is the cursor for the following read; `truncated` says the log passed its bound and `from` where the returned window starts. Reading consumes nothing.
- `watch(...)` returns an async iterable that by default waits for the next entry — the cursor starts at the log's end when `watch` is called, so entries captured earlier are not replayed. Pass `after` to replay every entry with `seq > after` before following new arrivals. It consumes nothing and rejects if a wait sees no arrival within `timeout_ms` (default 30000). Any number of watchers may share one log.
- `reset` empties the log and restarts the count at 1; watchers keep following arrivals.
- The bound is `interfaces.capture_limit` entries (default 10000); past it the oldest drop.

`target` is required wherever an interface holds more than one log (TCP, the WebSocket server, the Unix server, and the WebSocket client, whose logs are keyed by connection name); with exactly one log it may be omitted.

## API

Methods below live on `p` (or on an instance from `probes()`, the isolated factory — its instances never auto-save, so call `p.proof.save()` yourself).

### `p.http`

| Method | Description |
|--------|-------------|
| `p.http.send({ method, path, headers?, body? })` → `{ status, headers, body }` | Send a request to the configured `client.base_url`; object bodies get `content-type: application/json`. |
| `p.http.fixture({ status, headers?, body? })` | Stage the response the mock server returns to the next incoming request; single-shot, then 503. |
| `p.http.read({ after? })` | Read captured requests without consuming; entries carry `method`, `path`, `url` (path + query), `query`, `headers`, `body`. |
| `p.http.watch({ after?, timeout_ms? })` | AsyncIterable over captured requests (by default follows new arrivals; pass `after` to replay from a cursor). |
| `p.http.reset()` | Empty the log and clear the staged response. |
| `p.http.use(adapter)` | Wrap or replace individual methods; returns the adapted interface. |

### `p.sql`

| Method | Description |
|--------|-------------|
| `p.sql.fixture({ table, rows, force_schema? })` | Create the table (schema inferred from the first row) and insert the rows; with `force_schema` an existing table is dropped and recreated, without it a missing table is an error. |
| `p.sql.fixture({ file, force_schema? })` | Materialize a YAML fixture file (keys are tables, values are row arrays). |
| `p.sql.read({ table, where?, order_by?, limit? })` → rows | Query a table; `where` is an object mapped to AND-chained conditions. Returns `[]` for a missing table. |
| `p.sql.clear()` | Clear the seeded tables. |
| `p.sql.clear({ table })` / `p.sql.clear({ all: true })` | Clear one table, or every table. |

### `p.fs`

| Method | Description |
|--------|-------------|
| `p.fs.fixture({ path, content })` | Write a UTF-8 file under the sandboxed root, creating parent directories. |
| `p.fs.read({ path })` → string | Read a file under the root. |
| `p.fs.watch({ path, timeout_ms? })` → string | Resolve with the new content when the file changes (default timeout 5000). |
| `p.fs.reset({ path? })` | Delete a file or directory, or wipe the whole root when omitted. |

### `p.tcp`

| Method | Description |
|--------|-------------|
| `p.tcp.send({ target, data })` | Send base64-encoded bytes to every client connected to the named target. |
| `p.tcp.read({ target?, after? })` | Read captured chunks without consuming; each entry's `data` is base64 and `remote` is the sender. |
| `p.tcp.watch({ target, timeout_ms?, after? })` | AsyncIterable over captured chunks. |

Handshakes (`handshake` in the config, default `raw`): `mongodb`, `redis`, `postgresql` — they answer the protocol negotiation, after which `watch` and `send` work on raw bytes.

### `p.ws.client`

Connects to external WebSocket servers. Connections are explicit: `connect` returns a handle used by the other methods; each connection's received messages are logged under its name.

| Method | Description |
|--------|-------------|
| `p.ws.client.connect({ name, url })` → handle | Open a connection. |
| `p.ws.client.disconnect(handle)` | Close it. |
| `p.ws.client.send(handle, data, binary?)` | Send a text frame, an object (JSON-stringified), or with `binary: true` a base64-decoded binary frame. |
| `p.ws.client.read({ name?, after? })` | Read a connection's log without consuming; the name may be omitted only when exactly one connection is open. A log stays readable after disconnect, until the instance closes. |
| `p.ws.client.watch(handle, timeout_ms?, after?)` | AsyncIterable over received messages (by default the next message; pass `after` to replay). |
| `p.ws.client.reset({ name })` | Empty a connection's log. |

Text messages carry `data`; binary ones carry `data_base64`; both carry `type` (`"text"` / `"binary"`), `timestamp`, and `remote`.

### `p.ws.server`

Mocks WebSocket servers that clients connect to.

| Method | Description |
|--------|-------------|
| `p.ws.server.send({ target, data, binary? })` | Send to every connected client of the named target. |
| `p.ws.server.read({ target?, after? })` | Read captured messages without consuming. |
| `p.ws.server.watch({ target, timeout_ms?, after? })` | AsyncIterable over captured messages. |
| `p.ws.server.reset({ target })` | Empty a target's log. |

### `p.unix`

Client and server modes. The server appends every incoming datagram to its log; the client uses explicit handles.

| Method | Description |
|--------|-------------|
| `p.unix.connect({ path, timeout_ms? })` → handle | Open a persistent connection. |
| `p.unix.disconnect(handle)` | Close it. |
| `p.unix.send(handle, data)` | Send and await the response; objects are JSON-encoded, and a parseable reply is returned parsed. |
| `p.unix.read({ target?, after? })` | Read a server target's log without consuming. |
| `p.unix.watch({ target, timeout_ms?, after? })` | AsyncIterable over captured datagrams. |
| `p.unix.reset({ target })` | Empty a server target's log. |

### `p.proof`

| Method | Description |
|--------|-------------|
| `p.proof.begin(name)` | Start a named section; subsequent events are grouped under it. |
| `p.proof.end()` | End the section. |
| `p.proof.save()` | Write the records to the configured `proof.output` as markdown (called automatically on exit). |

## Launching the program under test

`p.launch(options)` starts a program and resolves once it is ready:

| Option | Meaning |
|--------|---------|
| `cmd` | The argv array — runs without a shell. |
| `name` | Registry name; generated when omitted. Duplicate names of live programs are refused. |
| `cwd` | Working directory. |
| `env` | Extra environment merged over the process's. |
| `ready` | One readiness probe: `{ port }` (TCP connect to 127.0.0.1), `{ endpoint: { port, method?, path, status? } }` (one HTTP request; success is any 2xx unless `status` says otherwise), or `{ log: "text" }` (the captured output contains it). |
| `timeout_ms` | Readiness deadline, default 10000. |
| `grace_ms` | SIGTERM grace on stop, default 5000. |

Without `ready`, `launch` resolves as soon as the process is spawned. Past the deadline, or if the program exits before it is ready, `launch` rejects with an error carrying the captured output (and the exit status, if it ended) and stops the program.

The returned program has:

- `name` — its registry name;
- `output()` — everything it printed so far, both streams in arrival order, up to a 1 MiB ring;
- `exited` — a promise of `{ code, signal }` resolved when the process dies;
- `stop()` — one SIGTERM, then SIGKILL after `grace_ms`; resolves with the exit status.

One proof record is written on start and one on exit. `p.close()` stops every live program and closes the interfaces — end suites with it.

### The pid file

While programs run, the launcher records each child's `{ pid, name }` in `.probes-pids.json` next to `probes.yml`, removing entries as programs exit. If a run died hard and left entries behind, the next startup reads the file, sends each pid SIGTERM, waits a second, SIGKILLs the survivors, and empties the file — before anything new starts.

### The launcher list in `probes.yml`

Entries in the `launcher` list are started and readied, in order, by auto-init — so a suite using `p` gets its program without calling `p.launch` itself. Each entry takes the same fields as the options above.

## `p.configure(partial)`

Merges a partial config into the running instance and returns the full validated config. Only interfaces listed in `partial.interfaces` are torn down and rebuilt.

## Config (`probes.yml`)

Every block:

```yaml
launcher:                              # optional list; started and readied at init, in order
  - name: app                          # optional (generated when omitted)
    cmd: ["bun", "run", "./server.ts"] # required — argv, no shell
    cwd: "."                           # optional working directory
    env:                               # optional extra environment
      PORT: "8080"
    ready: { port: 8080 }              # optional readiness: { port } | { endpoint } | { log }
    timeout_ms: 10000                  # optional readiness deadline (default 10000)
    grace_ms: 5000                     # optional SIGTERM grace on stop (default 5000)
  - name: worker
    cmd: ["bun", "run", "./worker.ts"]
    ready: { endpoint: { port: 8081, path: "/health" } }
  - name: migrator
    cmd: ["bun", "run", "./migrate.ts"]
    ready: { log: "migrations done" }

proof:                                 # required
  output: "proof-records.md"           # default "proof-records.md"
  title: "My Suite"                    # default "E2E Proof Records"

interfaces:
  capture_limit: 10000                 # optional per-log bound (default 10000)

  http:
    client:                            # optional — enables p.http.send
      base_url: "http://localhost:3000"
      headers:                         # optional — default headers on all requests
        Authorization: "Bearer x"
      timeout_ms: 5000
    server:                            # optional — enables the mock server
      port: 9876
      idle_timeout_ms: 30000

  sql:
    path: "./data/test.db"             # required
    reset_on_start: true
    server_port: 4040
    schema_file: "./schema.sql"

  fs:
    root: "./test-fixture"             # required
    reset_on_start: true

  tcp:                                 # array, unique names
    - name: mongo_mock
      port: 27017
      handshake: mongodb               # raw (default) | mongodb | redis | postgresql
      idle_timeout_ms: 30000

  ws:
    client:                            # optional — declarations; connections are opened with connect()
      - name: app_ws
        url: "ws://localhost:8080/ws"
    server:
      - name: mock_ws
        port: 9001
        idle_timeout_ms: 60000

  unix:
    client:                            # optional — default path for unix_send-style flows
      path: "/tmp/service.sock"
      timeout_ms: 5000
    server:
      - name: unix_svc
        path: "/tmp/probes.sock"
        idle_timeout_ms: 30000
```

Unknown top-level keys are rejected; `sql.path` and `fs.root` refuse `..`; ports range 1–65535; array configs require at least one entry with unique names.

## MCP Server

Run as an MCP server over stdio:

```bash
bunx probes --config probes.yml
```

Every tool calls a method on one shared instance. The `read` tool reads capture logs without consuming: pick the `interface` (`http`, `tcp`, `ws_server`, `ws_client`, `unix`), name a `target` when the interface holds several (a `ws_client` target is an open connection's name), and pass `after` to read only later entries. `launch` starts the program under test from an argv array and waits for readiness; `stop` stops it; a `ws.client` config entry sharing the launched program's name becomes connectable under that name.

| Tool | Arguments | What it does |
|------|-----------|--------------|
| `configure` | config | Merge a partial config (JSON string) into the running instance; returns the merged config. |
| `read` | interface, target?, after? | Read a capture log without consuming. |
| `http_send` | method, path, headers?, body? | Send an HTTP request to the configured server. |
| `http_fixture` | status, headers?, body? | Stage a response for the mock HTTP server. |
| `http_read` | — | Read captured requests. |
| `http_watch` | timeout_ms?, after? | Wait for an incoming request. |
| `http_reset` | — | Clear captured requests and the staged response. |
| `sql_fixture` | table, rows | Create and fill a table. |
| `sql_read` | table, where?, order_by?, limit? | Read rows. |
| `sql_clear` | table?, all? | Clear tables. |
| `fs_fixture` | path, content | Write a file. |
| `fs_read` | path | Read a file. |
| `fs_watch` | path, timeout_ms? | Wait for a file to change. |
| `fs_reset` | path? | Delete a file or wipe the root. |
| `tcp_send` | target, data | Send base64-encoded bytes to connected clients. |
| `tcp_watch` | target, timeout_ms? | Wait for incoming bytes. |
| `ws_server_send` | target, data, binary? | Send to connected WebSocket clients. |
| `ws_server_watch` | target, timeout_ms? | Wait for an incoming message. |
| `ws_server_reset` | target | Clear a server target's log. |
| `ws_client_send` | name, data, binary? | Send over an open connection. |
| `ws_client_watch` | name, timeout_ms? | Wait for a message on an open connection. |
| `unix_send` | data, path?, timeout_ms? | Connect, send, receive the response, disconnect. |
| `unix_watch` | target, timeout_ms? | Wait for incoming datagrams. |
| `launch` | cmd, name?, cwd?, env?, ready?, timeout_ms?, grace_ms? | Start the program under test (ready is the JSON readiness spec). |
| `stop` | name | Stop a launched program. |
| `proof_begin` | test_name | Start a proof section. |
| `proof_end` | — | End the current proof section. |
| `proof_save` | — | Write the proof records to markdown. |
| `render_diagram` | app, inbound, outbound, internal? | Render an ASCII architecture diagram of the app and its probe interfaces. |

## License

MIT
