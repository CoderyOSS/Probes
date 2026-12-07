# Probes: a launcher, an ordered capture log and an MCP server that works

**Date:** 2026-12-06
**Status:** Approved by the owner, Dec 6, 2026
**Scope:** `@codery/probes` — starting and stopping the program under test, keeping what the mocks receive, the MCP server and the README
**Read at:** `main` at `5a118e7` (May 19, 2026). Everything said here about the code was read in the source; none of it was run. The May-19 client-handle work landed on `main` as `2185d39` on Dec 6, 2026, before this design is implemented.

## Why

Probes is a Bun library for end-to-end tests of a program that is treated as
a black box. It sends the program HTTP requests, reads and seeds its SQLite
file, writes and reads files for it, and stands up mocks — HTTP, TCP,
WebSocket, Unix socket — that record what the program sends.

Bowditch, a library of architecture recipes for coding agents, wants Probes
to be its end-to-end layer: each recipe ships one end-to-end test, written
against one pinned release of Probes. That use needs three things Probes does
not have today, and it is blocked on them until they ship. Other users of
Probes want the same three things for the same reasons.

## What is wrong today

**The launcher cannot start a program properly.** It takes one shell string
from `probes.yml` (`launcher.command`), runs it through `sh -c` in the
directory of that file, and throws the program's output away
(`src/lib.ts`, `autoInit`; `REQUIREMENTS.md`, section 13). There is no way to
pass an argument array, an environment or a working directory. Readiness is a
poll of a socket file or a fixed sleep. There is no exit status, because the
output and the status are never read. The program is stopped only when the
test process ends, and only with a plain kill. A test that needs two programs
cannot have them.

**The mocks lose messages.** The TCP, WebSocket-server and Unix-socket mocks
each keep one message per target: a new message overwrites it, and `watch`
returns that one and empties the slot (`src/interfaces/tcp.ts`, `ws_server.ts`,
`unix.ts`). `REQUIREMENTS.md` says this is on purpose — "latest data wins…
if nothing is watching, data is lost" (section 2, section 8). HTTP is better
and still wrong: `read()` returns every request since the last read, but
`watch()` drains the same buffer and returns only the first request, so the
rest are dropped (`src/interfaces/http.ts`). And a captured HTTP request
keeps its path without the query string.

A test of a retry, a circuit breaker or an outbox needs to count and order
what the program sent — "three attempts, the second after a pause" — and
cannot.

**The MCP server calls a library that is not there.** Of its 27 tools, seven
call methods the instance does not have: `http_put`, `sql_put` and `fs_put`
call `put`, where the library's method is `fixture`; `unix_send_json` calls
`send_json`; `record_begin`, `record_end` and `record_write` call `record`,
where the library has `proof.begin`, `proof.end` and `proof.save`
(`src/server.ts`). The server reports version `0.1.0` whatever the package
says, and no test runs it.

**The README describes calls that do not exist.** Its first example
configures `probes()` with keys at the top level, which the validator rejects
(`interfaces:` is required), and its tables name `put` where the library
has `fixture`, and `sql.reset` where it has `clear`.

## Goals

1. **A programmatic launcher.** One call starts a program with an argument
   array, an environment and a working directory; waits for it to be ready by
   port, by endpoint or by a line of its output, with a deadline; keeps its
   output; reports its exit status; stops it with escalation; and stops it
   when the instance closes.
2. **An ordered capture log.** Every message a mock receives is kept, in
   order, until that mock is reset, for every interface. A reader takes what
   is new and leaves the rest; a watcher waits for the next message without
   consuming the ones already there. A captured HTTP request keeps its query
   string.
3. **An MCP server that works**, with a test that holds it to the library.
4. **A README that is true of the code**, with a test that holds it there.
5. **A release.** A tag, cut by the owner, that Bowditch's recipes pin.

## Non-goals

Each of these is left out because no recipe needs it yet; one is added when
one does:

- negative assertions;
- a TCP client (sending to a program's TCP port from the test);
- raw SQL (the library takes a table and conditions, never a statement);
- a timeout per HTTP call;
- ephemeral ports (the mocks listen on ports the config names).

## Anti-goals

Each of these is a failure even if everything else works:

- A test asserts elapsed time. Anything timed sets its own durations and
  asserts counts and order.
- A test of Bowditch's carries a launcher of its own. The launcher lives here.
- Bowditch depends on the MCP server. Its tests use the library.
- A message a mock received is lost before its mock is reset.
- A proof record is made by anything but Probes.

## Constraints

- Bun only, in TypeScript. `bun test` is the test runner and `tsc --noEmit`
  must pass. The release records the Bun version it was tested on.
- The code style of `CLAUDE.md`: no `unwrap()`, no comments unless asked, no
  emoji, JSDoc on what is exported.
- The package is MIT, public, version 0.3.0, with no tag and no continuous
  integration, and it is not on npm.
- Everything here is a breaking change to some call, so the release is
  `0.4.0`.

## The design

### 1. The launcher

A program is started by the instance and stopped by it:

```ts
const app = await p.launch({
  cmd: ["./target/debug/order-service", "--port", "8080"],
  cwd: "build/order-service",             // default: the directory of probes.yml
  env: { DATABASE_URL: "orders.db" },     // added to the test's environment
  ready: { port: 8080 },
  timeout_ms: 10_000,                     // default: 10 000
});

app.output();                             // everything printed so far, as one string
app.exited;                               // a promise of { code, signal }
await app.stop();                         // resolves with { code, signal }
```

- **`cmd` is an array**, run without a shell. `cwd` and `env` are optional.
- **`ready` is exactly one of three:**
  - `{ port }` — a TCP connection to `127.0.0.1` on that port succeeds;
  - `{ endpoint: { port, method, path, status } }` — one request to the
    program answers; `method` defaults to `GET` and `status` to "any
    successful answer";
  - `{ log: "listening on" }` — the captured output holds that text.
- **The deadline** is `timeout_ms`. When it passes, `launch()` rejects, and
  the error carries the output and the exit status if the program has already
  ended. The program is stopped either way.
- **`stop()` escalates:** one `SIGTERM`, then a wait of `grace_ms`
  (default 5 000), then `SIGKILL`. It resolves with the exit status and the
  signal.
- **Output is captured, both streams, in the order received**, and kept up to
  a bound of 1 MiB: past it the earliest text goes. `output()` returns it.
- **`instance.close()` stops every program it started**, and waits for each.
- **Several programs** may run under one instance: a service and its worker.
- **Proof records:** one when a program is started, one when it exits, with
  the status.
- **When the test process ends without `close()`** — which `bun test` can do —
  every program still running gets one `SIGTERM`, as today. There is no
  escalation and no exit record on that path: the README's examples end with
  `close()`, and a suite that uses `p` is told to call it in its last hook.
  The MCP server closes its instance when its connection ends.
- **Leftover programs are recovered at the next startup.** Every started
  program's pid is recorded in a pid file beside `probes.yml`. When an
  instance initializes, it reads that file, stops every pid it finds — one
  `SIGTERM`, then `SIGKILL` — and empties the file. A test that dies without
  `close()` leaves its programs to the next run, not to a port scan.

In `probes.yml`, the `launcher` block becomes a list of programs started when
the instance initializes, each with the fields above. The old fields —
`command` as one shell string, `ready_socket`, `ready_after_ms` — are
removed, and the validator names the new form when it meets them.

### 2. The ordered capture log

Every mock keeps a log: one for the HTTP mock, one per named target for the
TCP, WebSocket-server and Unix-socket mocks, and one per named target for
the WebSocket client, whose messages come from the program rather than from a
mock but are read the same way.

An entry is what the mock captures today — a request, a chunk of bytes, a
message — with one field added: `seq`, its place in the log, counting from 1
at each reset. Each entry makes one proof record. Today only the HTTP mock
records what it receives; from this release every mock does, as
`REQUIREMENTS.md` (section 7) asks.

`target` names the log. It may be left out only where the interface has
exactly one target; where it has several and none is named, the call fails
and names them. Logs are never merged: a cursor belongs to one log.

Three calls work on every log:

- **`read({ target?, after? })`** returns `{ entries, next, truncated, from }`:
  every entry after `after` (default 0), and removes nothing. `next` is the
  cursor to pass to the next read. When the log has passed its bound, the
  earliest entries are gone: `truncated` is `true` and `from` is the `seq` of
  the first entry kept.
- **`watch({ target?, after?, timeout_ms? })`** returns the first entry after
  `after` (default: the end of the log when it is called, which is to say the
  next message that arrives), and removes nothing. It rejects when nothing
  arrives within `timeout_ms` (default 30 000).
- **`for await`** on `watch` yields every entry after `after`, in order, as it
  arrives. A message that comes between two iterations is kept for the next
  one.

`reset({ target? })` empties the log and starts its count again at 1.

- **The bound** is 10 000 entries per log, and the config can set it
  (`capture_limit`).
- **HTTP keeps the query string.** A captured request has `url`, its path with
  the query string, and `query`, the parameters as an object; `path` stays.
- **`http.read()` no longer clears what it returns**, and `tcp`, `ws` and
  `unix` gain `read`.
- **The WebSocket client is explicit now**, the way the May-19 work landed
  it: `connect({ url, name })` returns a handle, and `send`, `watch` and
  `disconnect` take it — launch, then connect. A connection that is refused
  fails the `connect` instead of waiting for ever. A client aimed at the
  program under test is connected after the launch. The handle's messages
  are logged under its `name`, read back like any mock's log.
- **`REQUIREMENTS.md` changes where it says the opposite:** "latest data wins"
  in section 2 and the single-entry buffer in section 8.

### 3. The MCP server

- Each tool calls the library's method and takes its arguments. Tools are
  renamed to the library's words: `http_fixture`, `sql_fixture`,
  `fs_fixture`, `proof_begin`, `proof_end`, `proof_save`.
- `unix_send_json` goes: the library's `send` reads JSON by itself.
- A tool that addresses a client connection takes its `name`; the server
  resolves the handle, and an unknown name fails the tool.
- Tools are added for what is new: `launch`, `stop`, and `read` with its
  cursor.
- The server's version is the package's.
- **One test calls every tool the server registers, through a real
  instance.** A tool that calls a method the instance does not have fails the
  test.

### 4. The README

It is rewritten to the code: the install line, a first example that runs,
every method with its arguments, the config file with every block, and the
MCP server with its tools. One test reads the README and fails on a method it
names that the instance does not have, and on a tool it names that the server
does not register.

### 5. The release

- Version `0.4.0`, tag `v0.4.0`, cut by the owner after review. It is not put
  on npm unless the owner asks.
- Bowditch's recipes pin that tag. The README records the Bun version the
  release was tested on: the one on the machine that runs Bowditch's suite,
  read at release time, recorded in Bowditch's `scripts/versions.sh`, which
  the installer pins.

## What would show it works

- Two messages that arrive with no watcher attached are both returned by the
  next read.
- A burst of three requests, then `watch`, then `read`: the watch returns the
  next one to arrive, and the read returns all three, in order.
- A request to `/items?limit=2` is captured with `limit=2` in its `query`.
- A program started with an argument array and an environment variable
  reports both.
- A program that prints `listening on 8080` before it listens is ready when
  that line appears; one that exits first fails the launch, and the error
  holds its output.
- `stop()` returns the exit status; after `instance.close()` nothing the
  test started is still listening.
- A mock that receives more than its bound keeps the newest and says so.
- Every MCP tool answers through a real instance.
- The README names no method and no tool that is not there.

## What is left to the builder

- Where the code lives: one module for the launcher and one for the log, or
  the log inside each interface.
- Whether a client that `probes.yml` declares is connected when the instance
  initializes or only by an explicit `connect`, to match the landed code.
- The names of the types and of the fields not shown above.
- The exact messages of the errors.
- How the server's test enumerates the registered tools.
- The tests' structure and their ports.

## Calls that are mine to make, for you to overturn

1. **The `launcher` block of `probes.yml` stays**, as a list over the new
   call, so that a suite which uses `p` still gets its program started.
2. **The WebSocket client's messages are logged** like a mock's.
3. **The release is `0.4.0` and a tag only**, not an npm publish.
4. **One workflow of continuous integration** is added, running `bun test`
   and `tsc --noEmit`, because a release with none is a tag of untested code.
5. **The README is rewritten**, not patched.
6. **The bound is 10 000 entries per log**, and 1 MiB of output per program.
7. **Every mock records what it receives**, not the HTTP mock alone.
8. **A cursor belongs to one log**, and `target` is required wherever there
   is more than one.
9. **A program still running at the test process's end gets a plain
   `SIGTERM`**, and the README teaches `close()`.

## Questions that are yours

1. **Access — resolved (Dec 6, 2026).** The draft said the App had no push
   access. That was read off the repository API's `permissions` field, which
   reports the same all-false object for every repository under the
   installation, `CoderyOSS/Bowditch` included, and that installation pushes
   daily. The installation covers `CoderyOSS/Probes`, and this branch was
   pushed with it the same day. The App pushes the design and the work after
   it; nothing is asked here.
2. **Work that is not committed — resolved (Dec 6, 2026).** The May-19 work
   landed on `main` as `2185d39` after its check: all 98 tests pass, and it
   repairs the three tcp-config tests that failed on `main`. Section 2's
   WebSocket client is written for the handles. The eight typecheck errors
   the landing added (`unix.ts`, `lib.ts`, and the `server.ts` call sites
   still on the old per-call API) are the implementation plan's first task,
   together with the nineteen that predate it — the constraint says
   `tsc --noEmit` must pass.
3. **Bun's version — resolved (Dec 6, 2026).** The release records the
   version on the machine that runs Bowditch's suite, read at release time.
   It goes into Bowditch's `scripts/versions.sh` and is pinned by the
   installer.

## To-do list

- **gRPC probe.** A client that sends one RPC to a target and records the
  reply, the status code and whether the deadline held, so service recipes
  (Bowditch's monolith-to-microservices pilot) can test a gRPC server from
  the harness. Asked for Dec 6, 2026, in the review of plan 4. Until it
  exists, those recipes test with a Rust gRPC client (tonic) in their own
  suites, and no recipe may claim a Probes-backed gRPC check.
- **Ephemeral ports.** Mocks and readiness probes bind ports the config
  names (a deliberate v0.4.0 non-goal), and suites collide on them as they
  grow — the pre-tag test batch already raced once. Support `port: 0` (or
  the equivalent) with the resolved port reported on the interface and
  usable in `ready: { port }`, so a suite never hard-codes a port. Asked
  for Dec 6, 2026, by the owner, after a port-collision flake in the
  pre-tag batch.
- **Diagram from the live config.** A diagram of an app's interfaces,
  generated from the live config, if we ever want one — as opposed to the
  self-contained ASCII formatter on `feature/diagram`, whose PR #1 was
  closed without merging on Dec 7, 2026 (branch kept as-is). Asked for
  Dec 7, 2026, by the owner, at that closing.
