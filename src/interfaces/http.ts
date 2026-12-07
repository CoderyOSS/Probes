import type { HttpConfig, HttpResponse, CapturedHttpEntry } from "./types";
import type { RecordBuffer } from "./record";
import {
  CaptureLog,
  requireTarget,
  type CaptureEntry,
  type CaptureRead,
} from "../capture";

/**
 * @description The HTTP interface's actions: client send, server mock
 * fixture/reset, and the capture log's read/watch over captured requests.
 */
export interface HttpActions {
  send: (params: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: unknown;
  }) => Promise<HttpResponse>;
  fixture: (params: {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
  }) => Promise<void>;
  read: (params?: { after?: number }) => Promise<CaptureRead<CapturedHttpEntry>>;
  watch: (params?: {
    after?: number;
    timeout_ms?: number;
  }) => AsyncIterable<CaptureEntry<CapturedHttpEntry>>;
  reset: () => Promise<void>;
  close: () => void;
  use: <In, Out>(adapter: Partial<HttpActions>) => HttpActions;
}

/**
 * @description Create HTTP interface for sending requests and mocking server responses.
 * Client mode sends requests to app under test. Server mode captures incoming requests
 * onto a capture log: read and watch never consume, each request keeps its URL and
 * parsed query, and one proof record is made per request.
 */
export function createHttpInterface(
  config: HttpConfig,
  record?: RecordBuffer,
  captureLimit = 10_000
): HttpActions {
  const log = new CaptureLog<CapturedHttpEntry>(captureLimit);
  const logs = new Map<string, CaptureLog<CapturedHttpEntry>>([["http", log]]);
  let stagedResponse: {
    status: number;
    headers: Record<string, string>;
    body: unknown;
  } | null = null;
  let serverInstance: ReturnType<typeof Bun.serve> | null = null;

  if (config.server) {
    serverInstance = Bun.serve({
      port: config.server.port,
      async fetch(req) {
        const body =
          req.method !== "GET" && req.method !== "HEAD"
            ? await req.text()
            : null;

        const parsed = new URL(req.url);
        const captured: CapturedHttpEntry = {
          method: req.method,
          path: parsed.pathname,
          url: parsed.pathname + parsed.search,
          query: Object.fromEntries(parsed.searchParams.entries()),
          headers: Object.fromEntries(req.headers.entries()),
          body,
          timestamp: Date.now(),
        };

        log.append(captured);

        record?.push({
          kind: "recv",
          time: new Date().toISOString(),
          source: "http:request",
          data: [{
            method: captured.method,
            path: captured.path,
            headers: captured.headers,
            body: captured.body,
          }],
        });

        if (stagedResponse) {
          const headers = new Headers();
          if (stagedResponse.headers) {
            for (const [k, v] of Object.entries(stagedResponse.headers)) {
              headers.set(k, v);
            }
          }
          const bodyStr =
            typeof stagedResponse.body === "string"
              ? stagedResponse.body
              : JSON.stringify(stagedResponse.body);
          if (
            !headers.has("content-type") &&
            typeof stagedResponse.body === "object"
          ) {
            headers.set("content-type", "application/json");
          }
          return new Response(bodyStr, {
            status: stagedResponse.status,
            headers,
          });
        }

        return new Response("No response staged", { status: 503 });
      },
    });
  }

  return {
    async send({ method, path, headers: extraHeaders, body }) {
      if (!config.client) {
        throw new Error("HTTP client not configured");
      }

      const url = `${config.client.base_url}${path}`;
      const reqHeaders: Record<string, string> = {
        ...config.client.headers,
        ...extraHeaders,
      };

      if (body && !reqHeaders["content-type"] && !reqHeaders["Content-Type"]) {
        reqHeaders["content-type"] = "application/json";
      }

      record?.push({
        kind: "send",
        time: new Date().toISOString(),
        interface: "http",
        action: "send",
        data: `${method} ${path}${body ? ` ${typeof body === "string" ? body : JSON.stringify(body)}` : ""}`,
      });

      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: reqHeaders,
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (err) {
        record?.push({
          kind: "response",
          time: new Date().toISOString(),
          interface: "http",
          raw: `error: ${err instanceof Error ? err.message : String(err)}`,
        });
        throw err;
      }

      const contentType = res.headers.get("content-type") ?? "";
      let responseBody: unknown;
      if (contentType.includes("application/json")) {
        responseBody = await res.json();
      } else {
        responseBody = await res.text();
      }

      const bodyStr = typeof responseBody === "string" ? responseBody.slice(0, 300) : JSON.stringify(responseBody).slice(0, 300);
      record?.push({
        kind: "response",
        time: new Date().toISOString(),
        interface: "http",
        raw: `${res.status} ${bodyStr}`,
      });

      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: responseBody,
      };
    },

    async fixture({ status, headers, body }) {
      stagedResponse = {
        status,
        headers: headers ?? {},
        body: body ?? null,
      };
      record?.push({
        kind: "send",
        time: new Date().toISOString(),
        interface: "http",
        action: "fixture",
        data: typeof body === "string" ? body : JSON.stringify(body ?? null),
      });
    },

    async read(params?: { after?: number }) {
      const target = requireTarget(logs, undefined, "http");
      return target.read(params?.after);
    },

    watch(params?: { after?: number; timeout_ms?: number }) {
      const target = requireTarget(logs, undefined, "http");
      return target.watch(params?.after, params?.timeout_ms);
    },

    async reset() {
      const target = requireTarget(logs, undefined, "http");
      target.reset();
      stagedResponse = null;
    },

    close() {
      if (serverInstance) {
        serverInstance.stop();
        serverInstance = null;
      }
    },

    use<In, Out>(adapter: Partial<HttpActions>): HttpActions {
      const self = this;
      const adapted: HttpActions = {
        send: adapter.send
          ? (p) => adapter.send!(p)
          : (p) => self.send(p),
        fixture: adapter.fixture
          ? (p) => adapter.fixture!(p)
          : (p) => self.fixture(p),
        read: adapter.read
          ? () => adapter.read!()
          : () => self.read(),
        watch: adapter.watch
          ? (p) => adapter.watch!(p)
          : (p) => self.watch(p),
        reset: adapter.reset
          ? () => adapter.reset!()
          : () => self.reset(),
        close: adapter.close
          ? () => adapter.close!()
          : () => self.close(),
        use: (next: Partial<HttpActions>) => self.use({ ...adapted, ...next }),
      };
      return adapted;
    },
  };
}
