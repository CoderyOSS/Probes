import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { probes } from "../src/lib";
import { createWsServerInterface } from "../src/interfaces/ws_server";
import type { ProbesInstance } from "../src/interfaces/types";
import type { RecordEvent } from "../src/interfaces/types";

const WS_PORT = 19577;
let p: ProbesInstance;

describe("WS server interface", () => {
  beforeAll(async () => {
    p = await probes({
      interfaces: { ws: { server: [{ name: "test_ws", port: WS_PORT }] } },
    });
  });

  afterAll(async () => {
    await p.close();
  });

  test("send and watch text message", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);

    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });

    const watchPromise = (async () => {
      const iter = p.ws.server!.watch({ target: "test_ws", timeout_ms: 5000 });
      const result = await iter[Symbol.asyncIterator]().next();
      return result.value;
    })();

    ws.send("hello from client");
    const msg = await watchPromise;

    expect(msg.entry.type).toBe("text");
    expect(msg.entry.data).toBe("hello from client");
    expect(msg.entry.timestamp).toBeGreaterThan(0);

    ws.close();
  });

  test("send from server to client", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);

    const messagePromise = new Promise<string>((resolve) => {
      ws.addEventListener("message", (e) => resolve(e.data as string), { once: true });
    });

    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });

    await p.ws.server!.send({ target: "test_ws", data: "from server" });

    const received = await messagePromise;
    expect(received).toBe("from server");

    ws.close();
  });

  test("send binary from server to client", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);

    const messagePromise = new Promise<ArrayBuffer>((resolve) => {
      ws.addEventListener("message", (e) => resolve(e.data as ArrayBuffer), { once: true });
    });

    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });

    const binaryData = Buffer.from([0x01, 0x02, 0x03]).toString("base64");
    await p.ws.server!.send({ target: "test_ws", data: binaryData, binary: true });

    const received = await messagePromise;
    expect(new Uint8Array(received)).toEqual(new Uint8Array([0x01, 0x02, 0x03]));

    ws.close();
  });

  test("watch captures binary message", async () => {
    await p.ws.server!.reset({ target: "test_ws" });
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);

    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });

    const watchPromise = (async () => {
      const iter = p.ws.server!.watch({ target: "test_ws", timeout_ms: 5000 });
      const result = await iter[Symbol.asyncIterator]().next();
      return result.value;
    })();

    ws.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    const msg = await watchPromise;

    expect(msg.entry.type).toBe("binary");
    expect(msg.entry.data_base64).toBeDefined();
    expect(Buffer.from(msg.entry.data_base64!, "base64")).toEqual(
      Buffer.from([0xde, 0xad, 0xbe, 0xef])
    );

    ws.close();
  });

  test("reset clears buffered message", async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${WS_PORT}`);

    await new Promise<void>((resolve) => {
      ws.addEventListener("open", () => resolve(), { once: true });
    });

    ws.send("buffer me");
    await new Promise((r) => setTimeout(r, 100));

    await p.ws.server!.reset({ target: "test_ws" });

    const iter = p.ws.server!.watch({ target: "test_ws", timeout_ms: 500 });
    await expect(
      iter[Symbol.asyncIterator]().next()
    ).rejects.toThrow(/timeout/i);

    ws.close();
  });

  test("target not found throws", async () => {
    await expect(
      p.ws.server!.send({ target: "nonexistent", data: "test" })
    ).rejects.toThrow("WS target not found: nonexistent");
  });
});

describe("ws server capture log", () => {
  const PORT_A = 19579;
  const PORT_B = 19580;
  const PORT_REC = 19581;
  let q: ProbesInstance;

  beforeAll(async () => {
    q = await probes({
      interfaces: {
        ws: {
          server: [
            { name: "alpha_ws", port: PORT_A },
            { name: "beta_ws", port: PORT_B },
          ],
        },
      },
    });
  });

  afterAll(async () => {
    await q.close();
  });

  test("two messages with no watcher are both returned by the next read", async () => {
    await q.ws.server!.reset({ target: "alpha_ws" });
    const ws = new WebSocket(`ws://127.0.0.1:${PORT_A}`);
    await new Promise<void>((resolve) =>
      ws.addEventListener("open", () => resolve(), { once: true })
    );
    ws.send("first");
    ws.send("second");
    await new Promise((r) => setTimeout(r, 100));
    ws.close();

    const read = await q.ws.server!.read({ target: "alpha_ws" });
    expect(read.entries).toHaveLength(2);
    expect(read.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(read.next).toBe(2);
    expect(read.entries.map((e) => e.entry.data)).toEqual(["first", "second"]);
  });

  test("watch does not consume", async () => {
    await q.ws.server!.reset({ target: "alpha_ws" });
    const ws = new WebSocket(`ws://127.0.0.1:${PORT_A}`);
    await new Promise<void>((resolve) =>
      ws.addEventListener("open", () => resolve(), { once: true })
    );
    ws.send("pending");
    await new Promise((r) => setTimeout(r, 100));
    ws.close();

    const iterator = q.ws.server!.watch({ target: "alpha_ws", after: 0, timeout_ms: 250 })[
      Symbol.asyncIterator
    ]();
    const seen = await iterator.next();
    if (seen.done) throw new Error("expected the pending message");
    expect(seen.value.entry.data).toBe("pending");
    await iterator.return?.();

    const read = await q.ws.server!.read({ target: "alpha_ws" });
    expect(read.entries).toHaveLength(1);
    expect(read.entries[0].entry.data).toBe("pending");
  });

  test("target is required when several", async () => {
    await expect(q.ws.server!.read()).rejects.toThrow(
      "target required; ws.server has: alpha_ws, beta_ws"
    );
  });

  test("read with after returns only later entries", async () => {
    await q.ws.server!.reset({ target: "alpha_ws" });
    const ws = new WebSocket(`ws://127.0.0.1:${PORT_A}`);
    await new Promise<void>((resolve) =>
      ws.addEventListener("open", () => resolve(), { once: true })
    );
    ws.send("one");
    await new Promise((r) => setTimeout(r, 100));
    ws.send("two");
    await new Promise((r) => setTimeout(r, 100));
    ws.send("three");
    await new Promise((r) => setTimeout(r, 100));
    ws.close();

    const read = await q.ws.server!.read({ target: "alpha_ws", after: 2 });
    expect(read.entries).toHaveLength(1);
    expect(read.entries[0].seq).toBe(3);
    expect(read.next).toBe(3);
    expect(read.entries[0].entry.data).toBe("three");
  });

  test("each entry makes a proof record", async () => {
    const events: RecordEvent[] = [];
    const srv = createWsServerInterface(
      [{ name: "rec_ws", port: PORT_REC }],
      { push: (event: RecordEvent) => events.push(event) }
    );

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT_REC}`);
      await new Promise<void>((resolve) =>
        ws.addEventListener("open", () => resolve(), { once: true })
      );
      ws.send("a");
      await new Promise((r) => setTimeout(r, 100));
      ws.send("b");
      await new Promise((r) => setTimeout(r, 100));
      ws.close();

      const recvs = events.filter((event) => event.kind === "recv");
      expect(recvs).toHaveLength(2);
    } finally {
      srv.close();
    }
  });
});
