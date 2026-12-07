import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
import { probes } from "../src/lib";
import { createUnixInterface } from "../src/interfaces/unix";
import type { RecordEvent } from "../src/interfaces/types";

const CLIENT_PATH = "/tmp/unix-test-client.sock";
const SERVER_PATH = "/tmp/unix-test-server.sock";

function writeDatagram(path: string, payload: string) {
  return Bun.connect({
    unix: path,
    socket: {
      open(socket) {
        socket.write(Buffer.from(payload));
        socket.end();
      },
      data() {},
    },
  });
}

function cleanup(paths: string[]) {
  for (const p of paths) {
    try { unlinkSync(p); } catch {}
  }
}

const cleanupPaths = [CLIENT_PATH, SERVER_PATH];
afterEach(() => cleanup(cleanupPaths));

function makeServerAck(path: string) {
  return Bun.listen({
    unix: path,
    socket: {
      data(socket, data) {
        const msg = Buffer.from(data).toString();
        socket.write(Buffer.from("ack:" + msg));
        socket.end();
      },
    },
  });
}

describe("unix client mode", () => {
  it("connect, send, disconnect flow works", async () => {
    const server = makeServerAck(CLIENT_PATH);
    try {
      const p = await probes({ interfaces: { unix: { client: { path: CLIENT_PATH } } } });
      try {
        const conn = await p.unix.connect({ path: CLIENT_PATH });
        const res = await p.unix.send(conn, "hello");
        expect(res).toBe("ack:hello");
        p.unix.disconnect(conn);
      } finally {
        await p.close();
      }
    } finally {
      server.stop();
    }
  });

  it("send encodes and decodes JSON automatically", async () => {
    const server = Bun.listen({
      unix: CLIENT_PATH,
      socket: {
        data(socket, raw) {
          const msg = Buffer.from(raw).toString();
          const parsed = JSON.parse(msg.trimEnd());
          const reply = { result: parsed.value * 2 };
          socket.write(Buffer.from(JSON.stringify(reply) + "\n"));
          socket.end();
        },
      },
    });
    try {
      const p = await probes({ interfaces: { unix: { client: { path: CLIENT_PATH } } } });
      try {
        const conn = await p.unix.connect({ path: CLIENT_PATH });
        const res = await p.unix.send(conn, { value: 21 });
        expect(res).toEqual({ result: 42 });
        p.unix.disconnect(conn);
      } finally {
        await p.close();
      }
    } finally {
      server.stop();
    }
  });

  it("throws when sending on disconnected handle", async () => {
    const server = makeServerAck(CLIENT_PATH);
    try {
      const p = await probes({ interfaces: { unix: { client: { path: CLIENT_PATH } } } });
      try {
        const conn = await p.unix.connect({ path: CLIENT_PATH });
        p.unix.disconnect(conn);
        await expect(p.unix.send(conn, "test")).rejects.toThrow(/not established|already closed/);
      } finally {
        await p.close();
      }
    } finally {
      server.stop();
    }
  });

  it("disconnect is idempotent", async () => {
    const server = makeServerAck(CLIENT_PATH);
    try {
      const p = await probes({ interfaces: { unix: { client: { path: CLIENT_PATH } } } });
      try {
        const conn = await p.unix.connect({ path: CLIENT_PATH });
        p.unix.disconnect(conn);
        p.unix.disconnect(conn); // Should not throw
      } finally {
        await p.close();
      }
    } finally {
      server.stop();
    }
  });
});

describe("unix server mode", () => {
  it("watch captures incoming data", async () => {
    cleanupPaths.push(SERVER_PATH);
    const p = await probes({
      interfaces: { unix: { server: [{ name: "test-unix", path: SERVER_PATH }] } },
    });
    try {
      const watchPromise = (async () => {
        const iter = p.unix.watch({ target: "test-unix", timeout_ms: 250 });
        const result = await iter[Symbol.asyncIterator]().next();
        return result;
      })();

      await new Promise((r) => setTimeout(r, 100));

      await writeDatagram(SERVER_PATH, "watched-data");

      const result = await watchPromise;
      expect(result.done).toBe(false);
      expect(Buffer.from(result.value!.entry.data, "base64").toString()).toBe(
        "watched-data"
      );
    } finally {
      await p.close();
    }
  });

  it("watch replays data sent when no watcher was waiting", async () => {
    cleanupPaths.push(SERVER_PATH);
    const p = await probes({
      interfaces: { unix: { server: [{ name: "buf-test", path: SERVER_PATH }] } },
    });
    try {
      await writeDatagram(SERVER_PATH, "buffered-message");

      await new Promise((r) => setTimeout(r, 100));

      const iter = p.unix.watch({ target: "buf-test", after: 0, timeout_ms: 250 });
      const result = await iter[Symbol.asyncIterator]().next();
      expect(result.done).toBe(false);
      expect(Buffer.from(result.value!.entry.data, "base64").toString()).toBe(
        "buffered-message"
      );
    } finally {
      await p.close();
    }
  });

  it("throws for unknown target", async () => {
    const p = await probes({
      interfaces: { unix: { server: [{ name: "only", path: SERVER_PATH }] } },
    });
    try {
      expect(() => p.unix.watch({ target: "nonexistent" })).toThrow(
        /unknown target/
      );
    } finally {
      await p.close();
    }
  });

  it("server target names must be unique", async () => {
    await expect(
      probes({
        interfaces: {
          unix: {
            server: [
              { name: "dup", path: "/tmp/a.sock" },
              { name: "dup", path: "/tmp/b.sock" },
            ],
          },
        },
      })
    ).rejects.toThrow(/unique/i);
  });

  it("cleans up socket path on close", async () => {
    cleanupPaths.push(SERVER_PATH);
    const p = await probes({
      interfaces: { unix: { server: [{ name: "cleanup", path: SERVER_PATH }] } },
    });
    expect(existsSync(SERVER_PATH)).toBe(true);
    await p.close();
    expect(existsSync(SERVER_PATH)).toBe(false);
  });
});

describe("unix capture log", () => {
  it("two datagrams with no watcher are both returned", async () => {
    const unix = createUnixInterface({
      server: [{ name: "log_a", path: "/tmp/unix-log-a.sock" }],
    });

    try {
      await writeDatagram("/tmp/unix-log-a.sock", "first");
      await new Promise((r) => setTimeout(r, 100));
      await writeDatagram("/tmp/unix-log-a.sock", "second");
      await new Promise((r) => setTimeout(r, 100));

      const read = await unix.read({ target: "log_a" });
      expect(read.entries).toHaveLength(2);
      expect(read.entries.map((e) => e.seq)).toEqual([1, 2]);
      expect(read.next).toBe(2);
      expect(
        read.entries.map((e) => Buffer.from(e.entry.data, "base64").toString())
      ).toEqual(["first", "second"]);
    } finally {
      unix.close();
    }
  });

  it("watch does not consume", async () => {
    const unix = createUnixInterface({
      server: [{ name: "log_b", path: "/tmp/unix-log-b.sock" }],
    });

    try {
      await writeDatagram("/tmp/unix-log-b.sock", "pending");
      await new Promise((r) => setTimeout(r, 100));

      const iterator = unix.watch({ target: "log_b", after: 0, timeout_ms: 250 })[
        Symbol.asyncIterator
      ]();
      const seen = await iterator.next();
      if (seen.done) throw new Error("expected the pending datagram");
      expect(
        Buffer.from(seen.value.entry.data, "base64").toString()
      ).toBe("pending");
      await iterator.return?.();

      const read = await unix.read({ target: "log_b" });
      expect(read.entries).toHaveLength(1);
      expect(
        Buffer.from(read.entries[0].entry.data, "base64").toString()
      ).toBe("pending");
    } finally {
      unix.close();
    }
  });

  it("target is required when several", async () => {
    const unix = createUnixInterface({
      server: [
        { name: "alpha", path: "/tmp/unix-alpha.sock" },
        { name: "beta", path: "/tmp/unix-beta.sock" },
      ],
    });

    try {
      await expect(unix.read()).rejects.toThrow(
        "target required; unix.server has: alpha, beta"
      );
    } finally {
      unix.close();
    }
  });

  it("each entry makes a proof record", async () => {
    const events: RecordEvent[] = [];
    const unix = createUnixInterface(
      { server: [{ name: "log_d", path: "/tmp/unix-log-d.sock" }] },
      { push: (event: RecordEvent) => events.push(event) }
    );

    try {
      for (const payload of ["aaa", "bbb"]) {
        await writeDatagram("/tmp/unix-log-d.sock", payload);
        await new Promise((r) => setTimeout(r, 100));
      }

      const recvs = events.filter((event) => event.kind === "recv");
      expect(recvs).toHaveLength(2);
    } finally {
      unix.close();
    }
  });
});
