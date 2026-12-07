import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { validateConfig } from "../src/config";
import { probes } from "../src/lib";
import { createMcpServer } from "../src/server";
import type { ProbesConfig, ProbesInstance } from "../src/interfaces/types";

const HTTP_PORT = 47921;
const TCP_PORT = 47922;
const WS_PORT = 47923;
const RUN_TIMEOUT_MS = 15_000;

const readmePath = join(import.meta.dir, "..", "README.md");
const repoRoot = resolve(import.meta.dir, "..");

function fencedBlocks(md: string, lang: string): string[] {
  const re = new RegExp("```" + lang + "\\r?\\n([\\s\\S]*?)```", "g");
  return [...md.matchAll(re)].map((m) => m[1]);
}

function calledPaths(md: string): string[] {
  const found = new Set<string>();
  for (const match of md.matchAll(/\bp\d*(?:\.[A-Za-z_]\w*[?!]?)+\s*\(/g)) {
    const token = match[0].replace(/\s*\($/, "").replace(/[?!]/g, "");
    const segments = token.split(".");
    if (!/^p\d*$/.test(segments[0])) continue;
    found.add(segments.slice(1).join("."));
  }
  return [...found];
}

function hasFunctionPath(instance: ProbesInstance, path: string): boolean {
  let cursor: unknown = instance;
  const segments = path.split(".");
  for (let i = 0; i < segments.length; i++) {
    if (cursor === null || typeof cursor !== "object") return false;
    const value = (cursor as Record<string, unknown>)[segments[i]];
    if (i === segments.length - 1) return typeof value === "function";
    cursor = value;
  }
  return false;
}

function sectionAfter(md: string, heading: string): string {
  const start = md.indexOf(heading);
  if (start === -1) return "";
  const rest = md.slice(start + heading.length);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

function toolTableNames(md: string): string[] {
  const section = sectionAfter(md, "## MCP Server");
  const names: string[] = [];
  for (const line of section.split("\n")) {
    if (!line.trimStart().startsWith("|")) continue;
    const cell = line.split("|").map((c) => c.trim()).find((c) => c.startsWith("`"));
    if (cell === undefined) continue;
    const name = cell.match(/`([a-z_]+)`/);
    if (name) names.push(name[1]);
  }
  return names;
}

const readme = readFileSync(readmePath, "utf8");

let tmpDir: string;
let instance: ProbesInstance;
let client: Client;

beforeAll(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), "probes-readme-test-"));
  const config: ProbesConfig = {
    proof: { output: join(tmpDir, "proof.md") },
    interfaces: {
      http: {
        client: { base_url: `http://127.0.0.1:${HTTP_PORT}` },
        server: { port: HTTP_PORT },
      },
      sql: { path: join(tmpDir, "test.db") },
      fs: { root: join(tmpDir, "fs-root") },
      tcp: [{ name: "readme_tcp", port: TCP_PORT }],
      ws: {
        client: [{ name: "readme_ws", url: "ws://127.0.0.1:9" }],
        server: [{ name: "readme_ws_server", port: WS_PORT }],
      },
      unix: {
        client: { path: join(tmpDir, "client.sock") },
        server: [{ name: "readme_unix", path: join(tmpDir, "server.sock") }],
      },
    },
  };
  instance = await probes(config);
  const server = createMcpServer(instance, config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "readme-test-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  await instance.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("README guard", () => {
  it("records the Bun version it was tested on", () => {
    expect(readme).toMatch(/Bun \d+\.\d+\.\d+/);
  });

  it("names only methods that exist on a real instance", () => {
    const paths = calledPaths(readme);
    expect(paths.length).toBeGreaterThan(0);
    const missing = paths.filter((path) => !hasFunctionPath(instance, path));
    expect(missing).toEqual([]);
  });

  it("documents exactly the tools the server registers", async () => {
    const tools = await client.listTools();
    const registered = tools.tools.map((t) => t.name).sort();
    const documented = [...new Set(toolTableNames(readme))].sort();
    expect(documented).toEqual(registered);
  });

  it("shows a first config that passes validateConfig", () => {
    const blocks = fencedBlocks(readme, "yaml");
    expect(blocks.length).toBeGreaterThan(0);
    expect(() => validateConfig(parseYaml(blocks[0]))).not.toThrow();
  });

  it("runs the first example verbatim", async () => {
    const yamlBlocks = fencedBlocks(readme, "yaml");
    const tsBlocks = fencedBlocks(readme, "ts");
    expect(yamlBlocks.length).toBeGreaterThan(0);
    expect(tsBlocks.length).toBeGreaterThan(0);

    const dir = mkdtempSync(join(repoRoot, ".readme-doctest-"));
    try {
      writeFileSync(join(dir, "probes.yml"), yamlBlocks[0]);
      writeFileSync(join(dir, "example.ts"), tsBlocks[0]);
      mkdirSync(join(dir, "node_modules", "@codery"), { recursive: true });
      symlinkSync(repoRoot, join(dir, "node_modules", "@codery", "probes"), "dir");

      const proc = Bun.spawn({
        cmd: ["bun", "run", "example.ts"],
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => proc.kill("SIGKILL"), RUN_TIMEOUT_MS);
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      clearTimeout(timer);
      expect(exitCode).toBe(0);
      expect(stdout + stderr).not.toContain("error:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
