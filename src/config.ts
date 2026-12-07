import { readFileSync, existsSync } from "node:fs";
import { extname, resolve, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { ProbesConfig } from "./interfaces/types";

const ReadySpecSchema = z.union([
  z.object({ port: z.number().int().min(1).max(65535) }),
  z.object({
    endpoint: z.object({
      port: z.number().int().min(1).max(65535),
      method: z.string().optional(),
      path: z.string(),
      status: z.number().int().optional(),
    }),
  }),
  z.object({ log: z.string() }),
]);

const LauncherProgramSchema = z.object({
  name: z.string().optional(),
  cmd: z.array(z.string()),
  cwd: z.string().optional(),
  env: z.record(z.string()).optional(),
  ready: ReadySpecSchema.optional(),
  timeout_ms: z.number().int().positive().optional(),
  grace_ms: z.number().int().positive().optional(),
});

const LauncherSchema = z.array(LauncherProgramSchema);

const REMOVED_LAUNCHER_FIELDS: [string, string][] = [
  ["command", "launcher.command was removed — use launcher: [{ cmd: [...] }]"],
  ["ready_socket", "launcher.ready_socket was removed — set ready on a launcher program"],
  ["ready_after_ms", "launcher.ready_after_ms was removed — set ready on a launcher program"],
  ["poll_interval_ms", "launcher.poll_interval_ms was removed — readiness polling is automatic"],
  ["poll_timeout_ms", "launcher.poll_timeout_ms was removed — use timeout_ms on a launcher program"],
];

function removedLauncherMessages(input: unknown): string[] {
  if (typeof input !== "object" || input === null) return [];
  const launcher = (input as { launcher?: unknown }).launcher;
  const entries = Array.isArray(launcher) ? launcher : [launcher];
  const found = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const keys = Object.keys(entry);
    for (const [field, message] of REMOVED_LAUNCHER_FIELDS) {
      if (keys.includes(field)) found.add(message);
    }
  }
  return [...found];
}

const REMOVED_INTERFACES_FIELDS: [string, string][] = [
  [
    "record",
    "interfaces.record was removed — proof records are configured with the top-level proof block",
  ],
];

function removedInterfacesMessages(input: unknown): string[] {
  if (typeof input !== "object" || input === null) return [];
  const interfaces = (input as { interfaces?: unknown }).interfaces;
  if (typeof interfaces !== "object" || interfaces === null) return [];
  const keys = Object.keys(interfaces);
  return REMOVED_INTERFACES_FIELDS
    .filter(([field]) => keys.includes(field))
    .map(([, message]) => message);
}

const ProofSchema = z.object({
  output: z.string().default("proof-records.md"),
  title: z.string().optional(),
});

const HttpClientSchema = z.object({
  base_url: z.string().url(),
  headers: z.record(z.string()).optional(),
  timeout_ms: z.number().int().positive().optional(),
});

const HttpServerSchema = z.object({
  port: z.number().int().min(1).max(65535),
  idle_timeout_ms: z.number().int().positive().optional(),
});

const HttpSchema = z.object({
  client: HttpClientSchema.optional(),
  server: HttpServerSchema.optional(),
});

const SqlSchema = z.object({
  path: z
    .string()
    .min(1)
    .refine((p) => !p.includes(".."), "Path traversal not allowed"),
  reset_on_start: z.boolean().optional(),
  server_port: z.number().int().min(1).max(65535).optional(),
  schema_file: z.string().optional(),
});

const FsSchema = z.object({
  root: z
    .string()
    .min(1)
    .refine((p) => !p.includes(".."), "Path traversal not allowed"),
  reset_on_start: z.boolean().optional(),
});

const TcpTargetSchema = z.object({
  name: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  handshake: z.string().optional(),
  idle_timeout_ms: z.number().int().positive().optional(),
});

const TcpSchema = z.array(TcpTargetSchema).min(1).refine(
  (targets) => {
    const names = targets.map((t) => t.name);
    return new Set(names).size === names.length;
  },
  { message: "TCP target names must be unique" }
);

const WsServerTargetSchema = z.object({
  name: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  idle_timeout_ms: z.number().int().positive().optional(),
});

const WsServerSchema = z.array(WsServerTargetSchema).min(1).refine(
  (targets) => {
    const names = targets.map((t) => t.name);
    return new Set(names).size === names.length;
  },
  { message: "WS server target names must be unique" }
);

const WsClientTargetSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
});

const WsClientSchema = z.array(WsClientTargetSchema).min(1).refine(
  (targets) => {
    const names = targets.map((t) => t.name);
    return new Set(names).size === names.length;
  },
  { message: "WS client target names must be unique" }
);

const WsSchema = z.object({
  client: WsClientSchema.optional(),
  server: WsServerSchema.optional(),
});

const UnixClientSchema = z.object({
  path: z.string().min(1),
  timeout_ms: z.number().int().positive().optional(),
});

const UnixServerTargetSchema = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  idle_timeout_ms: z.number().int().positive().optional(),
});

const UnixServerSchema = z.array(UnixServerTargetSchema).min(1).refine(
  (targets) => {
    const names = targets.map((t) => t.name);
    return new Set(names).size === names.length;
  },
  { message: "Unix server target names must be unique" }
);

const UnixSchema = z.object({
  client: UnixClientSchema.optional(),
  server: UnixServerSchema.optional(),
});

const InterfacesSchema = z.object({
  http: HttpSchema.optional(),
  sql: SqlSchema.optional(),
  fs: FsSchema.optional(),
  tcp: TcpSchema.optional(),
  ws: WsSchema.optional(),
  unix: UnixSchema.optional(),
  capture_limit: z.number().int().positive().optional(),
});

const ProbesConfigSchema = z.object({
  launcher: LauncherSchema.optional(),
  proof: ProofSchema.default({ output: "proof-records.md" }),
  interfaces: InterfacesSchema.optional(),
}).strict();

/**
 * @description Load and validate a probes config file from disk.
 * Supports .yml, .yaml, and .json formats. Throws on validation errors.
 */
export function loadConfig(filePath: string): ProbesConfig {
  const ext = extname(filePath).toLowerCase();
  if (ext !== ".yml" && ext !== ".yaml" && ext !== ".json") {
    throw new Error(
      `Unsupported config file extension: ${ext}. Use .yml, .yaml, or .json`
    );
  }

  const raw = readFileSync(filePath, "utf8");
  const parsed = ext === ".json" ? JSON.parse(raw) : parseYaml(raw);
  return validateConfig(parsed);
}

/**
 * @description Validate a parsed config object against the Probes schema.
 * Use this when you have an in-memory config object rather than a file.
 */
export function validateConfig(input: unknown): ProbesConfig {
  const removed = [...removedLauncherMessages(input), ...removedInterfacesMessages(input)];
  if (removed.length > 0) {
    throw new Error(removed.join("; "));
  }
  return ProbesConfigSchema.parse(input) as ProbesConfig;
}

/**
 * @description Search upward from startDir for probes.yml, probes.yaml, or probes.json.
 * Checks up to 20 parent directories. Returns null if no config found.
 */
export function findConfigFile(startDir: string): string | null {
  const names = ["probes.yml", "probes.yaml", "probes.json"];
  let dir = resolve(startDir);

  for (let i = 0; i < 20; i++) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}
