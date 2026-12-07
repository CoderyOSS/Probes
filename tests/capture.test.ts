import { expect, test } from "bun:test";
import { CaptureLog, requireTarget } from "../src/capture";

test("seq counts from 1 and restarts at reset", () => {
  const log = new CaptureLog<string>();
  const a = log.append("a");
  const b = log.append("b");
  expect(a.seq).toBe(1);
  expect(b.seq).toBe(2);
  log.reset();
  const c = log.append("c");
  expect(c.seq).toBe(1);
});

test("read does not consume", () => {
  const log = new CaptureLog<string>();
  log.append("a");
  log.append("b");
  const first = log.read();
  const second = log.read();
  expect(second.entries).toEqual(first.entries);
  expect(log.read().entries).toHaveLength(2);
});

test("read(after) returns only later entries and the right next", () => {
  const log = new CaptureLog<number>();
  log.append(1);
  log.append(2);
  log.append(3);
  const page = log.read(1);
  expect(page.entries.map((e) => e.seq)).toEqual([2, 3]);
  expect(page.next).toBe(3);
});

test("watch replays after and then follows arrivals", async () => {
  const log = new CaptureLog<string>();
  log.append("a");
  log.append("b");
  const seen: string[] = [];
  for await (const e of log.watch(0, 250)) {
    seen.push(e.entry);
    if (seen.length === 2) {
      log.append("c");
    }
    if (seen.length === 3) {
      break;
    }
  }
  expect(seen).toEqual(["a", "b", "c"]);
});

test("watch with no after waits for the next entry, not a replay", async () => {
  const log = new CaptureLog<string>();
  log.append("a");
  log.append("b");
  log.append("c");
  const iterator = log.watch(undefined, 250)[Symbol.asyncIterator]();
  const pending = iterator.next();
  log.append("d");
  const first = await pending;
  if (first.done) throw new Error("expected an entry");
  expect(first.value.seq).toBe(4);
  expect(first.value.entry).toBe("d");
  await iterator.return?.();
  const page = log.read();
  expect(page.entries.map((e) => e.entry)).toEqual(["a", "b", "c", "d"]);
  expect(page.next).toBe(4);
});

test("explicit after 0 still replays from the start", async () => {
  const log = new CaptureLog<string>();
  log.append("a");
  log.append("b");
  const iterator = log.watch(0, 250)[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.done).toBe(false);
  expect(first.value.seq).toBe(1);
  await iterator.return?.();
});

test("watch keeps messages that arrive between iterations", async () => {
  const log = new CaptureLog<string>();
  const seen: string[] = [];
  const appending = (async () => {
    for (const m of ["m1", "m2", "m3"]) {
      log.append(m);
      await Bun.sleep(5);
    }
  })();
  for await (const e of log.watch(0, 250)) {
    seen.push(e.entry);
    if (seen.length === 3) {
      break;
    }
  }
  await appending;
  expect(seen).toEqual(["m1", "m2", "m3"]);
});

test("two watchers each see every entry", async () => {
  const log = new CaptureLog<string>();
  const collect = async () => {
    const seen: string[] = [];
    for await (const e of log.watch(0, 250)) {
      seen.push(e.entry);
      if (seen.length === 2) {
        break;
      }
    }
    return seen;
  };
  const a = collect();
  const b = collect();
  log.append("x");
  log.append("y");
  expect(await a).toEqual(["x", "y"]);
  expect(await b).toEqual(["x", "y"]);
});

test("watch rejects after its timeout", async () => {
  const log = new CaptureLog<string>();
  const iterator = log.watch(0, 50)[Symbol.asyncIterator]();
  await expect(iterator.next()).rejects.toThrow();
});

test("bound drops oldest and reports truncation", () => {
  const log = new CaptureLog<number>(3);
  for (let i = 1; i <= 5; i++) {
    log.append(i);
  }
  const page = log.read(0);
  expect(page.entries.map((e) => e.seq)).toEqual([3, 4, 5]);
  expect(page.truncated).toBe(true);
  expect(page.from).toBe(3);
  expect(page.next).toBe(5);
});

test("truncation keeps later cursors valid", () => {
  const log = new CaptureLog<number>(3);
  for (let i = 1; i <= 5; i++) {
    log.append(i);
  }
  const page = log.read(4);
  expect(page.entries.map((e) => e.seq)).toEqual([5]);
  expect(page.next).toBe(5);
});

test("requireTarget names the targets", () => {
  const logs = new Map<string, CaptureLog<string>>([
    ["alpha", new CaptureLog<string>()],
    ["beta", new CaptureLog<string>()],
  ]);
  expect(() => requireTarget(logs, undefined, "tcp")).toThrow(
    "target required; tcp has: alpha, beta"
  );
  expect(() => requireTarget(logs, "nope", "tcp")).toThrow(
    "unknown target nope; tcp has: alpha, beta"
  );
  const single = new Map([["only", new CaptureLog<string>()]]);
  expect(requireTarget(single, undefined, "tcp")).toBe(single.get("only"));
});
