import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { probes } from "../src/lib";
import { createMcpServer, startMcpServer, TOOL_ARGS } from "../src/server";
import type { ProbesConfig, ProbesInstance } from "../src/interfaces/types";

const HTTP_PORT = 29101;
const TCP_PORT = 29102;
const WS_MOCK_PORT = 29103;

const REMOVED_TOOLS = [
  "http_put",
  "sql_put",
  "fs_put",
  "unix_send_json",
  "record_begin",
  "record_end",
  "record_write",
];

const RENAMED_TOOLS = [
  "http_fixture",
  "sql_fixture",
  "fs_fixture",
  "proof_begin",
  "proof_end",
  "proof_save",
];

const EXPECTED_CLEAN_ERRORS: Record<string, string> = {
  http_send: "HTTP client not configured",
  http_watch: "watch timeout: no entry within 10ms",
  sql_fixture: "SQL interface not configured",
  sql_read: "SQL interface not configured",
  sql_clear: "SQL interface not configured",
  fs_fixture: "FS interface not configured",
  fs_read: "FS interface not configured",
  fs_watch: "FS interface not configured",
  fs_reset: "FS interface not configured",
  tcp_watch: "watch timeout: no entry within 10ms",
  ws_server_send: "WS server interface not configured",
  ws_server_watch: "WS server interface not configured",
  ws_server_reset: "WS server interface not configured",
  ws_client_send: "unknown connection refusing",
  ws_client_watch: "unknown connection refusing",
  unix_send: "unix_send: no socket path given and no unix client configured",
  unix_watch: "Unix interface not configured",
};

let tmpDir: string;
let instance: ProbesInstance;
let client: Client;
let wsMock: ReturnType<typeof Bun.serve>;
let wsMockMessages: string[] = [];

function resultText(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "probes-server-test-"));
  wsMockMessages = [];
  wsMock = Bun.serve({
    port: WS_MOCK_PORT,
    fetch(req, server) {
      server.upgrade(req);
      return undefined as unknown as Response;
    },
    websocket: {
      open() {},
      message(_ws, message) {
        if (typeof message === "string") wsMockMessages.push(message);
      },
      close() {},
    },
  });
  const config: ProbesConfig = {
    proof: { output: join(tmpDir, "proof.md") },
    interfaces: {
      http: { server: { port: HTTP_PORT } },
      tcp: [{ name: "test_tcp", port: TCP_PORT }],
      ws: {
        client: [
          { name: "refusing", url: "ws://127.0.0.1:9" },
          { name: "prog_ws", url: `ws://127.0.0.1:${WS_MOCK_PORT}` },
        ],
      },
    },
  };

  instance = await probes(config);
  const server = createMcpServer(instance, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await instance.close();
  wsMock.stop(true);
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("mcp server tool surface", () => {
  it("does not register the removed or old tool names", async () => {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    for (const removed of REMOVED_TOOLS) {
      expect(names).not.toContain(removed);
    }
    for (const renamed of RENAMED_TOOLS) {
      expect(names).toContain(renamed);
    }
  });

  it("read rejects an unknown interface", async () => {
    const result = await client.callTool({ name: "read", arguments: { interface: "nope" } });
    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("Invalid arguments for tool read");
  });

  it("calls every registered tool with TOOL_ARGS", async () => {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names.sort()).toEqual(Object.keys(TOOL_ARGS).sort());

    for (const name of names) {
      const args = TOOL_ARGS[name] as Record<string, unknown> | undefined;
      const result = await client.callTool({ name, arguments: args });

      expect(result.isError === true || result.content !== undefined).toBe(true);
      expect(JSON.stringify(result.content)).not.toContain("not a function");

      const expectedError = EXPECTED_CLEAN_ERRORS[name];
      if (expectedError) {
        expect(result.isError).toBe(true);
        expect(resultText(result)).toContain(expectedError);
      } else {
        expect(result.isError).toBeFalsy();
      }
    }
  });

  it("every parameter a description names in backticks exists in the tool's schema", async () => {
    const tools = await client.listTools();
    const marked = tools.tools.filter((t) => /`[^`]+`/.test(t.description ?? ""));
    expect(marked.length).toBeGreaterThanOrEqual(5);

    for (const tool of tools.tools) {
      const properties =
        (tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      for (const match of (tool.description ?? "").matchAll(/`([^`]+)`/g)) {
        const param = match[1];
        if (!(param in properties)) {
          throw new Error(
            `tool ${tool.name} description mentions \`${param}\` but inputSchema.properties ` +
              `has no such key (keys: ${Object.keys(properties).join(", ") || "none"})`
          );
        }
      }
    }
  });

  it("launch and stop answer through a real instance", async () => {
    const launched = await client.callTool({
      name: "launch",
      arguments: { cmd: ["sleep", "30"], name: "tool_check" },
    });
    expect(launched.isError).toBeFalsy();
    expect(resultText(launched)).toContain("tool_check");

    const stopped = await client.callTool({ name: "stop", arguments: { name: "tool_check" } });
    expect(stopped.isError).toBeFalsy();
    expect(resultText(stopped)).toContain("tool_check");

    const again = await client.callTool({ name: "stop", arguments: { name: "tool_check" } });
    expect(again.isError).toBe(true);
    expect(resultText(again)).toContain("unknown program tool_check");
  });

  it("a ws client declared for the launched program connects by name", async () => {
    const launched = await client.callTool({
      name: "launch",
      arguments: { cmd: ["sleep", "30"], name: "prog_ws" },
    });
    expect(launched.isError).toBeFalsy();

    const sent = await client.callTool({
      name: "ws_client_send",
      arguments: { name: "prog_ws", data: "via-launch" },
    });
    expect(sent.isError).toBeFalsy();
    await new Promise((r) => setTimeout(r, 50));
    expect(wsMockMessages).toContain("via-launch");

    const stopped = await client.callTool({ name: "stop", arguments: { name: "prog_ws" } });
    expect(stopped.isError).toBeFalsy();

    const after = await client.callTool({
      name: "ws_client_send",
      arguments: { name: "prog_ws", data: "again" },
    });
    expect(after.isError).toBe(true);
    expect(resultText(after)).toContain("unknown connection prog_ws");
  });
});

function portFree(port: number): boolean {
  try {
    const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    probe.stop(true);
    return true;
  } catch {
    return false;
  }
}

async function waitPortState(port: number, free: boolean, timeout_ms: number): Promise<void> {
  const deadline = Date.now() + timeout_ms;
  while (portFree(port) !== free) {
    if (Date.now() > deadline) {
      throw new Error(`port ${port} not ${free ? "freed" : "taken"} within ${timeout_ms}ms`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("mcp server lifecycle", () => {
  it("closing the client connection closes the instance and stops its programs", async () => {
    const port = 48311;
    const config: ProbesConfig = {
      proof: { output: join(tmpDir, "proof-close.md") },
    };
    const [closeClientTransport, closeServerTransport] = InMemoryTransport.createLinkedPair();
    await startMcpServer(config, closeServerTransport);
    const closeClient = new Client({ name: "close-test-client", version: "0.0.0" });
    await closeClient.connect(closeClientTransport);

    const launched = await closeClient.callTool({
      name: "launch",
      arguments: {
        cmd: ["bun", join("tests", "fixtures", "echo_prog.ts"), String(port)],
        ready: JSON.stringify({ port }),
      },
    });
    expect(launched.isError).toBeFalsy();
    await waitPortState(port, false, 5000);

    await closeClient.close();

    await waitPortState(port, true, 5000);
  });
});
