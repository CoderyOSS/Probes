import { describe, it, expect } from "bun:test";
import { createHttpInterface } from "../src/interfaces/http";
import { probes } from "../src/lib";
import type { RecordEvent } from "../src/interfaces/types";

let http: ReturnType<typeof createHttpInterface>;

describe("http client mode", () => {
  it("sends GET request and returns response", async () => {
    const server = Bun.serve({
      port: 19876,
      fetch(req) {
        return new Response(JSON.stringify({ hello: "world" }), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    try {
      http = createHttpInterface({
        client: { base_url: "http://localhost:19876" },
      });

      const res = await http.send({ method: "GET", path: "/test" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ hello: "world" });
    } finally {
      server.stop();
      http.close();
    }
  });

  it("sends POST request with body", async () => {
    let receivedBody: unknown = null;
    const server = Bun.serve({
      port: 19877,
      async fetch(req) {
        receivedBody = await req.json();
        return new Response(null, { status: 201 });
      },
    });

    try {
      http = createHttpInterface({
        client: { base_url: "http://localhost:19877" },
      });

      const res = await http.send({
        method: "POST",
        path: "/users",
        body: { name: "Alice" },
      });
      expect(res.status).toBe(201);
      expect(receivedBody).toEqual({ name: "Alice" });
    } finally {
      server.stop();
      http.close();
    }
  });

  it("sends with custom headers", async () => {
    let receivedAuth: string | null = null;
    const server = Bun.serve({
      port: 19878,
      fetch(req) {
        receivedAuth = req.headers.get("authorization");
        return new Response("ok");
      },
    });

    try {
      http = createHttpInterface({
        client: {
          base_url: "http://localhost:19878",
          headers: { Authorization: "Bearer test-token" },
        },
      });

      await http.send({ method: "GET", path: "/secure" });
      expect(receivedAuth).toBe("Bearer test-token");
    } finally {
      server.stop();
      http.close();
    }
  });
});

describe("http server mode", () => {
  it("captures incoming requests via read", async () => {
    http = createHttpInterface({
      server: { port: 19879 },
    });

    try {
      await http.fixture({ status: 200, body: "ok" });

      await fetch("http://localhost:19879/test-path", {
        method: "POST",
        headers: { "x-custom": "value" },
        body: "request body",
      });

      const captured = await http.read();
      expect(captured.entries).toHaveLength(1);
      expect(captured.entries[0].entry.method).toBe("POST");
      expect(captured.entries[0].entry.path).toBe("/test-path");
      expect(captured.entries[0].entry.headers["x-custom"]).toBe("value");
    } finally {
      http.close();
    }
  });

  it("returns staged response via put", async () => {
    http = createHttpInterface({
      server: { port: 19880 },
    });

    try {
      await http.fixture({
        status: 418,
        headers: { "x-teapot": "yes" },
        body: { message: "I'm a teapot" },
      });

      const res = await fetch("http://localhost:19880/anything");
      expect(res.status).toBe(418);
      expect(res.headers.get("x-teapot")).toBe("yes");
      const body = await res.json();
      expect(body).toEqual({ message: "I'm a teapot" });
    } finally {
      http.close();
    }
  });

  it("returns 503 when no response staged", async () => {
    http = createHttpInterface({
      server: { port: 19881 },
    });

    try {
      const res = await fetch("http://localhost:19881/nope");
      expect(res.status).toBe(503);
    } finally {
      http.close();
    }
  });

  it("watch waits for incoming request", async () => {
    http = createHttpInterface({
      server: { port: 19882 },
    });

    try {
      await http.fixture({ status: 200, body: "ok" });

      const iterator = http.watch({ timeout_ms: 250 })[Symbol.asyncIterator]();
      const pending = iterator.next();
      await fetch("http://localhost:19882/watched");

      const result = await pending;
      if (result.done) throw new Error("expected a captured request");
      expect(result.value.entry.path).toBe("/watched");
      await iterator.return?.();
    } finally {
      http.close();
    }
  });

  it("burst, then watch with no after, then read: watch sees only the next arrival", async () => {
    http = createHttpInterface({
      server: { port: 19884 },
    });

    try {
      await http.fixture({ status: 200, body: "ok" });
      await fetch("http://localhost:19884/one");
      await fetch("http://localhost:19884/two");
      await fetch("http://localhost:19884/three");

      const iterator = http.watch({ timeout_ms: 500 })[Symbol.asyncIterator]();
      const pending = iterator.next();
      await fetch("http://localhost:19884/fourth");

      const result = await pending;
      if (result.done) throw new Error("expected a captured request");
      expect(result.value.seq).toBe(4);
      expect(result.value.entry.path).toBe("/fourth");
      await iterator.return?.();

      const read = await http.read();
      expect(read.entries.map((e) => e.entry.path)).toEqual([
        "/one",
        "/two",
        "/three",
        "/fourth",
      ]);
    } finally {
      http.close();
    }
  });

  it("reset clears captured requests", async () => {
    http = createHttpInterface({
      server: { port: 19883 },
    });

    try {
      await http.fixture({ status: 200, body: "ok" });
      await fetch("http://localhost:19883/first");
      await http.reset();

      const captured = await http.read();
      expect(captured.entries).toHaveLength(0);
    } finally {
      http.close();
    }
  });
});

describe("http capture log", () => {
  it("two requests before any read are both returned in order", async () => {
    const http = createHttpInterface({ server: { port: 19890 } });

    try {
      await fetch("http://localhost:19890/first");
      await fetch("http://localhost:19890/second");

      const read = await http.read();
      expect(read.entries).toHaveLength(2);
      expect(read.entries.map((e) => e.seq)).toEqual([1, 2]);
      expect(read.entries.map((e) => e.entry.path)).toEqual([
        "/first",
        "/second",
      ]);
    } finally {
      http.close();
    }
  });

  it("read does not consume", async () => {
    const http = createHttpInterface({ server: { port: 19891 } });

    try {
      await fetch("http://localhost:19891/one");
      await fetch("http://localhost:19891/two");

      const first = await http.read();
      const second = await http.read();
      expect(first.entries).toHaveLength(2);
      expect(second.entries).toEqual(first.entries);
    } finally {
      http.close();
    }
  });

  it("read forwards the after cursor through the instance getter", async () => {
    const instance = await probes({
      interfaces: { http: { server: { port: 19885 } } },
    });

    try {
      await fetch("http://localhost:19885/one");
      await fetch("http://localhost:19885/two");

      const full = await instance.http.read();
      expect(full.entries.map((e) => e.seq)).toEqual([1, 2]);

      const filtered = await instance.http.read({ after: 1 });
      expect(filtered.entries.map((e) => e.seq)).toEqual([2]);
    } finally {
      await instance.close();
    }
  });

  it("watch returns the next arrival without draining earlier ones", async () => {
    const http = createHttpInterface({ server: { port: 19892 } });

    try {
      await fetch("http://localhost:19892/first");

      const iterator = http.watch({ after: 0, timeout_ms: 250 })[
        Symbol.asyncIterator
      ]();
      const replayed = await iterator.next();
      if (replayed.done) throw new Error("expected the replayed request");
      expect(replayed.value.seq).toBe(1);
      expect(replayed.value.entry.path).toBe("/first");

      const arrival = iterator.next();
      await fetch("http://localhost:19892/second");
      const arrived = await arrival;
      if (arrived.done) throw new Error("expected the arriving request");
      expect(arrived.value.seq).toBe(2);
      expect(arrived.value.entry.path).toBe("/second");

      const read = await http.read();
      expect(read.entries).toHaveLength(2);
      await iterator.return?.();
    } finally {
      http.close();
    }
  });

  it("the query string is captured", async () => {
    const http = createHttpInterface({ server: { port: 19893 } });

    try {
      await fetch("http://localhost:19893/items?limit=2");

      const read = await http.read();
      expect(read.entries).toHaveLength(1);
      const captured = read.entries[0].entry;
      expect(captured.url).toBe("/items?limit=2");
      expect(captured.query).toEqual({ limit: "2" });
      expect(captured.path).toBe("/items");
    } finally {
      http.close();
    }
  });

  it("reset restarts seq", async () => {
    const http = createHttpInterface({ server: { port: 19894 } });

    try {
      await fetch("http://localhost:19894/before");
      const before = await http.read();
      expect(before.entries.map((e) => e.seq)).toEqual([1]);

      await http.reset();
      await fetch("http://localhost:19894/after");

      const after = await http.read();
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0].seq).toBe(1);
      expect(after.entries[0].entry.path).toBe("/after");
    } finally {
      http.close();
    }
  });

  it("each entry makes a proof record", async () => {
    const events: RecordEvent[] = [];
    const http = createHttpInterface(
      { server: { port: 19895 } },
      { push: (event: RecordEvent) => events.push(event) }
    );

    try {
      await fetch("http://localhost:19895/a");
      await fetch("http://localhost:19895/b");

      const recvs = events.filter((event) => event.kind === "recv");
      expect(recvs).toHaveLength(2);
    } finally {
      http.close();
    }
  });
});
