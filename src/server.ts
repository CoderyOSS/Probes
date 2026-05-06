import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { probes } from "./lib.js";
import { renderDiagram } from "./diagram.js";
import packageJson from "../package.json";
import type {
  CapturedHttpEntry,
  CapturedTcpData,
  CapturedUnixData,
  CapturedWsMessage,
  LaunchedProgram,
  ProbesConfig,
  ProbesInstance,
  ReadySpec,
  WsConnectionHandle,
} from "./interfaces/types.js";

/**
 * @description Minimal valid arguments for every registered MCP tool, keyed by
 * tool name. Kept in lockstep with the registered surface: the server test
 * calls each listed tool with these arguments and fails if a tool is missing
 * here or errors other than with its expected clean message.
 */
export const TOOL_ARGS: Record<string, unknown> = {
  configure: { config: "{}" },
  read: { interface: "http" },
  http_send: { method: "GET", path: "/anything" },
  http_fixture: { status: 200, body: '{"ok":true}' },
  http_read: {},
  http_watch: { timeout_ms: 10 },
  http_reset: {},
  sql_fixture: { table: "t", rows: "[]" },
  sql_read: { table: "t" },
  sql_clear: {},
  fs_fixture: { path: "a.txt", content: "hi" },
  fs_read: { path: "a.txt" },
  fs_watch: { path: "a.txt", timeout_ms: 10 },
  fs_reset: { path: "a.txt" },
  tcp_send: { target: "test_tcp", data: "aGVsbG8=" },
  tcp_watch: { target: "test_tcp", timeout_ms: 10 },
  ws_server_send: { target: "srv", data: "hi" },
  ws_server_watch: { target: "srv", timeout_ms: 10 },
  ws_server_reset: { target: "srv" },
  ws_client_send: { name: "refusing", data: "hi" },
  ws_client_watch: { name: "refusing", timeout_ms: 10 },
  unix_send: { data: "hi" },
  unix_watch: { target: "nope", timeout_ms: 10 },
  launch: { cmd: ["sleep", "30"], name: "mcp_launch_sleep" },
  stop: { name: "mcp_launch_sleep" },
  proof_begin: { test_name: "mcp every-tool" },
  proof_end: {},
  proof_save: {},
  render_diagram: { app: "app", inbound: [], outbound: [] },
};

/**
 * @description Build the MCP server over one shared probes instance. Tools
 * address the instance's handle-based APIs: ws client tools resolve an open
 * connection by name, unix_send connects, sends and disconnects per call.
 * @param instance the shared probes instance the tools act on
 * @param config startup config, consulted when a tool omits a parameter the
 *   config can supply (unix client path); updated when the configure tool runs
 */
export function createMcpServer(instance: ProbesInstance, config: ProbesConfig): McpServer {
  const server = new McpServer({
    name: "@codery/probes",
    version: packageJson.version,
  });

  const wsClientHandles = new Map<string, WsConnectionHandle>();
  const launchedPrograms = new Map<string, LaunchedProgram>();
  let currentConfig = config;

  /**
   * @description Resolve a ws client connection by name: an explicitly opened
   * handle wins; otherwise a program started by the launch tool whose name
   * matches a ws client config entry is connected to that entry's URL once
   * and cached. Everything else is refused as unknown.
   */
  async function resolveWsClientHandle(name: string): Promise<WsConnectionHandle> {
    const existing = wsClientHandles.get(name);
    if (existing) return existing;
    if (!instance.ws.client) throw new Error("WS client interface not configured");
    const declared = currentConfig.interfaces?.ws?.client?.find((c) => c.name === name);
    if (!declared || !launchedPrograms.has(name)) {
      throw new Error(`unknown connection ${name}`);
    }
    const handle = await instance.ws.client.connect({ name, url: declared.url });
    wsClientHandles.set(name, handle);
    return handle;
  }

  server.registerTool(
    "configure",
    {
      description:
        "Merge partial config into running probes instance. Accepts same schema as probes.yml. Returns full current config after merge.",
      inputSchema: {
        config: z.string().describe("JSON string of partial config to merge"),
      },
    },
    async ({ config: configStr }) => {
      const partial = JSON.parse(configStr);
      const merged = await instance.configure(partial);
      currentConfig = merged;
      return {
        content: [{ type: "text" as const, text: JSON.stringify(merged, null, 2) }],
      };
    }
  );

  server.registerTool(
    "read",
    {
      description:
        "Read captured entries from a log-backed interface without consuming. Choose the interface to read; target names one entry when the interface holds several (a ws_client target is an open connection's name); after returns only entries with seq greater than it.",
      inputSchema: {
        interface: z
          .enum(["http", "tcp", "ws_server", "ws_client", "unix"])
          .describe("Which interface's capture log to read"),
        target: z
          .string()
          .optional()
          .describe("Target or connection name; omit only when exactly one exists"),
        after: z.number().optional().describe("Return only entries with seq greater than this"),
      },
    },
    async ({ interface: iface, target, after }) => {
      let captured: unknown;
      if (iface === "http") {
        captured = await instance.http.read({ after });
      } else if (iface === "tcp") {
        captured = await instance.tcp.read({ target, after });
      } else if (iface === "ws_server") {
        if (!instance.ws.server) throw new Error("WS server interface not configured");
        captured = await instance.ws.server.read({ target, after });
      } else if (iface === "ws_client") {
        if (!instance.ws.client) throw new Error("WS client interface not configured");
        captured = await instance.ws.client.read({ name: target, after });
      } else {
        captured = await instance.unix.read({ target, after });
      }
      return {
        content: [{ type: "text" as const, text: JSON.stringify(captured, null, 2) }],
      };
    }
  );

  server.registerTool(
    "http_send",
    {
      description:
        "Send an HTTP request to the configured server (client mode). Returns { status, headers, body }.",
      inputSchema: {
        method: z.string().describe("HTTP method (GET, POST, PUT, DELETE, PATCH)"),
        path: z.string().describe("Request path (e.g., /v1/users)"),
        headers: z.record(z.string()).optional().describe("Additional request headers"),
        body: z.string().optional().describe("Request body as JSON string"),
      },
    },
    async ({ method, path, headers, body }) => {
      const res = await instance.http.send({
        method,
        path,
        headers,
        body: body ? JSON.parse(body) : undefined,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
      };
    }
  );

  server.registerTool(
    "http_fixture",
    {
      description:
        "Stage a response for the test HTTP server (server mode). The next incoming request receives this response.",
      inputSchema: {
        status: z.number().describe("HTTP status code"),
        headers: z.record(z.string()).optional().describe("Response headers"),
        body: z.string().optional().describe("Response body as JSON string"),
      },
    },
    async ({ status, headers, body }) => {
      await instance.http.fixture({
        status,
        headers,
        body: body ? JSON.parse(body) : undefined,
      });
      return {
        content: [{ type: "text" as const, text: "Response staged" }],
      };
    }
  );

  server.registerTool(
    "http_read",
    {
      description:
        "Read captured requests from the test HTTP server (server mode). Returns all requests since last read, then clears the buffer.",
      inputSchema: {},
    },
    async () => {
      const captured = await instance.http.read();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(captured, null, 2) }],
      };
    }
  );

  server.registerTool(
    "http_watch",
    {
      description:
        "Wait for an incoming HTTP request on the test server (server mode). By default waits for the next request to arrive (requests captured earlier are not replayed); pass `after` to replay from a cursor (first request with seq greater than `after`). Blocks until one arrives or the timeout passes.",
      inputSchema: {
        timeout_ms: z.number().optional().describe("Timeout in milliseconds (default 30000)"),
        after: z
          .number()
          .optional()
          .describe("Replay cursor: only yield requests with seq greater than this"),
      },
    },
    async ({ timeout_ms, after }) => {
      const iterator = instance.http.watch({ timeout_ms, after })[Symbol.asyncIterator]();
      try {
        const result = await iterator.next();
        if (result.done) {
          return {
            content: [{ type: "text" as const, text: "Watch ended" }],
          };
        }
        const captured: CapturedHttpEntry = result.value.entry;
        return {
          content: [{ type: "text" as const, text: JSON.stringify(captured, null, 2) }],
        };
      } finally {
        await iterator.return?.();
      }
    }
  );

  server.registerTool(
    "http_reset",
    {
      description: "Clear captured requests and reset staged response on the test HTTP server.",
      inputSchema: {},
    },
    async () => {
      await instance.http.reset();
      return {
        content: [{ type: "text" as const, text: "HTTP state reset" }],
      };
    }
  );

  server.registerTool(
    "sql_fixture",
    {
      description:
        "Materialize a database table: drop existing table, recreate with inferred schema, insert provided rows. Empty rows drops table only. Schema inferred from first row: string->TEXT, number->REAL/INTEGER, boolean->INTEGER.",
      inputSchema: {
        table: z.string().describe("Table name"),
        rows: z.string().describe("JSON array of row objects"),
      },
    },
    async ({ table, rows: rowsStr }) => {
      const rows = JSON.parse(rowsStr);
      await instance.sql.fixture({ table, rows });
      return {
        content: [
          {
            type: "text" as const,
            text: `Table "${table}" materialized with ${rows.length} rows`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "sql_read",
    {
      description:
        "Read rows from a table. Where is an object mapping column to value (not raw SQL). Returns array of row objects.",
      inputSchema: {
        table: z.string().describe("Table name"),
        where: z.string().optional().describe('JSON object for WHERE conditions, e.g. {"name": "Alice"}'),
        order_by: z.string().optional().describe("Column name to order by"),
        limit: z.number().optional().describe("Max rows to return"),
      },
    },
    async ({ table, where: whereStr, order_by, limit }) => {
      const rows = await instance.sql.read({
        table,
        where: whereStr ? JSON.parse(whereStr) : undefined,
        order_by,
        limit,
      });
      return {
        content: [{ type: "text" as const, text: JSON.stringify(rows, null, 2) }],
      };
    }
  );

  server.registerTool(
    "sql_clear",
    {
      description:
        "Delete rows from tables. With table name, clears that table. With all: true, clears all tables. Without params, clears only seeded tables.",
      inputSchema: {
        table: z.string().optional().describe("Table name to clear"),
        all: z.boolean().optional().describe("Clear all tables when true"),
      },
    },
    async ({ table, all }) => {
      await instance.sql.clear({ table, all });
      return {
        content: [
          {
            type: "text" as const,
            text: table
              ? `Table "${table}" cleared`
              : all
                ? "All tables cleared"
                : "Seeded tables cleared",
          },
        ],
      };
    }
  );

  server.registerTool(
    "fs_fixture",
    {
      description:
        "Write content to a file relative to configured root. Creates parent directories.",
      inputSchema: {
        path: z.string().describe("File path relative to root"),
        content: z.string().describe("File content to write"),
      },
    },
    async ({ path, content }) => {
      await instance.fs.fixture({ path, content });
      return {
        content: [{ type: "text" as const, text: `Written to ${path}` }],
      };
    }
  );

  server.registerTool(
    "fs_read",
    {
      description: "Read file content relative to configured root. Returns file content as string.",
      inputSchema: {
        path: z.string().describe("File path relative to root"),
      },
    },
    async ({ path }) => {
      const content = await instance.fs.read({ path });
      return {
        content: [{ type: "text" as const, text: content }],
      };
    }
  );

  server.registerTool(
    "fs_watch",
    {
      description:
        "Watch a file for content changes. Blocks until the file content differs from current. Returns new content.",
      inputSchema: {
        path: z.string().describe("File path relative to root"),
        timeout_ms: z.number().optional().describe("Timeout in milliseconds (default 5000)"),
      },
    },
    async ({ path, timeout_ms }) => {
      const content = await instance.fs.watch({ path, timeout_ms });
      return {
        content: [{ type: "text" as const, text: content }],
      };
    }
  );

  server.registerTool(
    "fs_reset",
    {
      description:
        "Delete a specific file/directory, or wipe everything under configured root.",
      inputSchema: {
        path: z.string().optional().describe("File or directory to delete. Omit to wipe root."),
      },
    },
    async ({ path }) => {
      await instance.fs.reset(path ? { path } : undefined);
      return {
        content: [
          {
            type: "text" as const,
            text: path ? `Deleted ${path}` : "Root wiped",
          },
        ],
      };
    }
  );

  server.registerTool(
    "tcp_send",
    {
      description:
        "Send base64-encoded bytes to all connected clients on a TCP target.",
      inputSchema: {
        target: z.string().describe("TCP target name from config"),
        data: z.string().describe("Base64-encoded bytes to send"),
      },
    },
    async ({ target, data }) => {
      await instance.tcp.send({ target, data });
      return {
        content: [
          {
            type: "text" as const,
            text: `Sent ${Buffer.from(data, "base64").length} bytes to ${target}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "tcp_watch",
    {
      description:
        "Wait for incoming data on a TCP `target`. By default waits for the next chunk to arrive (chunks captured earlier are not replayed); pass `after` to replay from a cursor. Blocks until data arrives or the timeout passes.",
      inputSchema: {
        target: z.string().describe("TCP target name from config"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Timeout in milliseconds (default 30000)"),
        after: z
          .number()
          .optional()
          .describe("Replay cursor: only yield chunks with seq greater than this"),
      },
    },
    async ({ target, timeout_ms, after }) => {
      const iterator = instance.tcp.watch({ target, timeout_ms, after })[Symbol.asyncIterator]();
      try {
        const result = await iterator.next();
        if (result.done) {
          return {
            content: [{ type: "text" as const, text: "Watch ended" }],
          };
        }
        const captured: CapturedTcpData = result.value.entry;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(captured, null, 2) },
          ],
        };
      } finally {
        await iterator.return?.();
      }
    }
  );

  server.registerTool(
    "ws_server_send",
    {
      description:
        "Send a message to all connected WebSocket clients on a server target. Use binary: true to send base64-encoded bytes as a binary frame.",
      inputSchema: {
        target: z.string().describe("WS server target name from config"),
        data: z.string().describe("Message content (text) or base64-encoded bytes (if binary)"),
        binary: z.boolean().optional().describe("Send as binary frame (data is base64)"),
      },
    },
    async ({ target, data, binary }) => {
      if (!instance.ws.server) throw new Error("WS server interface not configured");
      await instance.ws.server.send({ target, data, binary });
      return {
        content: [
          {
            type: "text" as const,
            text: binary
              ? `Sent ${Buffer.from(data, "base64").length} bytes to ${target}`
              : `Sent text message to ${target}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "ws_server_watch",
    {
      description:
        "Wait for an incoming WebSocket message on a server `target`. By default waits for the next message to arrive (messages captured earlier are not replayed); pass `after` to replay from a cursor. Blocks until data arrives or the timeout passes.",
      inputSchema: {
        target: z.string().describe("WS server target name from config"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Timeout in milliseconds (default 30000)"),
        after: z
          .number()
          .optional()
          .describe("Replay cursor: only yield messages with seq greater than this"),
      },
    },
    async ({ target, timeout_ms, after }) => {
      if (!instance.ws.server) throw new Error("WS server interface not configured");
      const iterator = instance.ws.server.watch({ target, timeout_ms, after })[Symbol.asyncIterator]();
      try {
        const result = await iterator.next();
        if (result.done) {
          return {
            content: [{ type: "text" as const, text: "Watch ended" }],
          };
        }
        const captured: CapturedWsMessage = result.value.entry;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(captured, null, 2) },
          ],
        };
      } finally {
        await iterator.return?.();
      }
    }
  );

  server.registerTool(
    "ws_server_reset",
    {
      description: "Clear buffered WebSocket messages for a server target.",
      inputSchema: {
        target: z.string().describe("WS server target name from config"),
      },
    },
    async ({ target }) => {
      if (!instance.ws.server) throw new Error("WS server interface not configured");
      await instance.ws.server.reset({ target });
      return {
        content: [
          {
            type: "text" as const,
            text: `WS server buffer cleared for ${target}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "ws_client_send",
    {
      description:
        "Send a message over an open WebSocket client connection. Use binary: true to send base64-encoded bytes as a binary frame.",
      inputSchema: {
        name: z.string().describe("Name of an open WebSocket client connection"),
        data: z.string().describe("Message content (text) or base64-encoded bytes (if binary)"),
        binary: z.boolean().optional().describe("Send as binary frame (data is base64)"),
      },
    },
    async ({ name, data, binary }) => {
      if (!instance.ws.client) throw new Error("WS client interface not configured");
      const handle = await resolveWsClientHandle(name);
      await instance.ws.client.send(handle, data, binary);
      return {
        content: [
          {
            type: "text" as const,
            text: binary
              ? `Sent ${Buffer.from(data, "base64").length} bytes over ${name}`
              : `Sent text message over ${name}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "ws_client_watch",
    {
      description:
        "Wait for a WebSocket message on an open client connection. By default waits for the next message to arrive (messages captured earlier are not replayed); pass `after` to replay from a cursor. Blocks until data arrives or the timeout passes.",
      inputSchema: {
        name: z.string().describe("Name of an open WebSocket client connection"),
        timeout_ms: z
          .number()
          .optional()
          .describe("Timeout in milliseconds (default 30000)"),
        after: z
          .number()
          .optional()
          .describe("Replay cursor: only yield messages with seq greater than this"),
      },
    },
    async ({ name, timeout_ms, after }) => {
      if (!instance.ws.client) throw new Error("WS client interface not configured");
      const handle = await resolveWsClientHandle(name);
      const iterator = instance.ws.client.watch(handle, timeout_ms, after)[Symbol.asyncIterator]();
      try {
        const result = await iterator.next();
        if (result.done) {
          return {
            content: [{ type: "text" as const, text: "Watch ended" }],
          };
        }
        const captured: CapturedWsMessage = result.value;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(captured, null, 2) },
          ],
        };
      } finally {
        await iterator.return?.();
      }
    }
  );

  server.registerTool(
    "unix_send",
    {
      description:
        "Connect to a Unix socket, send data, and receive the response. Path can be specified directly or uses the configured client path.",
      inputSchema: {
        data: z.string().describe("Data to send (string or base64 bytes)"),
        path: z.string().optional().describe("Unix socket path (uses configured client path if omitted)"),
        timeout_ms: z.number().optional().describe("Timeout in milliseconds (default 30000)"),
      },
    },
    async ({ data, path, timeout_ms }) => {
      const socketPath = path ?? currentConfig.interfaces?.unix?.client?.path;
      if (!socketPath) {
        throw new Error("unix_send: no socket path given and no unix client configured");
      }
      const handle = await instance.unix.connect({ path: socketPath, timeout_ms });
      try {
        const result = await instance.unix.send(handle, data);
        return {
          content: [
            {
              type: "text" as const,
              text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
            },
          ],
        };
      } finally {
        instance.unix.disconnect(handle);
      }
    }
  );

  server.registerTool(
    "unix_watch",
    {
      description:
        "Wait for incoming data on a Unix socket server `target`. By default waits for the next datagram to arrive (datagrams captured earlier are not replayed); pass `after` to replay from a cursor. Blocks until data arrives or the timeout passes.",
      inputSchema: {
        target: z.string().describe("Unix server target name from config"),
        timeout_ms: z.number().optional().describe("Timeout in milliseconds (default 30000)"),
        after: z
          .number()
          .optional()
          .describe("Replay cursor: only yield datagrams with seq greater than this"),
      },
    },
    async ({ target, timeout_ms, after }) => {
      const iterator = instance.unix.watch({ target, timeout_ms, after })[Symbol.asyncIterator]();
      try {
        const result = await iterator.next();
        if (result.done) {
          return {
            content: [{ type: "text" as const, text: "Watch ended" }],
          };
        }
        const captured: CapturedUnixData = result.value.entry;
        return {
          content: [
            { type: "text" as const, text: JSON.stringify(captured, null, 2) },
          ],
        };
      } finally {
        await iterator.return?.();
      }
    }
  );

  server.registerTool(
    "launch",
    {
      description:
        "Launch the program under test as an argv array (no shell). Waits for readiness when given: {\"port\":N} TCP connect, {\"endpoint\":{\"port\":N,\"path\":\"/health\"}} one HTTP request (method default GET, success any 2xx unless \"status\"), or {\"log\":\"text\"} captured output contains it. Past the deadline the program is stopped and this fails with its output and, if it ended, its exit status. The program runs until the stop tool or instance close; ws client config entries sharing its name become connectable by name.",
      inputSchema: {
        cmd: z.array(z.string()).describe("Program argv; runs without a shell"),
        name: z.string().optional().describe("Registry name (generated when omitted)"),
        cwd: z.string().optional().describe("Working directory"),
        env: z.record(z.string()).optional().describe("Extra environment variables merged over the server's environment"),
        ready: z
          .string()
          .optional()
          .describe('JSON readiness spec: {"port":8080} | {"endpoint":{"port":8080,"path":"/health"}} | {"log":"listening on"}'),
        timeout_ms: z
          .number()
          .optional()
          .describe("Readiness deadline in ms (default 10000)"),
        grace_ms: z
          .number()
          .optional()
          .describe("SIGTERM grace before SIGKILL on stop (default 5000)"),
      },
    },
    async ({ cmd, name, cwd, env, ready, timeout_ms, grace_ms }) => {
      const program = await instance.launch({
        cmd,
        name,
        cwd,
        env,
        ready: ready ? (JSON.parse(ready) as ReadySpec) : undefined,
        timeout_ms,
        grace_ms,
      });
      launchedPrograms.set(program.name ?? "", program);
      return {
        content: [{ type: "text" as const, text: `Launched ${program.name}` }],
      };
    }
  );

  server.registerTool(
    "stop",
    {
      description:
        "Stop a program started with the launch tool: one SIGTERM, then SIGKILL after the grace period. Returns the exit status. A ws client connection auto-opened under the program's name is disconnected.",
      inputSchema: {
        name: z.string().describe("Program name from the launch tool"),
      },
    },
    async ({ name }) => {
      const program = launchedPrograms.get(name);
      if (!program) throw new Error(`unknown program ${name}`);
      const status = await program.stop();
      launchedPrograms.delete(name);
      const handle = wsClientHandles.get(name);
      if (handle) {
        wsClientHandles.delete(name);
        instance.ws.client?.disconnect(handle);
      }
      return {
        content: [
          {
            type: "text" as const,
            text: `Stopped ${name} (code ${status.code}, signal ${status.signal})`,
          },
        ],
      };
    }
  );

  server.registerTool(
    "proof_begin",
    {
      description: "Start a new proof record entry for a test.",
      inputSchema: {
        test_name: z.string().describe("Full test name including describe block"),
      },
    },
    async ({ test_name }) => {
      instance.proof.begin(test_name);
      return {
        content: [{ type: "text" as const, text: `Record started: ${test_name}` }],
      };
    }
  );

  server.registerTool(
    "proof_end",
    {
      description: "End the current proof record entry.",
      inputSchema: {},
    },
    async () => {
      instance.proof.end();
      return {
        content: [{ type: "text" as const, text: "Record ended" }],
      };
    }
  );

  server.registerTool(
    "proof_save",
    {
      description: "Generate proof records markdown report and write to configured output path.",
      inputSchema: {},
    },
    async () => {
      instance.proof.save();
      return {
        content: [{ type: "text" as const, text: "Proof records written" }],
      };
    }
  );

  server.registerTool(
    "render_diagram",
    {
      description:
        "Render an ASCII architecture diagram showing an app surrounded by its probe interfaces. Call this before writing E2E test files and embed the result as a block comment at the top of each test file.",
      inputSchema: {
        app: z.string().describe("App name shown in the center box"),
        inbound: z
          .array(z.string())
          .describe("Inbound external interfaces (left side, arrows point into app)"),
        outbound: z
          .array(z.string())
          .describe("Outbound external interfaces (right side, arrows point into app)"),
        internal: z
          .array(z.string())
          .optional()
          .describe("Internal-facing interfaces below the box (DB, queue, filesystem, etc.)"),
      },
    },
    async ({ app, inbound, outbound, internal }) => {
      const diagram = renderDiagram({ app, inbound, outbound, internal });
      return {
        content: [{ type: "text" as const, text: diagram }],
      };
    }
  );

  return server;
}

/**
 * @description Start the probes MCP server on stdio (or a caller-supplied
 * transport, for tests). Creates the shared probes instance from config and
 * closes it when the connection ends, stopping every launched program.
 */
export async function startMcpServer(config: ProbesConfig, transport?: Transport): Promise<void> {
  const instance = await probes(config);
  const server = createMcpServer(instance, config);
  server.server.onclose = () => {
    void instance.close().catch(() => {});
  };
  await server.connect(transport ?? new StdioServerTransport());
}
