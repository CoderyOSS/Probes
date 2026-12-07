import type { CaptureEntry, CaptureRead } from "../capture";

export interface LauncherConfig {
  command: string;
  ready_socket?: string;
  poll_interval_ms?: number;
  poll_timeout_ms?: number;
  ready_after_ms?: number;
}

export interface ProofConfig {
  output: string;
  title?: string;
}

export interface InterfacesConfig {
  http?: HttpConfig;
  sql?: SqlConfig;
  fs?: FsConfig;
  tcp?: TcpConfig;
  ws?: WsConfig;
  unix?: UnixConfig;
  record?: RecordConfig;
}

export interface HttpClientConfig {
  base_url: string;
  headers?: Record<string, string>;
  timeout_ms?: number;
}

export interface HttpServerConfig {
  port: number;
  idle_timeout_ms?: number;
}

export interface HttpConfig {
  client?: HttpClientConfig;
  server?: HttpServerConfig;
}

export interface SqlConfig {
  path: string;
  reset_on_start?: boolean;
  server_port?: number;
  schema_file?: string;
}

export interface FsConfig {
  root: string;
  reset_on_start?: boolean;
}

export interface TcpTargetConfig {
  name: string;
  port: number;
  handshake?: string;
  idle_timeout_ms?: number;
}

export type TcpConfig = TcpTargetConfig[];

export interface WsServerTargetConfig {
  name: string;
  port: number;
  idle_timeout_ms?: number;
}

export type WsServerConfig = WsServerTargetConfig[];

export interface WsClientTargetConfig {
  name: string;
  url: string;
}

export type WsClientConfig = WsClientTargetConfig[];

export interface WsConfig {
  client?: WsClientConfig;
  server?: WsServerConfig;
}

export interface UnixClientConfig {
  path: string;
  timeout_ms?: number;
}

export interface UnixServerTargetConfig {
  name: string;
  path: string;
  idle_timeout_ms?: number;
}

export type UnixServerConfig = UnixServerTargetConfig[];

export interface UnixConfig {
  client?: UnixClientConfig;
  server?: UnixServerConfig;
}

export interface RecordConfig {
  output_path: string;
  title?: string;
}

export type RecordEvent =
  | { kind: "send"; time: string; interface: string; action: string; path?: string; data?: string }
  | { kind: "response"; time: string; interface: string; raw?: string; parsed?: unknown }
  | { kind: "recv"; time: string; source: string; data: unknown };

export interface CapturedWsMessage {
  data: string;
  data_base64?: string;
  timestamp: number;
  remote: string;
  type: "text" | "binary";
}

export interface CapturedTcpData {
  data: string;
  timestamp: number;
  remote: string;
}

export interface CapturedUnixData {
  data: string;
  timestamp: number;
  peer_path?: string;
}

export interface UnixConnectionHandle {
  _tag: "unix-client";
  id: string;
  path: string;
}

export interface WsConnectionHandle {
  _tag: "ws-client";
  id: string;
  name: string;
}

export interface ProbesConfig {
  launcher?: LauncherConfig;
  proof: ProofConfig;
  interfaces?: InterfacesConfig;
}

/**
 * @description How `launch` decides a program is ready: a successful TCP
 * connect to 127.0.0.1, one HTTP request (method default GET; success any
 * 2xx unless `status` says otherwise), or the captured output containing
 * text.
 */
export type ReadySpec =
  | { port: number }
  | { endpoint: { port: number; method?: string; path: string; status?: number } }
  | { log: string };

/**
 * @description One program under test: argv run without a shell, optional
 * working directory and extra environment, one readiness probe, the
 * readiness deadline (default 10 000) and the SIGTERM grace on stop
 * (default 5 000), and the registry name (generated when omitted).
 */
export interface LaunchOptions {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  ready?: ReadySpec;
  timeout_ms?: number;
  grace_ms?: number;
  name?: string;
}

/**
 * @description A program the instance started: its registry name, its
 * captured output so far (both streams, arrival order, up to 1 MiB), a
 * promise of its exit status, and an escalated stop.
 */
export interface LaunchedProgram {
  readonly name?: string;
  output(): string;
  exited: Promise<{ code: number | null; signal: string | null }>;
  stop(): Promise<{ code: number | null; signal: string | null }>;
}

export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
  timestamp: number;
}

export interface CapturedHttpEntry extends CapturedRequest {
  url: string;
  query: Record<string, string>;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface UnixActions<In = string, Out = string> {
  connect: (params: { path: string; timeout_ms?: number }) => Promise<UnixConnectionHandle>;
  disconnect: (handle: UnixConnectionHandle) => void;
  send: (handle: UnixConnectionHandle, data: In | unknown) => Promise<Out | unknown>;
  read: (params?: { target?: string; after?: number }) => Promise<CaptureRead<CapturedUnixData>>;
  watch: (params: { target: string; timeout_ms?: number; after?: number }) => AsyncIterable<CaptureEntry<CapturedUnixData>>;
  reset: (params: { target: string }) => Promise<void>;
  close: () => void;
}

export interface ProbesInstance {
  http: {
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
    watch: (params?: { after?: number; timeout_ms?: number }) => AsyncIterable<CaptureEntry<CapturedHttpEntry>>;
    reset: () => Promise<void>;
    use: <In, Out>(adapter: Partial<ProbesInstance["http"]>) => ProbesInstance["http"];
  };
  sql: {
    fixture: (params: { file: string } | { file: string; force_schema: boolean }
      | { table: string; rows: Record<string, unknown>[] }
      | { table: string; rows: Record<string, unknown>[]; force_schema: boolean }
    ) => Promise<void>;
    read: (params: {
      table: string;
      where?: Record<string, unknown>;
      order_by?: string;
      limit?: number;
    }) => Promise<Record<string, unknown>[]>;
    clear: (params?: { table?: string; all?: boolean }) => Promise<void>;
  };
  fs: {
    fixture: (params: { path: string; content: string }) => Promise<void>;
    read: (params: { path: string }) => Promise<string>;
    watch: (params: { path: string; timeout_ms?: number }) => Promise<string>;
    reset: (params?: { path?: string }) => Promise<void>;
  };
  tcp: {
    send: (params: { target: string; data: string }) => Promise<void>;
    read: (params?: {
      target?: string;
      after?: number;
    }) => Promise<CaptureRead<CapturedTcpData>>;
    watch: (params: {
      target: string;
      timeout_ms?: number;
      after?: number;
    }) => AsyncIterable<CaptureEntry<CapturedTcpData>>;
  };
  ws: {
    client?: {
      connect: (params: { name: string; url: string }) => Promise<WsConnectionHandle>;
      disconnect: (handle: WsConnectionHandle) => void;
      send: (handle: WsConnectionHandle, data: string | unknown, binary?: boolean) => Promise<void>;
      read: (params?: {
        name?: string;
        after?: number;
      }) => Promise<CaptureRead<CapturedWsMessage>>;
      watch: (handle: WsConnectionHandle, timeout_ms?: number) => AsyncIterable<CapturedWsMessage>;
      reset: (params: { name: string }) => Promise<void>;
    };
    server?: {
      send: (params: { target: string; data: string; binary?: boolean }) => Promise<void>;
      read: (params?: {
        target?: string;
        after?: number;
      }) => Promise<CaptureRead<CapturedWsMessage>>;
      watch: (params: {
        target: string;
        timeout_ms?: number;
        after?: number;
      }) => AsyncIterable<CaptureEntry<CapturedWsMessage>>;
      reset: (params: { target: string }) => Promise<void>;
    };
  };
  unix: {
    connect: (params: { path: string; timeout_ms?: number }) => Promise<UnixConnectionHandle>;
    disconnect: (handle: UnixConnectionHandle) => void;
    send: (handle: UnixConnectionHandle, data: string | unknown) => Promise<string | unknown>;
    read: (params?: { target?: string; after?: number }) => Promise<CaptureRead<CapturedUnixData>>;
    watch: (params: { target: string; timeout_ms?: number; after?: number }) => AsyncIterable<CaptureEntry<CapturedUnixData>>;
    reset: (params: { target: string }) => Promise<void>;
  };
  proof: {
    begin: (name: string) => void;
    end: () => void;
    save: () => void;
  };
  launch: (options: LaunchOptions) => Promise<LaunchedProgram>;
  configure: (partial: Partial<ProbesConfig>) => Promise<ProbesConfig>;
  close: () => Promise<void>;
}
