import { describe, it, expect } from "bun:test";
import { validateConfig } from "../src/config";
import { createTcpInterface } from "../src/interfaces/tcp";
import { resolveHandshake, getRegisteredHandshakes } from "../src/interfaces/handshakes/index";
import { createConnection } from "node:net";
import type { RecordEvent } from "../src/interfaces/types";

describe("tcp config validation", () => {
  it("accepts valid tcp config", () => {
    const config = validateConfig({
      interfaces: {
        tcp: [
          { name: "mongo_mock", port: 27017, handshake: "mongodb" },
        ],
      },
    });
    expect(config.interfaces?.tcp).toHaveLength(1);
    expect(config.interfaces!.tcp![0].name).toBe("mongo_mock");
  });

  it("accepts tcp config with idle_timeout_ms", () => {
    const config = validateConfig({
      interfaces: {
        tcp: [
          { name: "svc", port: 9000, idle_timeout_ms: 5000 },
        ],
      },
    });
    expect(config.interfaces!.tcp![0].idle_timeout_ms).toBe(5000);
  });

  it("accepts tcp config without handshake", () => {
    const config = validateConfig({
      interfaces: {
        tcp: [{ name: "raw_svc", port: 9000 }],
      },
    });
    expect(config.interfaces!.tcp![0].handshake).toBeUndefined();
  });

  it("rejects duplicate tcp target names", () => {
    expect(() =>
      validateConfig({
        interfaces: {
          tcp: [
            { name: "dup", port: 9000 },
            { name: "dup", port: 9001 },
          ],
        },
      })
    ).toThrow();
  });

  it("rejects port out of range", () => {
    expect(() =>
      validateConfig({ interfaces: { tcp: [{ name: "bad", port: 99999 }] } })
    ).toThrow();
  });

  it("rejects empty tcp array", () => {
    expect(() => validateConfig({ interfaces: { tcp: [] } })).toThrow();
  });
});

describe("tcp raw interface", () => {
  it("captures incoming data via watch", async () => {
    const tcp = createTcpInterface([{ name: "raw_test", port: 29001 }]);

    try {
      const watchIter = tcp.watch({ target: "raw_test", timeout_ms: 3000 });
      const watchPromise = watchIter[Symbol.asyncIterator]().next();

      await new Promise<void>((resolve) => {
        const client = createConnection(
          { port: 29001, host: "127.0.0.1" },
          () => {
            client.write(Buffer.from("hello tcp"));
            resolve();
          }
        );
        setTimeout(() => {
          client.destroy();
        }, 200);
      });

      const result = await watchPromise;
      expect(result.value.entry.data).toBeDefined();
      const decoded = Buffer.from(result.value.entry.data, "base64").toString();
      expect(decoded).toBe("hello tcp");
      expect(result.value.entry.remote).toContain("127.0.0.1");
    } finally {
      tcp.close();
    }
  });

  it("sends data to connected client via send", async () => {
    const tcp = createTcpInterface([{ name: "send_test", port: 29002 }]);

    try {
      const received = await new Promise<string>((resolve, reject) => {
        const client = createConnection(
          { port: 29002, host: "127.0.0.1" },
          () => {
            client.on("data", (data: Buffer) => {
              resolve(data.toString());
            });
          }
        );

        setTimeout(async () => {
          await tcp.send({
            target: "send_test",
            data: Buffer.from("response payload").toString("base64"),
          });
        }, 100);

        setTimeout(() => {
          client.destroy();
          reject(new Error("send timeout"));
        }, 2000);
      });

      expect(received).toBe("response payload");
    } finally {
      tcp.close();
    }
  });

  it("watch times out when no data arrives", async () => {
    const tcp = createTcpInterface([{ name: "timeout_test", port: 29003 }]);

    try {
      const watchIter = tcp.watch({ target: "timeout_test", timeout_ms: 500 });
      await expect(
        watchIter[Symbol.asyncIterator]().next()
      ).rejects.toThrow(/timeout/i);
    } finally {
      tcp.close();
    }
  });

  it("supports multiple targets on different ports", async () => {
    const tcp = createTcpInterface([
      { name: "target_a", port: 29004 },
      { name: "target_b", port: 29005 },
    ]);

    try {
      const watchA = tcp.watch({ target: "target_a", timeout_ms: 3000 });
      const watchB = tcp.watch({ target: "target_b", timeout_ms: 3000 });
      const iterA = watchA[Symbol.asyncIterator]().next();
      const iterB = watchB[Symbol.asyncIterator]().next();

      await new Promise<void>((resolve) => {
        const c1 = createConnection({ port: 29004, host: "127.0.0.1" }, () => {
          c1.write(Buffer.from("aaa"));
          setTimeout(() => c1.destroy(), 200);
        });
        const c2 = createConnection({ port: 29005, host: "127.0.0.1" }, () => {
          c2.write(Buffer.from("bbb"));
          setTimeout(() => c2.destroy(), 200);
        });
        setTimeout(resolve, 300);
      });

      const resA = await iterA;
      const resB = await iterB;
      expect(Buffer.from(resA.value.entry.data, "base64").toString()).toBe("aaa");
      expect(Buffer.from(resB.value.entry.data, "base64").toString()).toBe("bbb");
    } finally {
      tcp.close();
    }
  });

  it("throws on unknown target name", () => {
    const tcp = createTcpInterface([{ name: "only", port: 29006 }]);

    try {
      expect(() =>
        tcp.watch({ target: "nonexistent", timeout_ms: 100 })
      ).toThrow();
      expect(() => tcp.send({ target: "nonexistent", data: "" })).toThrow();
    } finally {
      tcp.close();
    }
  });
});

describe("handshake registry", () => {
  it("resolves raw handshake", () => {
    const mod = resolveHandshake("raw");
    expect(mod).not.toBeNull();
    expect(mod!.name).toBe("raw");
  });

  it("returns null for unknown handshake", () => {
    const mod = resolveHandshake("totally_fake");
    expect(mod).toBeNull();
  });

  it("lists registered handshakes", () => {
    const names = getRegisteredHandshakes();
    expect(names).toContain("raw");
    expect(names).toContain("mongodb");
    expect(names).toContain("redis");
    expect(names).toContain("postgresql");
  });
});

function int32Bytes(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  buf[0] = n & 0xff;
  buf[1] = (n >> 8) & 0xff;
  buf[2] = (n >> 16) & 0xff;
  buf[3] = (n >> 24) & 0xff;
  return buf;
}

function buildIsmasterCommand(): Buffer {
  const elements: Buffer[] = [];
  elements.push(Buffer.concat([Buffer.from([0x10]), Buffer.from("ismaster\x00"), Buffer.from(int32Bytes(1))]));
  elements.push(Buffer.concat([Buffer.from([0x08]), Buffer.from("helloOk\x00"), Buffer.from([0x01])]));
  const body = Buffer.concat(elements);
  const length = Buffer.alloc(4);
  length.writeInt32LE(body.length + 5, 0);
  return Buffer.concat([length, body, Buffer.from([0x00])]);
}

describe("mongodb handshake", () => {
  it("completes handshake and sends response", async () => {
    const tcp = createTcpInterface([
      { name: "mongo", port: 29010, handshake: "mongodb" },
    ]);

    try {
      const received = await new Promise<boolean>((resolve, reject) => {
        const client = createConnection({ port: 29010, host: "127.0.0.1" }, () => {
          const bsonBody = buildIsmasterCommand();
          const section = Buffer.concat([
            Buffer.from([0x00]),
            Buffer.from(int32Bytes(bsonBody.length)),
            bsonBody,
          ]);
          const opMsgBody = Buffer.concat([Buffer.from(int32Bytes(0)), section]);
          const header = Buffer.alloc(16);
          header.writeInt32LE(16 + opMsgBody.length, 0);
          header.writeInt32LE(42, 4);
          header.writeInt32LE(0, 8);
          header.writeInt32LE(2013, 12);
          client.write(Buffer.concat([header, opMsgBody]));
        });

        client.on("data", (data: Buffer) => {
          expect(data.readInt32LE(12)).toBe(2013);
          expect(data.readInt32LE(8)).toBe(42);
          resolve(true);
          client.destroy();
        });

        client.on("error", reject);
        setTimeout(() => { client.destroy(); reject(new Error("timeout")); }, 3000);
      });

      expect(received).toBe(true);
    } finally {
      tcp.close();
    }
  });
});

describe("redis handshake", () => {
  it("responds to PING with PONG", async () => {
    const tcp = createTcpInterface([
      { name: "redis", port: 29011, handshake: "redis" },
    ]);

    try {
      const response = await new Promise<string>((resolve, reject) => {
        const client = createConnection({ port: 29011, host: "127.0.0.1" }, () => {
          client.write(Buffer.from("*1\r\n$4\r\nPING\r\n"));
        });
        client.on("data", (data: Buffer) => {
          resolve(data.toString());
          client.destroy();
        });
        client.on("error", reject);
        setTimeout(() => { client.destroy(); reject(new Error("timeout")); }, 3000);
      });

      expect(response).toBe("+PONG\r\n");
    } finally {
      tcp.close();
    }
  });

  it("responds to AUTH with OK", async () => {
    const tcp = createTcpInterface([
      { name: "redis_auth", port: 29012, handshake: "redis" },
    ]);

    try {
      const response = await new Promise<string>((resolve, reject) => {
        const client = createConnection({ port: 29012, host: "127.0.0.1" }, () => {
          client.write(Buffer.from("*2\r\n$4\r\nAUTH\r\n$8\r\nanytoken\r\n"));
        });
        client.on("data", (data: Buffer) => {
          resolve(data.toString());
          client.destroy();
        });
        client.on("error", reject);
        setTimeout(() => { client.destroy(); reject(new Error("timeout")); }, 3000);
      });

      expect(response).toBe("+OK\r\n");
    } finally {
      tcp.close();
    }
  });
});

describe("postgresql handshake", () => {
  it("completes auth handshake", async () => {
    const tcp = createTcpInterface([
      { name: "pg", port: 29013, handshake: "postgresql" },
    ]);

    try {
      const response = await new Promise<Buffer>((resolve, reject) => {
        const client = createConnection({ port: 29013, host: "127.0.0.1" }, () => {
          const params = Buffer.from("user\0testuser\0database\0testdb\0\0");
          const length = Buffer.alloc(4);
          length.writeInt32BE(4 + 4 + params.length, 0);
          const protocol = Buffer.alloc(4);
          protocol.writeInt32BE(196608, 0);
          client.write(Buffer.concat([length, protocol, params]));
        });

        client.on("data", (data: Buffer) => {
          resolve(data);
          client.destroy();
        });

        client.on("error", reject);
        setTimeout(() => { client.destroy(); reject(new Error("timeout")); }, 3000);
      });

      expect(response[0]).toBe(0x52);
      const msgLen = response.readInt32BE(1);
      expect(msgLen).toBe(8);
      const authCode = response.readInt32BE(5);
      expect(authCode).toBe(0);

      const zPos = response.indexOf(0x5a);
      expect(zPos).toBeGreaterThan(-1);
    } finally {
      tcp.close();
    }
  });
});

describe("tcp capture log", () => {
  it("two messages with no watcher are both returned by the next read", async () => {
    const tcp = createTcpInterface([{ name: "log_a", port: 29021 }]);

    try {
      const c1 = createConnection({ port: 29021, host: "127.0.0.1" }, () => {
        c1.write(Buffer.from("first"));
        setTimeout(() => c1.destroy(), 50);
      });
      await new Promise((r) => setTimeout(r, 80));
      const c2 = createConnection({ port: 29021, host: "127.0.0.1" }, () => {
        c2.write(Buffer.from("second"));
        setTimeout(() => c2.destroy(), 50);
      });
      await new Promise((r) => setTimeout(r, 80));

      const read = await tcp.read({ target: "log_a" });
      expect(read.entries).toHaveLength(2);
      expect(read.entries.map((e) => e.seq)).toEqual([1, 2]);
      expect(read.next).toBe(2);
      expect(
        read.entries.map((e) => Buffer.from(e.entry.data, "base64").toString())
      ).toEqual(["first", "second"]);
    } finally {
      tcp.close();
    }
  });

  it("watch does not consume", async () => {
    const tcp = createTcpInterface([{ name: "log_b", port: 29022 }]);

    try {
      const client = createConnection({ port: 29022, host: "127.0.0.1" }, () => {
        client.write(Buffer.from("pending"));
        setTimeout(() => client.destroy(), 50);
      });
      await new Promise((r) => setTimeout(r, 80));

      const iterator = tcp.watch({ target: "log_b", after: 0, timeout_ms: 250 })[
        Symbol.asyncIterator
      ]();
      const seen = await iterator.next();
      if (seen.done) throw new Error("expected the pending message");
      expect(
        Buffer.from(seen.value.entry.data, "base64").toString()
      ).toBe("pending");
      await iterator.return?.();

      const read = await tcp.read({ target: "log_b" });
      expect(read.entries).toHaveLength(1);
      expect(
        Buffer.from(read.entries[0].entry.data, "base64").toString()
      ).toBe("pending");
    } finally {
      tcp.close();
    }
  });

  it("target is required when several", async () => {
    const tcp = createTcpInterface([
      { name: "alpha", port: 29023 },
      { name: "beta", port: 29024 },
    ]);

    try {
      await expect(tcp.read()).rejects.toThrow(
        "target required; tcp has: alpha, beta"
      );
    } finally {
      tcp.close();
    }
  });

  it("read with after returns only later entries", async () => {
    const tcp = createTcpInterface([{ name: "log_c", port: 29025 }]);

    try {
      const senders = ["one", "two", "three"];
      for (const payload of senders) {
        const c = createConnection({ port: 29025, host: "127.0.0.1" }, () => {
          c.write(Buffer.from(payload));
          setTimeout(() => c.destroy(), 50);
        });
        await new Promise((r) => setTimeout(r, 80));
      }

      const read = await tcp.read({ target: "log_c", after: 2 });
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0].seq).toBe(3);
      expect(read.next).toBe(3);
      expect(
        Buffer.from(read.entries[0].entry.data, "base64").toString()
      ).toBe("three");
    } finally {
      tcp.close();
    }
  });

  it("each entry makes a proof record", async () => {
    const events: RecordEvent[] = [];
    const tcp = createTcpInterface([{ name: "log_d", port: 29026 }], {
      push: (event: RecordEvent) => events.push(event),
    });

    try {
      const payloads = ["aaa", "bbb"];
      for (const payload of payloads) {
        const c = createConnection({ port: 29026, host: "127.0.0.1" }, () => {
          c.write(Buffer.from(payload));
          setTimeout(() => c.destroy(), 50);
        });
        await new Promise((r) => setTimeout(r, 80));
      }

      const recvs = events.filter((event) => event.kind === "recv");
      expect(recvs).toHaveLength(2);
    } finally {
      tcp.close();
    }
  });
});
