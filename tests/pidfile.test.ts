import { afterEach, afterAll, describe, expect, test } from "bun:test";
import { createConnection, createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoverPids } from "../src/launcher";
import { probes } from "../src/lib";
import { createTestProbes } from "./helpers";
import type { ProbesInstance } from "../src/interfaces/types";

const PID_FILE = ".probes-pids.json";
const TMP_ROOT = mkdtempSync(join(tmpdir(), "probes-pidfile-test-"));

let instances: ProbesInstance[] = [];

afterEach(async () => {
  for (const p of instances) {
    await p.close();
  }
  instances = [];
});

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function track<T extends ProbesInstance>(p: T): T {
  instances.push(p);
  return p;
}

function freshDir(): string {
  return mkdtempSync(join(TMP_ROOT, "case-"));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
    });
    srv.once("error", reject);
  });
}

describe("pid file", () => {
  test("a leftover pid is killed at startup", async () => {
    const dir = freshDir();
    const proc = Bun.spawn(["sleep", "30"]);
    try {
      writeFileSync(
        join(dir, PID_FILE),
        JSON.stringify([{ pid: proc.pid, name: "leftover" }])
      );
      await recoverPids(dir);
      await proc.exited;
      let alive = true;
      try {
        process.kill(proc.pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
      expect(readFileSync(join(dir, PID_FILE), "utf8")).toBe("[]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 10000);

  test("a stopped program removes its entry", async () => {
    const dir = freshDir();
    const p = track(await createTestProbes({}, { configDir: dir }));
    const prog = await p.launch({ cmd: ["sleep", "30"], name: "napped" });
    const path = join(dir, PID_FILE);
    const started = JSON.parse(readFileSync(path, "utf8")) as {
      pid: number;
      name?: string;
    }[];
    expect(started).toHaveLength(1);
    expect(started[0]?.name).toBe("napped");
    expect(started[0]?.pid).toBeGreaterThan(0);
    await prog.stop();
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  }, 10000);

  test("capture_limit reaches the log", async () => {
    const port = await freePort();
    const p = track(
      await probes({
        interfaces: {
          capture_limit: 5,
          http: { server: { port } },
        },
      })
    );
    for (let i = 1; i <= 7; i++) {
      const res = await fetch(`http://127.0.0.1:${port}/req-${i}`);
      await res.text();
    }
    const read = await p.http.read();
    expect(read.truncated).toBe(true);
    expect(read.entries).toHaveLength(5);
    expect(read.entries[0]?.entry.path).toBe("/req-3");
    expect(read.entries[4]?.entry.path).toBe("/req-7");
  }, 10000);
});
