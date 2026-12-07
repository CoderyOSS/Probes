import { validateConfig, loadConfig, findConfigFile } from "./config";
import { createSqlInterface, type SqlActions } from "./interfaces/sql";
import { createHttpInterface, type HttpActions } from "./interfaces/http";
import { createFsInterface, type FsActions } from "./interfaces/fs";
import { createTcpInterface, type TcpActions } from "./interfaces/tcp";
import { createWsServerInterface, type WsServerActions } from "./interfaces/ws_server";
import { createWsClientInterface, type WsClientActions } from "./interfaces/ws_client";
import { createUnixInterface, type UnixActions } from "./interfaces/unix";
import { createRecordInterface, type RecordActions, type RecordBuffer } from "./interfaces/record";
import { createLauncher, pidRecorder, recoverPids, type Launcher } from "./launcher";
import type { ProbesConfig, ProbesInstance, LaunchOptions, LaunchedProgram } from "./interfaces/types";
import { dirname } from "node:path";

let _instance: ProbesInstanceImpl | null = null;
let _initPromise: Promise<void> | null = null;

/**
 * @description Options for a probes instance: the directory the config was
 * loaded from, where the pid file is kept when pid recording is on.
 */
export interface ProbesInstanceOptions {
  configDir?: string;
}

/**
 * @description The concrete instance behind both entry points: wires the
 * configured interfaces, the proof recorder and the launcher, tears only
 * changed interfaces down on configure, and stops every started program on
 * close.
 */
export class ProbesInstanceImpl implements ProbesInstance {
  private config: ProbesConfig;
  private configDir?: string;
  private sqlImpl?: SqlActions & { close: () => void };
  private httpImpl?: (HttpActions & { close: () => void }) & { use: <In, Out>(adapter: Partial<ProbesInstance["http"]>) => ProbesInstance["http"] };
  private fsImpl?: FsActions & { close: () => void };
  private tcpImpl?: TcpActions;
  private wsServerImpl?: WsServerActions;
  private wsClientImpl?: WsClientActions;
  private unixImpl?: UnixActions & { use: <In, Out>(adapter: Partial<UnixActions<In, Out>>) => UnixActions<In, Out> };
  private proofImpl?: RecordActions;
  private launcherImpl?: Launcher;
  private closed = false;

  constructor(config: ProbesConfig, options: ProbesInstanceOptions = {}) {
    this.config = config;
    this.configDir = options.configDir;
  }

  async init() {
    this.proofImpl = createRecordInterface(this.config.proof);
    const recordBuf = this.proofImpl.buffer;
    const captureLimit = this.config.interfaces?.capture_limit;
    this.launcherImpl = createLauncher(
      recordBuf,
      this.configDir ? pidRecorder(this.configDir) : undefined
    );

    const ifaces = this.config.interfaces;
    if (ifaces) {
      if (ifaces.sql) {
        this.sqlImpl = createSqlInterface(ifaces.sql, recordBuf);
      }
      if (ifaces.http) {
        this.httpImpl = createHttpInterface(ifaces.http, recordBuf, captureLimit) as any;
      }
      if (ifaces.fs) {
        this.fsImpl = createFsInterface(ifaces.fs, recordBuf);
      }
      if (ifaces.tcp) {
        this.tcpImpl = createTcpInterface(ifaces.tcp, recordBuf, captureLimit);
      }
      if (ifaces.ws?.server) {
        this.wsServerImpl = createWsServerInterface(ifaces.ws.server, recordBuf, captureLimit);
      }
      if (ifaces.ws?.client) {
        this.wsClientImpl = await createWsClientInterface(ifaces.ws.client, recordBuf, captureLimit);
      }
      if (ifaces.unix) {
        this.unixImpl = createUnixInterface(ifaces.unix, recordBuf, captureLimit) as any;
      }
    }
  }

  get http(): ProbesInstance["http"] {
    if (!this.httpImpl) throw new Error("HTTP interface not configured");
    return {
      send: (p) => this.httpImpl!.send(p),
      fixture: (p) => this.httpImpl!.fixture(p),
      read: (p) => this.httpImpl!.read(p),
      watch: (p) => this.httpImpl!.watch(p),
      reset: () => this.httpImpl!.reset(),
      use: (adapter) => this.httpImpl!.use(adapter),
    };
  }

  get sql(): ProbesInstance["sql"] {
    if (!this.sqlImpl) throw new Error("SQL interface not configured");
    return {
      fixture: (p) => this.sqlImpl!.fixture(p),
      read: (p) => this.sqlImpl!.read(p),
      clear: (p) => this.sqlImpl!.clear(p),
    };
  }

  get fs(): ProbesInstance["fs"] {
    if (!this.fsImpl) throw new Error("FS interface not configured");
    return {
      fixture: (p) => this.fsImpl!.fixture(p),
      read: (p) => this.fsImpl!.read(p),
      watch: (p) => this.fsImpl!.watch(p),
      reset: (p) => this.fsImpl!.reset(p),
    };
  }

  get tcp(): ProbesInstance["tcp"] {
    if (!this.tcpImpl) throw new Error("TCP interface not configured");
    return {
      send: (p) => this.tcpImpl!.send(p),
      read: (p) => this.tcpImpl!.read(p),
      watch: (p) => this.tcpImpl!.watch(p),
    };
  }

  get ws(): ProbesInstance["ws"] {
    if (!this.wsServerImpl && !this.wsClientImpl) throw new Error("WS interface not configured");
    return {
      client: this.wsClientImpl ? {
        connect: (p) => this.wsClientImpl!.connect(p),
        disconnect: (h) => this.wsClientImpl!.disconnect(h),
        send: (h, d, b?) => this.wsClientImpl!.send(h, d, b),
        read: (p) => this.wsClientImpl!.read(p),
        watch: (h, t?, a?) => this.wsClientImpl!.watch(h, t, a),
        reset: (p) => this.wsClientImpl!.reset(p),
      } : undefined,
      server: this.wsServerImpl ? {
        send: (p) => this.wsServerImpl!.send(p),
        read: (p) => this.wsServerImpl!.read(p),
        watch: (p) => this.wsServerImpl!.watch(p),
        reset: (p) => this.wsServerImpl!.reset(p),
      } : undefined,
    };
  }

  get unix(): ProbesInstance["unix"] {
    if (!this.unixImpl) throw new Error("Unix interface not configured");
    return {
      connect: (p) => this.unixImpl!.connect(p),
      disconnect: (h) => this.unixImpl!.disconnect(h),
      send: (h, d) => this.unixImpl!.send(h, d),
      read: (p) => this.unixImpl!.read(p),
      watch: (p) => this.unixImpl!.watch(p),
      reset: (p) => this.unixImpl!.reset(p),
    };
  }

  get proof(): ProbesInstance["proof"] {
    if (!this.proofImpl) throw new Error("Proof not initialized");
    return {
      begin: (name) => this.proofImpl!.begin(name),
      end: () => this.proofImpl!.end(),
      save: () => this.proofImpl!.save(),
    };
  }

  async launch(options: LaunchOptions): Promise<LaunchedProgram> {
    if (!this.launcherImpl) throw new Error("launcher not initialized");
    return this.launcherImpl.launch(options);
  }

  async configure(partial: Partial<ProbesConfig>): Promise<ProbesConfig> {
    const merged: ProbesConfig = {
      ...this.config,
      ...partial,
      proof: { ...this.config.proof, ...partial.proof } as ProbesConfig["proof"],
      interfaces: {
        ...this.config.interfaces,
        ...partial.interfaces,
      } as ProbesConfig["interfaces"],
    };

    const validated = validateConfig(merged);
    const recordBuf = this.proofImpl?.buffer;
    const captureLimit = validated.interfaces?.capture_limit;

    const ifaces = validated.interfaces;
    if (partial.interfaces?.sql) {
      this.sqlImpl?.close();
      this.sqlImpl = createSqlInterface(ifaces!.sql!, recordBuf);
    }
    if (partial.interfaces?.http) {
      this.httpImpl?.close();
      this.httpImpl = createHttpInterface(ifaces!.http!, recordBuf, captureLimit) as any;
    }
    if (partial.interfaces?.fs) {
      this.fsImpl?.close();
      this.fsImpl = createFsInterface(ifaces!.fs!, recordBuf);
    }
    if (partial.interfaces?.tcp) {
      this.tcpImpl?.close();
      this.tcpImpl = createTcpInterface(ifaces!.tcp!, recordBuf, captureLimit);
    }
    if (partial.interfaces?.ws?.server) {
      this.wsServerImpl?.close();
      this.wsServerImpl = createWsServerInterface(ifaces!.ws!.server!, recordBuf, captureLimit);
    }
    if (partial.interfaces?.ws?.client) {
      this.wsClientImpl?.close();
      this.wsClientImpl = await createWsClientInterface(ifaces!.ws!.client!, recordBuf, captureLimit);
    }
    if (partial.interfaces?.unix) {
      this.unixImpl?.close();
      this.unixImpl = createUnixInterface(ifaces!.unix!, recordBuf, captureLimit) as any;
    }

    this.config = validated;
    return { ...validated };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.launcherImpl?.stopAll();
    this.launcherImpl = undefined;
    this.sqlImpl?.close();
    this.httpImpl?.close();
    this.fsImpl?.close();
    this.tcpImpl?.close();
    this.wsServerImpl?.close();
    this.wsClientImpl?.close();
    this.unixImpl?.close();
    this.sqlImpl = undefined;
    this.httpImpl = undefined;
    this.fsImpl = undefined;
    this.tcpImpl = undefined;
    this.wsServerImpl = undefined;
    this.wsClientImpl = undefined;
    this.unixImpl = undefined;
    this.proofImpl = undefined;
  }
}

async function autoInit(): Promise<void> {
  const configPath = findConfigFile(process.cwd());
  if (!configPath) return;

  let config: ProbesConfig;
  try {
    config = loadConfig(configPath);
  } catch (e) {
    console.warn(`probes: failed to load ${configPath}: ${(e as Error).message}`);
    return;
  }

  const configDir = dirname(configPath);

  await recoverPids(configDir);

  const instance = new ProbesInstanceImpl(config, { configDir });
  await instance.init();
  _instance = instance;

  const programs = config.launcher ?? [];
  for (const program of programs) {
    await instance.launch({ ...program });
  }

  const saveAndCleanup = () => {
    if (!_instance) return;
    try {
      _instance.proof.save();
    } catch {}
    void _instance.close().catch(() => {});
  };
  process.on("exit", saveAndCleanup);
  process.on("beforeExit", saveAndCleanup);
}

/**
 * @description Global lazy proxy for the Probes E2E testing framework.
 * Auto-discovers probes.yml from current directory upward, auto-initializes,
 * and auto-saves proof records on process exit. Use this in all test files.
 */
export const p: ProbesInstance = new Proxy({} as ProbesInstance, {
  get(_target, key) {
    if (!_instance) {
      throw new Error(
        "probes: no session active. Ensure probes.yml is in a parent directory " +
        "and the test runner imports probes before running tests."
      );
    }
    return (_instance as any)[key];
  },
});

if (typeof Bun !== "undefined" && !process.env.PROBES_SKIP_AUTOINIT) {
  await autoInit();
}

export { loadConfig, findConfigFile } from "./config";

/**
 * @description Re-export of the public config and instance types.
 */
export type { ProbesConfig, ProbesInstance } from "./interfaces/types";

/**
 * @description Test-only factory for creating isolated ProbesInstances.
 * Creates an instance WITHOUT auto-save — you MUST call `.proof.save()` manually.
 * NOT for use in production test suites — use the `p` export instead.
 * @internal
 */
export async function probes(config: Partial<ProbesConfig>): Promise<ProbesInstance> {
	const validated = validateConfig(config);
	const instance = new ProbesInstanceImpl(validated);
	await instance.init();
	return instance;
}
