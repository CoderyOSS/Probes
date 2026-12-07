import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { probes } from "../src/lib";
import { createMcpServer, TOOL_ARGS } from "../src/server";
import type { ProbesConfig, ProbesInstance } from "../src/interfaces/types";

const HTTP_PORT = 29101;
const TCP_PORT = 29102;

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

function resultText(result: { content?: Array<{ type: string; text?: string }> }): string {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "probes-server-test-"));
  const config: ProbesConfig = {
    proof: { output: join(tmpDir, "proof.md") },
    interfaces: {
      http: { server: { port: HTTP_PORT } },
      tcp: [{ name: "test_tcp", port: TCP_PORT }],
      ws: { client: [{ name: "refusing", url: "ws://127.0.0.1:9" }] },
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
});
