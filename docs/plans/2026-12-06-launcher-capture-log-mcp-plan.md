# Probes: launcher, capture log, MCP — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the approved spec — a programmatic launcher, an ordered capture log on every interface, an MCP server that only calls methods that exist, a README that is true of the code, and the `v0.4.0` release.

**Architecture:** One shared `CaptureLog` (seq-counted, bounded, non-consuming `read`, non-consuming `watch`) that every interface wraps in per-target maps. A `launcher` module owns program processes (`launch`/`stop`/`close`, three readiness probes, a 1 MiB output ring, a pid file recovered at next startup). The MCP server is regenerated from the library's real API, with one test that calls every registered tool through a real instance.

**Tech Stack:** Bun + TypeScript, `bun test`, `tsc --noEmit`, zod (config), `@modelcontextprotocol/sdk` (server).

**Spec:** `docs/specs/2026-12-06-launcher-capture-log-mcp-design.md` (approved Dec 6, 2026). This plan argues from the spec; executors read both. Baseline: `main` at `2185d39` (the May-19 client-handle work is landed; `bun test` is 98/98 green; typecheck is red with the inventory in the Appendix).

## Global Constraints

- Bun only, TypeScript. `bun test` is the runner. `tsc --noEmit` must exit 0 at the end of every task from Task 3 on (before that, never worse than the inventory).
- CLAUDE.md style: no comments unless asked, no emoji, JSDoc on what is exported.
- Anti-goal, verbatim: "A test asserts elapsed time. Anything timed sets its own durations and asserts counts and order." Every timeout in tests is passed explicitly and kept small (≤ 250 ms).
- Bounds: 10 000 entries per log (`capture_limit` overrides); 1 MiB captured output per program. Default `watch` timeout 30 000, default `launch` deadline 10 000, stop grace 5 000.
- `target` is required wherever an interface has more than one log; logs are never merged; a cursor belongs to one log.
- Every captured entry makes exactly one proof record (HTTP already does; the rest gain it in their tasks).
- Release is `0.4.0`, tag `v0.4.0`, cut by the owner after review. Not published to npm. The server's version string comes from `package.json`.
- Breaking changes are expected and fine; the old `launcher.command` / `ready_socket` / `ready_after_ms` config fields are removed and the validator names them when met.

## Review Focus

The failure modes this design exists to kill; each is pinned by a named test in its owning task:

1. A message that arrives between two `watch` iterations is kept, not dropped (today `watch` drains the buffer and the rest are lost). Pinned: Task 1 `watch keeps messages that arrive between iterations`.
2. `read()` consumes nothing; two consecutive identical reads return the same entries. Pinned: Task 4 `read does not consume` (HTTP), Task 1 for the core.
3. Multiple watchers on one log each see every entry; one watcher's consumption (it consumes nothing, but its cursor advances) never hides entries from another. Pinned: Task 1 `two watchers each see every entry`.
4. Truncation at the bound moves cursors coherently: after overflow, `read(0)` reports `truncated` and `from`, and no cursor between `from` and the end silently skips. Pinned: Task 1 `truncation reports from and keeps later cursors valid`.
5. A program that exits before it is ready must fail the launch with its output in the error, leave no live process, and leave no entry in the pid file. Pinned: Task 8 `exits before ready`.

---

### Task 1: The capture log core

**Files:**
- Create: `src/capture.ts`
- Test: `tests/capture.test.ts`

**Interfaces:**
- Consumes: nothing (standalone).
- Produces (every later interface task wraps these):
```ts
export interface CaptureEntry<T = unknown> { seq: number; at: number; entry: T }
export interface CaptureRead<T> { entries: CaptureEntry<T>[]; next: number; truncated: boolean; from: number }
export class CaptureLog<T> {
  constructor(bound = 10_000)
  append(entry: T): CaptureEntry<T>        // assigns seq = last + 1 (from 1 at each reset), drops oldest past bound
  read(after?: number): CaptureRead<T>     // entries with seq > after; consumes nothing; next = last seq (or `from`-1 if empty and truncated)
  watch(after?: number, timeout_ms?: number): AsyncIterable<CaptureEntry<T>>  // replays entries > after, then yields new ones as they arrive; consumes nothing; rejects after timeout_ms with no arrival
  reset(): void                            // empties, seq restarts at 1
}
export function requireTarget<T>(logs: Map<string, CaptureLog<T>>, target: string | undefined, iface: string): CaptureLog<T>
// throws Error(`target required; ${iface} has: ${[...logs.keys()].join(", ")}`) when target is undefined and logs.size > 1,
// and Error(`unknown target ${target}; ${iface} has: ...`) when target is not a key. Single-log maps may omit target.
```

- [ ] **Step 1: Write the failing tests** in `tests/capture.test.ts`, each a `test()` with explicit small bounds/timeouts:
  - `seq counts from 1 and restarts at reset` — append a, b; reset; append c has seq 1.
  - `read does not consume` — two identical `read()` calls return equal `entries`.
  - `read(after) returns only later entries and the right next` — entries seq 1..3, `read(1)` → `[2,3]`, `next: 3`.
  - `watch replays after and then follows arrivals` — append two; start `watch(0, 250)`; collect first two from replay; append a third inside the loop; it arrives.
  - `watch keeps messages that arrive between iterations` — start `for await` over `watch(0, 250)`; append 3 messages quickly; assert the loop sees all 3 (the current single-slot bug).
  - `two watchers each see every entry` — two concurrent `watch` iterators over the same log; append 2; both see both.
  - `watch rejects after its timeout` — empty log, `watch(0, 50)` → rejects within the test (assert rejection, not elapsed time).
  - `bound drops oldest and reports truncation` — `new CaptureLog(3)`; append 5; `read(0)` → 3 entries, `truncated: true`, `from: 3`, `next: 5`.
  - `truncation keeps later cursors valid` — after the overflow above, `read(4)` → only seq 5.
  - `requireTarget names the targets` — two-log map, `requireTarget(map, undefined, "tcp")` rejects with the message above; unknown name likewise; single-log map with `undefined` returns the log.
- [ ] **Step 2: Run** `bun test tests/capture.test.ts` — Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/capture.ts`** to the signatures above. `watch` keeps a replay cursor and a push queue per iterator; `read` never mutates.
- [ ] **Step 4: Run** `bun test tests/capture.test.ts` — Expected: PASS, and `timeout 300 bun test` whole-suite still 98/98 (no regression).
- [ ] **Step 5: Commit** `git add src/capture.ts tests/capture.test.ts && git commit -m "feat: the capture log core — seq, bound, non-consuming read and watch"`

### Task 2: The MCP server calls only methods that exist

**Files:**
- Modify: `src/server.ts` (tools `http_put`→`http_fixture`, `sql_put`→`sql_fixture`, `fs_put`→`fs_fixture`, `record_begin/end/write`→`proof_begin/proof_end/proof_save`; delete `unix_send_json`; fix the ws-client and unix call sites to the handle API; `version` from `package.json`; add `launch`, `stop`, `read` tools; add the client-name resolution)
- Modify: `package.json` (nothing yet — version bump happens in Task 11)
- Test: `tests/server.test.ts` (new)

**Interfaces:**
- Consumes: `ProbesInstance` as landed in `src/interfaces/types.ts` (handles: `ws.client.connect({name,url})→WsConnectionHandle`, `unix.connect({path,timeout_ms?})→UnixConnectionHandle`, `send(handle, …)`).
- Produces: `export const TOOL_ARGS: Record<string, unknown>` in `src/server.ts` — one minimal valid argument object per registered tool, used by the every-tool test. Tools added:
```ts
"launch": { cmd: string[]; cwd?: string; env?: Record<string,string>; ready?: ReadySpec; timeout_ms?: number } // → calls p.launch
"stop":   { name?: string }                                   // → stops that program (or all when omitted)
"read":   { interface: "http"|"tcp"|"ws_server"|"ws_client"|"unix"; target?: string; after?: number } // → the log read
```
A tool that addresses a client connection (`ws_client_send`, `ws_client_watch`) takes `name: string`; the server resolves the handle from the instance's open connections, and an unknown name fails the tool with `unknown connection <name>`.

- [ ] **Step 1: Write the failing test** `tests/server.test.ts`: build a real instance with `probes()` (minimal config: `http.server`, `tcp` with one target, `ws` with one client target URL that refuses — the tool must still be callable and fail with a clean error, not a missing method), open the server over the SDK's in-memory transport, `listTools`, and (a) assert the tool list has no `http_put`, `sql_put`, `fs_put`, `unix_send_json`, `record_begin`, `record_end`, `record_write`; (b) for every name in `listTools`, call the tool with `TOOL_ARGS[name]` and assert the result is a tool result (not `Method not found` / `is not a function`). The launch/stop/read tools are called with a `cmd: ["sleep", "0.1"]` program and `stop` ends it.
- [ ] **Step 2: Run** `bun test tests/server.test.ts` — Expected: FAIL (old tool names present; `TOOL_ARGS` missing).
- [ ] **Step 3: Implement** the renames, the deletion, the handle-API call sites, `version: pkg.version` (import `package.json` with `resolveJsonModule`), the three new tools, `TOOL_ARGS`. The server keeps one shared instance; `launch`/`stop` go through the same instance.
- [ ] **Step 4: Run** `bun test tests/server.test.ts` — Expected: PASS. `timeout 300 bun run typecheck` — the server.ts errors (lines 69/138/213/422/451/477/500/501/521/564/581/595 of the inventory) are gone; `timeout 300 bun test` whole suite green.
- [ ] **Step 5: Commit** `git commit -m "fix(mcp): tools renamed to the library's words, launch/stop/read added, version from package.json, every tool tested"`

### Task 3: Typecheck green

**Files:**
- Modify: `src/interfaces/http.ts` (add `use` to `HttpActions`, matching its implementation), `src/interfaces/sql_wrapper.ts` (precise types at the better-sqlite3 boundary), `src/lib.ts` (`ws` getter: `client`/`server` optional and throwing getters like the others; `autoInit` launcher block guarded), `src/interfaces/unix.ts` (the `UnixSocketListener` type holds without `port`/`hostname`; narrow `conn.socket`; type the two implicit-any params), `src/interfaces/types.ts` (`ProbesInstance["ws"]` = `{ client?: …; server?: … }`)
- Test: none new — the deliverable is the exit code.

**Interfaces:**
- Produces: `tsc --noEmit` exit 0. `ProbesInstance["ws"]` fields optional — Task 8's server resolution already guards.

- [ ] **Step 1: Run** `timeout 300 bun run typecheck` — Expected: FAIL; record the error list (Appendix inventory minus Task 2's).
- [ ] **Step 2: Fix each site** per the file list above; no `any` introduced (the existing `as any` casts in `lib.ts` are removed where the types now match).
- [ ] **Step 3: Run** `timeout 300 bun run typecheck` — Expected: exit 0. `timeout 300 bun test` — Expected: 98/98 plus Task 1–2 tests, 0 fail.
- [ ] **Step 4: Commit** `git commit -m "fix: typecheck green — adapter type, sqlite typings, optional ws halves, unix listener types"`

### Task 4: HTTP on the log

**Files:**
- Modify: `src/interfaces/http.ts` (server-side capture onto a `CaptureLog<CapturedRequest & { url: string; query: Record<string,string> }>`; `read({after?})` → `CaptureRead`; `watch({after?, timeout_ms?})` non-consuming; `reset()` clears the log; the client side unchanged)
- Modify: `src/interfaces/types.ts` (`http.read/watch/reset` signatures)
- Test: `tests/http.test.ts`

**Interfaces:**
- Consumes: `CaptureLog`, `requireTarget` (single log — `target` omitted).
- Produces: captured request entries carry `url` (path + query string) and `query` (parsed params); `path` stays.

- [ ] **Step 1: Write the failing tests**: `two requests before any read are both returned in order` (send two, `read()` → both, `seq` 1,2); `read does not consume` (two reads equal); `watch returns the next arrival without draining earlier ones` (send one, start `watch(0, 250)`, send second, first comes from replay, second arrives); `the query string is captured` (request to `/items?limit=2` → entry has `url: "/items?limit=2"`, `query: { limit: "2" }`, `path: "/items"`); `reset restarts seq` (reset; next entry seq 1); `each entry makes a proof record` (record buffer holds one `recv` per request).
- [ ] **Step 2: Run** `bun test tests/http.test.ts` — Expected: FAIL (today `watch` drains; no `query` field).
- [ ] **Step 3: Implement** on `CaptureLog`; drop the last-read watermark.
- [ ] **Step 4: Run** `bun test tests/http.test.ts`, then `timeout 300 bun test` — Expected: PASS, 0 fail.
- [ ] **Step 5: Commit** `git commit -m "feat(http): the capture log — non-consuming read and watch, the query string kept"`

### Task 5: TCP and WS server on the log; REQUIREMENTS tells the truth

**Files:**
- Modify: `src/interfaces/tcp.ts`, `src/interfaces/ws_server.ts` (per-target `CaptureLog`; add `read({target?, after?})`; `watch`/`reset` log-backed)
- Modify: `src/interfaces/types.ts` (`tcp.read`, `ws.server.read` signatures)
- Modify: `REQUIREMENTS.md` section 2 ("latest data wins") and section 8 (single-entry buffer) — rewritten to the ordered log
- Test: `tests/tcp.test.ts`, `tests/ws_server.test.ts`

**Interfaces:**
- Consumes: `CaptureLog`, `requireTarget` (multi-target: `target` required).
- Produces: `tcp.read({target?, after?})`, `ws.server.read({target?, after?})` → `CaptureRead<CapturedTcpData | CapturedWsMessage>`; proof record per entry.

- [ ] **Step 1: Write the failing tests** (both files): `two messages with no watcher are both returned by the next read`; `watch does not consume` (watch sees the pending message AND the next read still returns it); `target is required when several` (two targets, `read()` without target rejects naming both); `read with after returns only later entries`; `each entry makes a proof record`.
- [ ] **Step 2: Run** `bun test tests/tcp.test.ts tests/ws_server.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** per interface on `CaptureLog` + `requireTarget`.
- [ ] **Step 4: Run** the two files, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Edit** `REQUIREMENTS.md` sections 2 and 8 to the ordered log's contract (kept in order, kept until reset, `watch` consumes nothing).
- [ ] **Step 6: Commit** `git commit -m "feat(tcp,ws): the capture log on every server mock; REQUIREMENTS section 2 and 8 match"`

### Task 6: Unix on the log

**Files:**
- Modify: `src/interfaces/unix.ts` (per-server-target `CaptureLog`; add `read`; `watch`/`reset` log-backed; the client side stays handle-based, its replies unchanged)
- Modify: `src/interfaces/types.ts` (`unix.read`, `unix.reset`)
- Test: `tests/unix.test.ts`

**Interfaces:**
- Consumes: `CaptureLog`, `requireTarget`; handles per `UnixConnectionHandle`.
- Produces: `unix.read({target?, after?})`, `unix.reset({target})`; proof record per entry.

- [ ] **Step 1: Write the failing tests**: `two datagrams with no watcher are both returned`; `watch does not consume`; `target is required when several`; `each entry makes a proof record`.
- [ ] **Step 2: Run** `bun test tests/unix.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(unix): the capture log on the unix mock"`

### Task 7: The WS client on the log

**Files:**
- Modify: `src/interfaces/ws_client.ts` (per-connection `CaptureLog` keyed by the handle's `name`; `read({name, after?})` — the handle's received messages are readable without consuming; `watch(handle, …)` becomes log-backed non-consuming; `reset({name})`)
- Modify: `src/interfaces/types.ts` (`ws.client.read/reset`)
- Test: `tests/ws_client.test.ts`

**Interfaces:**
- Consumes: `CaptureLog`; `WsConnectionHandle` as landed.
- Produces: `ws.client.read({name?, after?})` (name omitted only when exactly one connection is open), `ws.client.reset({name})`; proof record per message.

- [ ] **Step 1: Write the failing tests**: `messages received before any watch are all readable` (server mock sends two; `read({name})` → both, in order); `watch does not consume the log` (watch one, then `read` still holds it); `read is keyed by name` (two connections; read each by name; omitting name with two open rejects naming both); `each message makes a proof record`.
- [ ] **Step 2: Run** `bun test tests/ws_client.test.ts` — Expected: FAIL (single buffered slot today).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(ws client): the capture log under each connection's name"`

### Task 8: The launcher library

**Files:**
- Create: `src/launcher.ts`
- Modify: `src/interfaces/types.ts` (`ProbesInstance.launch`, `LaunchedProgram`, `LaunchOptions`, `ReadySpec`)
- Test: `tests/launcher.test.ts`

**Interfaces:**
- Consumes: the record buffer (proof records).
- Produces:
```ts
export type ReadySpec =
  | { port: number }
  | { endpoint: { port: number; method?: string; path: string; status?: number } }
  | { log: string };
export interface LaunchOptions {
  cmd: string[]; cwd?: string; env?: Record<string, string>;
  ready?: ReadySpec; timeout_ms?: number; grace_ms?: number; name?: string;
}
export interface LaunchedProgram {
  readonly name?: string;
  output(): string;                                            // up to 1 MiB, both streams, arrival order
  exited: Promise<{ code: number | null; signal: string | null }>;
  stop(): Promise<{ code: number | null; signal: string | null }>;  // SIGTERM, grace_ms (default 5000), then SIGKILL
}
// ProbesInstance gains: launch(options: LaunchOptions): Promise<LaunchedProgram>
// instance.close() also stops every live program and awaits each;
// proof records: one on start (with the program's name/cmd), one on exit (with code/signal).
```
`launch` runs `cmd` without a shell; rejects past `timeout_ms` (default 10 000) with an error carrying the output and, if already exited, the status — and stops the program either way. Readiness: `{port}` = TCP connect to 127.0.0.1; `{endpoint}` = one request, `method` default `GET`, success = any 2xx unless `status` given; `{log}` = the captured output contains the text.

- [ ] **Step 1: Write the failing tests** against a tiny fixture program `tests/fixtures/echo_prog.ts` (a Bun script that prints `listening on <port>`, listens on it, echoes one line back, exits 0 on `SIGTERM` after printing `bye`), all timeouts ≤ 250 ms:
  - `starts with an argument array and an env var` — the program reports both (it echoes them into its output; assert via `output()`).
  - `ready by port`, `ready by endpoint`, `ready by log line`.
  - `exits before ready` — `cmd` runs a program that exits 3 immediately; `launch` rejects, the error holds the output and the status; the pid file entry from Step 3's wiring is absent; no live process (`exited` resolved).
  - `stop escalates` — a program that ignores SIGTERM until SIGKILL: `stop()` resolves with `signal: "SIGKILL"` (fixture: traps SIGTERM).
  - `output is capped at the bound` — a program that prints 2 MiB; `output()` length ≤ 1 MiB + small slack, ends with the newest text.
  - `close stops every program` — two programs; `instance.close()`; both `exited` resolved; ports free (a fresh bind succeeds).
  - `proof records on start and exit`.
- [ ] **Step 2: Run** `bun test tests/launcher.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `src/launcher.ts` (Bun `spawn` with `stdout`/`stderr: "pipe"`; the ring buffer; the three probes; the escalation ladder) and wire `launch` into `ProbesInstanceImpl` (programs tracked in a map; `close()` stops them).
- [ ] **Step 4: Run** `bun test tests/launcher.test.ts`, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(launcher): launch/stop/close with three readiness probes, a 1 MiB output ring, proof records"`

### Task 9: Config list, autoInit wiring, the pid file

**Files:**
- Modify: `src/config.ts` (`launcher` becomes `z.array(LauncherProgramSchema)` with `{ name?, cmd: string[], cwd?, env?, ready?, timeout_ms?, grace_ms? }`; `capture_limit?: number` added at the top level of `interfaces`; the old `command`/`ready_socket`/`ready_after_ms`/`poll_*` fields removed and `catch`/`superRefine` reports them by name: `launcher.command was removed — use launcher: [{ cmd: [...] }]`)
- Modify: `src/lib.ts` (`autoInit`: pid-file recovery BEFORE anything starts; start each listed program with `launch`; `saveAndCleanup` stops programs; the instance tracks the config dir)
- Modify: `src/launcher.ts` (pid file: `JSON` array of `{ pid: number; name?: string }` at `<configDir>/.probes-pids.json`, written on start, entry removed on exit/stop; static `recoverPids(configDir)`: one SIGTERM per pid, 1 s wait, SIGKILL survivors, file emptied)
- Test: `tests/config.test.ts`, `tests/pidfile.test.ts`

**Interfaces:**
- Consumes: Task 8's `launch`.
- Produces: startup recovery; `capture_limit` flows into every `CaptureLog` bound (interfaces read it from config in Tasks 4–7? No — it is wired here: `create*Interface(cfg, recordBuf, captureLimit)`; Tasks 4–7 keep the default 10 000, this task threads the value).

- [ ] **Step 1: Write the failing tests**: config — `launcher as a list validates`, `old fields are named by the validator` (each of `command`, `ready_socket`, `ready_after_ms` produces the removal message), `capture_limit must be positive`; pid file — `a leftover pid is killed at startup` (spawn a `sleep 30` via `bun -e`, write its pid into the fixture pid file, run `recoverPids`, assert the process is gone — `kill -0` fails — and the file is `[]`), `a stopped program removes its entry` (launch, stop, file has no entry), `capture_limit reaches the log` (`capture_limit: 5`, append 7, `read(0)` truncated).
- [ ] **Step 2: Run** `bun test tests/config.test.ts tests/pidfile.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the schema, the recovery, the autoInit wiring (`probes.yml` with a `launcher` list starts and readies programs exactly once).
- [ ] **Step 4: Run** both files, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "feat(config): the launcher list, capture_limit, and pid-file recovery at startup"`

### Task 10: The README is rewritten to the code

**Files:**
- Modify: `README.md` (full rewrite: install line, a first example that runs against `tests/fixtures/echo_prog.ts`, every method with its arguments, the config file with every block including the launcher list and `capture_limit`, the pid file, the MCP server with its tool table, the Bun version line)
- Test: `tests/readme.test.ts` (new)

**Interfaces:**
- Consumes: `ProbesInstance` (types.ts) and `TOOL_ARGS` (server.ts) as the truth the README is held to.

- [ ] **Step 1: Write the failing test**: read `README.md`; extract code identifiers in `p.method(...)` shapes and tool names in the tool table; assert every method is a key path of `ProbesInstance` and every tool is in `listTools` of a real instance; assert the first example's config passes `validateConfig`; assert the README contains the line `Bun <version>` where `<version>` is `Bun.version` (the test runs on whatever machine runs it).
- [ ] **Step 2: Run** `bun test tests/readme.test.ts` — Expected: FAIL (today's README names `put`, `sql.reset`, top-level config).
- [ ] **Step 3: Rewrite** `README.md`; the examples are copy-run: the first example is executed verbatim as a doctest-style check inside the test (write it to a temp dir with a `probes.yml`, run `bun run` it, expect exit 0).
- [ ] **Step 4: Run** `bun test tests/readme.test.ts`, then `timeout 300 bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "docs: README rewritten to the code, held there by a test"`

### Task 11: Continuous integration and the release

**Files:**
- Create: `.github/workflows/test.yml` (on push + PR: `bun install`, `bun run typecheck`, `bun test`)
- Modify: `package.json` (`"version": "0.4.0"`)

**Interfaces:**
- Consumes: everything above; the release records Bun's version.

- [ ] **Step 1: Write** the workflow (one job, `oven-sh/bun` action, the three commands).
- [ ] **Step 2: Bump** `package.json` to `0.4.0`; run `bun test tests/server.test.ts` — Expected: PASS with the server reporting `0.4.0` (its version test asserts the package's version, not a literal).
- [ ] **Step 3: Full green run:** `timeout 600 bun install && timeout 300 bun run typecheck && timeout 600 bun test` — Expected: exit 0, 0 fail. Record `bun --version` from the machine that runs Bowditch's suite (the suite machine) for the release notes; note in the commit message that `scripts/versions.sh` gains its `bun:` line in Bowditch's installer plan.
- [ ] **Step 4: Commit** `git commit -m "chore: continuous integration, and 0.4.0"`
- [ ] **Step 5: Stop.** The tag `v0.4.0` is cut by the owner after review — never by the executor.

---

## Appendix: the typecheck debt this plan pays (recorded Dec 6, 2026, on `main` at `2185d39`)

Pre-existing on `main` before the landing (19): `src/interfaces/http.ts(219,5)` (`use` missing from `HttpActions`); `src/interfaces/sql_wrapper.ts` ×7 (better-sqlite3 typings: bindings/columns/params/readonly/`Changes`); `src/server.ts(69,27) (138,26) (213,25)` (`put` ×3 — dies in Task 2), `(500,5)` (`content.text` unknown), `(564,16) (581,16) (595,22)` (`record` ×3 — dies in Task 2).

Added by the landing (8): `src/interfaces/unix.ts(91,5)` (`UnixSocketListener` typed against `TCPSocketListener`'s `port`/`hostname`), `(102,27)` implicit `any` `path`, `(231,4)` `conn.socket` possibly null, `(236,3)` implicit `any` `target`; `src/lib.ts(107,7) (113,7)` (ws getter halves possibly `undefined` against a required type), `(251,44)` (`config.launcher` possibly undefined); `src/server.ts(422,32) (451,47) (477,32) (501,42) (521,42)` (call sites on the old per-call API — die in Task 2).

Known, not debt: the suite takes ~78 s on the landed branch because `watch` tests wait out real timeouts; Tasks 1 and 4–7 replace those waits with log-backed watches, and every new test passes its timeout explicitly (≤ 250 ms).
