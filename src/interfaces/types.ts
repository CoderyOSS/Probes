import type { CaptureEntry, CaptureRead } from "../capture";

/**
 * @description Launcher section of the config: the programs to start at init,
 * in order, each described by LaunchOptions.
 */
export type LauncherConfig = LaunchOptions[];

/**
 * @description Proof records config: the markdown output path and the
 * document title. This top-level `proof` block is the only record config —
 * `interfaces.record` was removed.
 */
export interface ProofConfig {
  output: string;
  title?: string;
}

/**
 * @description The interfaces a config may declare. Every interface omitted
 * here stays unavailable: its accessor on the instance throws until one is
 * configured.
 */
export interface InterfacesConfig {
  http?: HttpConfig;
  sql?: SqlConfig;
  fs?: FsConfig;
  tcp?: TcpConfig;
  ws?: WsConfig;
  unix?: UnixConfig;
  capture_limit?: number;
}

/**
 * @description HTTP client config: the base URL requests are sent to, default
 * headers merged into every request, and the per-request timeout.
 */
export interface HttpClientConfig {
  base_url: string;
  headers?: Record<string, string>;
  timeout_ms?: number;
}

/**
 * @description HTTP server mock config: the port it listens on and the idle
 * time after which an open connection is dropped.
 */
export interface HttpServerConfig {
  port: number;
  idle_timeout_ms?: number;
}

/**
 * @description HTTP interface config: an optional client (enables send) and
 * an optional server mock (enables fixture, read, watch, reset).
 */
export interface HttpConfig {
  client?: HttpClientConfig;
  server?: HttpServerConfig;
}

/**
 * @description SQLite interface config: the database file path, whether the
 * database is wiped at init, an optional HTTP query endpoint port, and an
 * optional SQL schema file executed at init.
 */
export interface SqlConfig {
  path: string;
  reset_on_start?: boolean;
  server_port?: number;
  schema_file?: string;
}

/**
 * @description Filesystem sandbox config: the root directory every operation
 * is confined to, and whether the root is wiped at init.
 */
export interface FsConfig {
  root: string;
  reset_on_start?: boolean;
}

/**
 * @description One TCP mock target: its name (the `target` of send/read/
 * watch), the port it listens on, an optional protocol handshake, and the
 * idle timeout for connected sockets.
 */
export interface TcpTargetConfig {
  name: string;
  port: number;
  handshake?: string;
  idle_timeout_ms?: number;
}

/**
 * @description TCP interface config: at least one target, names unique.
 */
export type TcpConfig = TcpTargetConfig[];

/**
 * @description One WebSocket server mock target: its name (the `target` of
 * send/read/watch/reset), the port it listens on, and the idle timeout for
 * connected clients.
 */
export interface WsServerTargetConfig {
  name: string;
  port: number;
  idle_timeout_ms?: number;
}

/**
 * @description WebSocket server config: at least one target, names unique.
 */
export type WsServerConfig = WsServerTargetConfig[];

/**
 * @description One WebSocket client declaration: its name (used to connect,
 * read and reset by name) and the URL to connect to.
 */
export interface WsClientTargetConfig {
  name: string;
  url: string;
}

/**
 * @description WebSocket client config: at least one entry, names unique.
 */
export type WsClientConfig = WsClientTargetConfig[];

/**
 * @description WebSocket interface config: optional client declarations
 * (connectable by name) and optional server mock targets.
 */
export interface WsConfig {
  client?: WsClientConfig;
  server?: WsServerConfig;
}

/**
 * @description Unix client config: the socket path connect() uses when given
 * none, and the connect timeout.
 */
export interface UnixClientConfig {
  path: string;
  timeout_ms?: number;
}

/**
 * @description One Unix server mock target: its name (the `target` of read/
 * watch/reset) and the socket path it binds.
 */
export interface UnixServerTargetConfig {
  name: string;
  path: string;
  idle_timeout_ms?: number;
}

/**
 * @description Unix server config: at least one target, names unique.
 */
export type UnixServerConfig = UnixServerTargetConfig[];

/**
 * @description Unix interface config: an optional client default path and an
 * optional list of server mock targets.
 */
export interface UnixConfig {
  client?: UnixClientConfig;
  server?: UnixServerConfig;
}

/**
 * @description One proof event. `send` is a probes-initiated action,
 * `response` a reply received by probes, `recv` data a probes mock captured
 * from the application under test.
 */
export type RecordEvent =
  | { kind: "send"; time: string; interface: string; action: string; path?: string; data?: string }
  | { kind: "response"; time: string; interface: string; raw?: string; parsed?: unknown }
  | { kind: "recv"; time: string; source: string; data: unknown };

/**
 * @description One WebSocket message as captured: the text payload, its
 * base64 form for binary frames, the arrival time, the remote peer and the
 * frame type.
 */
export interface CapturedWsMessage {
  data: string;
  data_base64?: string;
  timestamp: number;
  remote: string;
  type: "text" | "binary";
}

/**
 * @description One TCP chunk as captured: the bytes base64-encoded, the
 * arrival time and the remote peer.
 */
export interface CapturedTcpData {
  data: string;
  timestamp: number;
  remote: string;
}

/**
 * @description One Unix datagram as captured: the bytes base64-encoded and
 * the sending peer's socket path when known.
 */
export interface CapturedUnixData {
  data: string;
  timestamp: number;
  peer_path?: string;
}

/**
 * @description Opaque token for an open Unix socket client connection:
 * connect returns it, send/disconnect take it. Treat it as a token only.
 */
export interface UnixConnectionHandle {
  _tag: "unix-client";
  id: string;
  path: string;
}

/**
 * @description Opaque token for an open WebSocket client connection:
 * connect returns it, send/watch/disconnect take it. Treat it as a token
 * only.
 */
export interface WsConnectionHandle {
  _tag: "ws-client";
  id: string;
  name: string;
}

/**
 * @description The whole probes config: launcher programs, the proof records
 * block, and the interfaces to provision. Validated by src/config.ts before
 * an instance is built.
 */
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

/**
 * @description One HTTP request the test server captured: method, path,
 * headers, raw body and the arrival time.
 */
export interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
  timestamp: number;
}

/**
 * @description A captured request with the URL and parsed query the server
 * saw — what read and watch yield on the HTTP interface.
 */
export interface CapturedHttpEntry extends CapturedRequest {
  url: string;
  query: Record<string, string>;
}

/**
 * @description The response send() received: status code, headers and the
 * parsed body when it was JSON, the raw text otherwise.
 */
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * @description The Unix interface's actions: client connect/send/disconnect
 * over handles, and the server mock's log-backed read/watch/reset.
 */
export interface UnixActions<In = string, Out = string> {
  connect: (params: { path: string; timeout_ms?: number }) => Promise<UnixConnectionHandle>;
  disconnect: (handle: UnixConnectionHandle) => void;
  send: (handle: UnixConnectionHandle, data: In | unknown) => Promise<Out | unknown>;
  read: (params?: { target?: string; after?: number }) => Promise<CaptureRead<CapturedUnixData>>;
  watch: (params?: { target?: string; timeout_ms?: number; after?: number }) => AsyncIterable<CaptureEntry<CapturedUnixData>>;
  reset: (params: { target: string }) => Promise<void>;
  close: () => void;
}

/**
 * @description The public surface of a probes instance: one accessor per
 * configured interface (each throws until that interface is configured),
 * the proof recorder, the launcher, and the lifecycle methods configure()
 * and close().
 */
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
    watch: (params?: {
      target?: string;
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
      watch: (handle: WsConnectionHandle, timeout_ms?: number, after?: number) => AsyncIterable<CapturedWsMessage>;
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
    watch: (params?: { target?: string; timeout_ms?: number; after?: number }) => AsyncIterable<CaptureEntry<CapturedUnixData>>;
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
