import { spawn } from "bun";
import { createConnection } from "node:net";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RecordBuffer } from "./interfaces/record";
import type { LaunchOptions, LaunchedProgram, ReadySpec } from "./interfaces/types";

const OUTPUT_CAP = 1_048_576;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_GRACE_MS = 5_000;
const READY_POLL_MS = 20;
const READY_BUDGET_MS = 2_000;
const KILL_SETTLE_MS = 250;

/**
 * @description What the onStart hook receives: the child pid, its registry
 * name and the argv it was started with.
 */
export interface StartInfo {
  pid: number;
  name: string;
  cmd: string[];
}

/**
 * @description What the onExit hook receives: the child pid, its registry
 * name and its exit status — a code, a signal, or both null if unknown.
 */
export interface ExitInfo {
  pid: number;
  name: string;
  code: number | null;
  signal: string | null;
}

/**
 * @description Injection points around a launched program's lifetime. The
 * pid-file recorder (startup recovery) wires onStart/onExit here; proof
 * records flow separately through the record buffer handed to createLauncher.
 */
export interface LaunchHooks {
  onStart?: (info: StartInfo) => void;
  onExit?: (info: ExitInfo) => void;
}

/**
 * @description The pid file's name, written next to the config while
 * programs run and recovered from at startup.
 */
export const PID_FILE_NAME = ".probes-pids.json";

/**
 * @description One row of the pid file: a live program's pid and its
 * registry name when known.
 */
export interface PidEntry {
  pid: number;
  name?: string;
}

function guarded(fn: () => void): void {
  try {
    fn();
  } catch {}
}

function isPidEntry(value: unknown): value is PidEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { pid?: unknown }).pid === "number"
  );
}

/**
 * @description The pid-file recorder: hooks that write each launched
 * program's pid to the config directory's pid file and remove the row when
 * it exits.
 */
export function pidRecorder(configDir: string): LaunchHooks {
  const path = join(configDir, PID_FILE_NAME);
  const read = (): PidEntry[] => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (Array.isArray(parsed)) return parsed.filter(isPidEntry);
    } catch {}
    return [];
  };
  const write = (entries: PidEntry[]): void => {
    try {
      writeFileSync(path, JSON.stringify(entries));
    } catch {}
  };
  return {
    onStart: ({ pid, name }) => {
      const entries = read();
      entries.push({ pid, name });
      write(entries);
    },
    onExit: ({ pid }) => {
      write(read().filter((entry) => entry.pid !== pid));
    },
  };
}

const RECOVER_TERM_WAIT_MS = 1000;

/**
 * @description Startup recovery: stop every program a previous session left
 * in the pid file (one SIGTERM, then SIGKILL to survivors) and empty the
 * file before anything new starts.
 */
export async function recoverPids(configDir: string): Promise<void> {
  const path = join(configDir, PID_FILE_NAME);
  if (!existsSync(path)) return;
  let entries: PidEntry[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (Array.isArray(parsed)) entries = parsed.filter(isPidEntry);
  } catch {}
  for (const { pid } of entries) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  await sleepMs(RECOVER_TERM_WAIT_MS);
  for (const { pid } of entries) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  try {
    writeFileSync(path, "[]");
  } catch {}
}

/**
 * @description One instance's program registry: launch starts a program and
 * resolves once it is ready, stopAll stops every live one (the instance's
 * close calls it), names lists the programs still running.
 */
export interface Launcher {
  launch: (options: LaunchOptions) => Promise<LaunchedProgram>;
  stopAll: () => Promise<void>;
  names: () => string[];
}

type ExitStatus = { code: number | null; signal: string | null };

interface SubprocessLike {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(signal?: unknown): void;
}

interface LiveProgram {
  name: string;
  grace_ms: number;
  proc: SubprocessLike;
  outputBuf: string;
  deathPromise: Promise<ExitStatus>;
  exitedPromise: Promise<ExitStatus>;
  status: ExitStatus | null;
  stopPromise: Promise<ExitStatus> | null;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timer(ms: number): { promise: Promise<"timer">; clear: () => void } {
  let id: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"timer">((resolve) => {
    id = setTimeout(() => resolve("timer"), ms);
  });
  return {
    promise,
    clear: () => {
      if (id !== undefined) clearTimeout(id);
    },
  };
}

function tryConnect(port: number, budget_ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(budget_ms, () => finish(false));
  });
}

async function probeEndpoint(
  spec: { port: number; method?: string; path: string; status?: number },
  budget_ms: number
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${spec.port}${spec.path}`, {
      method: spec.method ?? "GET",
      signal: AbortSignal.timeout(budget_ms),
    });
    void res.body?.cancel();
    if (spec.status !== undefined) return res.status === spec.status;
    return res.status >= 200 && res.status < 300;
  } catch {
    return false;
  }
}

function describeReady(ready: ReadySpec): string {
  if ("port" in ready) return `port ${ready.port}`;
  if ("endpoint" in ready) {
    const e = ready.endpoint;
    return `endpoint ${e.method ?? "GET"} 127.0.0.1:${e.port}${e.path}`;
  }
  return `log "${ready.log}"`;
}

async function drain(
  stream: ReadableStream<Uint8Array>,
  onChunk: (chunk: string) => void
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) onChunk(decoder.decode(value, { stream: true }));
    }
    onChunk(decoder.decode());
  } catch {
    onChunk(decoder.decode());
  }
}

/**
 * @description Build a launcher that starts programs as argv arrays (no
 * shell), captures both output streams in arrival order up to a 1 MiB ring,
 * waits for readiness by port, endpoint or output text, stops with a
 * SIGTERM-then-SIGKILL ladder, and records one proof record on start and one
 * on exit through the same record buffer as the interfaces. Programs are
 * tracked under their name (or a generated one) and removed when they exit;
 * `close` on the owning instance stops the live ones via stopAll. Stop, the
 * readiness deadline and close resolve from process death; only the public
 * `exited` promise additionally waits for the output pipes to close, so a
 * descendant that inherits them delays `exited` but nothing else.
 */
export function createLauncher(record?: RecordBuffer, hooks?: LaunchHooks): Launcher {
  const live = new Map<string, LiveProgram>();
  let generated = 0;

  function stopEntry(entry: LiveProgram): Promise<ExitStatus> {
    if (!entry.stopPromise) {
      entry.stopPromise = (async () => {
        if (entry.status) return entry.status;
        try {
          entry.proc.kill("SIGTERM");
        } catch {}
        const grace = timer(entry.grace_ms);
        const termOutcome = await Promise.race([
          entry.deathPromise.then(() => "death" as const),
          grace.promise,
        ]);
        grace.clear();
        if (termOutcome === "death") return await entry.deathPromise;
        try {
          entry.proc.kill("SIGKILL");
        } catch {}
        const settle = timer(KILL_SETTLE_MS);
        const killOutcome = await Promise.race([
          entry.deathPromise.then(() => "death" as const),
          settle.promise,
        ]);
        settle.clear();
        if (killOutcome === "death") return await entry.deathPromise;
        return { code: entry.proc.exitCode, signal: entry.proc.signalCode ?? null };
      })();
    }
    return entry.stopPromise;
  }

  async function isReady(entry: LiveProgram, ready: ReadySpec, remaining_ms: number): Promise<boolean> {
    const budget = Math.max(1, Math.min(READY_BUDGET_MS, remaining_ms));
    if ("port" in ready) return tryConnect(ready.port, budget);
    if ("endpoint" in ready) return probeEndpoint(ready.endpoint, budget);
    return entry.outputBuf.includes(ready.log);
  }

  function notReadyMessage(
    entry: LiveProgram,
    ready: ReadySpec,
    timeout_ms: number,
    why: "deadline" | "exited"
  ): string {
    const status = entry.status;
    const statusText = status
      ? `; exited with code ${status.code}${status.signal ? ` (signal ${status.signal})` : ""}`
      : "";
    const whyText =
      why === "deadline"
        ? `not ready within ${timeout_ms}ms`
        : "exited before becoming ready";
    return [
      `launch: program "${entry.name}" ${whyText} (ready: ${describeReady(ready)})${statusText}`,
      "--- output ---",
      entry.outputBuf,
      "--- end output ---",
    ].join("\n");
  }

  async function waitForReady(
    entry: LiveProgram,
    options: LaunchOptions,
    program: LaunchedProgram
  ): Promise<LaunchedProgram> {
    if (!options.ready) return program;
    const ready = options.ready;
    const timeout_ms = options.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeout_ms;
    let exitSeen = false;
    void entry.deathPromise.then(() => {
      exitSeen = true;
    });
    for (;;) {
      const remaining = deadline - Date.now();
      if (await isReady(entry, ready, remaining)) return program;
      if (exitSeen) break;
      if (remaining <= 0) {
        await stopEntry(entry);
        throw new Error(notReadyMessage(entry, ready, timeout_ms, "deadline"));
      }
      await sleepMs(READY_POLL_MS);
    }
    if (await isReady(entry, ready, 0)) return program;
    throw new Error(notReadyMessage(entry, ready, timeout_ms, "exited"));
  }

  async function launch(options: LaunchOptions): Promise<LaunchedProgram> {
    let name = options.name ?? `program-${++generated}`;
    if (options.name === undefined) {
      while (live.has(name)) {
        name = `program-${++generated}`;
      }
    }
    if (live.has(name)) {
      throw new Error(`launch: a program named "${name}" is already running`);
    }

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
    Object.assign(env, options.env ?? {});

    const proc: SubprocessLike = spawn({
      cmd: options.cmd,
      cwd: options.cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });

    const entry: LiveProgram = {
      name,
      grace_ms: options.grace_ms ?? DEFAULT_GRACE_MS,
      proc,
      outputBuf: "",
      deathPromise: Promise.resolve({ code: null, signal: null }),
      exitedPromise: Promise.resolve({ code: null, signal: null }),
      status: null,
      stopPromise: null,
    };

    const append = (chunk: string) => {
      entry.outputBuf += chunk;
      if (entry.outputBuf.length > OUTPUT_CAP) {
        entry.outputBuf = entry.outputBuf.slice(entry.outputBuf.length - OUTPUT_CAP);
      }
    };

    const drained = Promise.all([
      drain(proc.stdout, append),
      drain(proc.stderr, append),
    ]);

    const deathPromise: Promise<ExitStatus> = (async () => {
      await proc.exited;
      const status: ExitStatus = { code: proc.exitCode, signal: proc.signalCode ?? null };
      entry.status = status;
      if (live.get(name) === entry) live.delete(name);
      guarded(() =>
        hooks?.onExit?.({ pid: proc.pid, name, code: status.code, signal: status.signal })
      );
      guarded(() =>
        record?.push({
          kind: "recv",
          time: new Date().toISOString(),
          source: "launch:exit",
          data: { name, code: status.code, signal: status.signal },
        })
      );
      return status;
    })();

    const exitedPromise: Promise<ExitStatus> = (async () => {
      const status = await deathPromise;
      await drained;
      return status;
    })();
    entry.deathPromise = deathPromise;
    entry.exitedPromise = exitedPromise;

    const program: LaunchedProgram = {
      name,
      output: () => entry.outputBuf,
      exited: entry.exitedPromise,
      stop: () => stopEntry(entry),
    };
    live.set(name, entry);

    guarded(() => hooks?.onStart?.({ pid: proc.pid, name, cmd: options.cmd }));
    guarded(() =>
      record?.push({
        kind: "recv",
        time: new Date().toISOString(),
        source: "launch:start",
        data: { name, cmd: options.cmd },
      })
    );

    return await waitForReady(entry, options, program);
  }

  async function stopAll(): Promise<void> {
    const entries = [...live.values()];
    await Promise.all(entries.map((entry) => stopEntry(entry)));
  }

  function names(): string[] {
    return [...live.keys()];
  }

  return { launch, stopAll, names };
}
