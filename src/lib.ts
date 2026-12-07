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
      send: (...args: Parameters<HttpActions["send"]>) => this.httpImpl!.send(...args),
      fixture: (...args: Parameters<HttpActions["fixture"]>) => this.httpImpl!.fixture(...args),
      read: (...args: Parameters<HttpActions["read"]>) => this.httpImpl!.read(...args),
      watch: (...args: Parameters<HttpActions["watch"]>) => this.httpImpl!.watch(...args),
      reset: (...args: Parameters<HttpActions["reset"]>) => this.httpImpl!.reset(...args),
      use: (...args: Parameters<ProbesInstance["http"]["use"]>) => this.httpImpl!.use(...args),
    };
  }

  get sql(): ProbesInstance["sql"] {
    if (!this.sqlImpl) throw new Error("SQL interface not configured");
    return {
      fixture: (...args: Parameters<SqlActions["fixture"]>) => this.sqlImpl!.fixture(...args),
      read: (...args: Parameters<SqlActions["read"]>) => this.sqlImpl!.read(...args),
      clear: (...args: Parameters<SqlActions["clear"]>) => this.sqlImpl!.clear(...args),
    };
  }

  get fs(): ProbesInstance["fs"] {
    if (!this.fsImpl) throw new Error("FS interface not configured");
    return {
      fixture: (...args: Parameters<FsActions["fixture"]>) => this.fsImpl!.fixture(...args),
      read: (...args: Parameters<FsActions["read"]>) => this.fsImpl!.read(...args),
      watch: (...args: Parameters<FsActions["watch"]>) => this.fsImpl!.watch(...args),
      reset: (...args: Parameters<FsActions["reset"]>) => this.fsImpl!.reset(...args),
    };
  }

  get tcp(): ProbesInstance["tcp"] {
    if (!this.tcpImpl) throw new Error("TCP interface not configured");
    return {
      send: (...args: Parameters<TcpActions["send"]>) => this.tcpImpl!.send(...args),
      read: (...args: Parameters<TcpActions["read"]>) => this.tcpImpl!.read(...args),
      watch: (...args: Parameters<TcpActions["watch"]>) => this.tcpImpl!.watch(...args),
    };
  }

  get ws(): ProbesInstance["ws"] {
    if (!this.wsServerImpl && !this.wsClientImpl) throw new Error("WS interface not configured");
    return {
      client: this.wsClientImpl ? {
        connect: (...args: Parameters<WsClientActions["connect"]>) => this.wsClientImpl!.connect(...args),
        disconnect: (...args: Parameters<WsClientActions["disconnect"]>) => this.wsClientImpl!.disconnect(...args),
        send: (...args: Parameters<WsClientActions["send"]>) => this.wsClientImpl!.send(...args),
        read: (...args: Parameters<WsClientActions["read"]>) => this.wsClientImpl!.read(...args),
        watch: (...args: Parameters<WsClientActions["watch"]>) => this.wsClientImpl!.watch(...args),
        reset: (...args: Parameters<WsClientActions["reset"]>) => this.wsClientImpl!.reset(...args),
      } : undefined,
      server: this.wsServerImpl ? {
        send: (...args: Parameters<WsServerActions["send"]>) => this.wsServerImpl!.send(...args),
        read: (...args: Parameters<WsServerActions["read"]>) => this.wsServerImpl!.read(...args),
        watch: (...args: Parameters<WsServerActions["watch"]>) => this.wsServerImpl!.watch(...args),
        reset: (...args: Parameters<WsServerActions["reset"]>) => this.wsServerImpl!.reset(...args),
      } : undefined,
    };
  }

  get unix(): ProbesInstance["unix"] {
    if (!this.unixImpl) throw new Error("Unix interface not configured");
    return {
      connect: (...args: Parameters<UnixActions["connect"]>) => this.unixImpl!.connect(...args),
      disconnect: (...args: Parameters<UnixActions["disconnect"]>) => this.unixImpl!.disconnect(...args),
      send: (...args: Parameters<UnixActions["send"]>) => this.unixImpl!.send(...args),
      read: (...args: Parameters<UnixActions["read"]>) => this.unixImpl!.read(...args),
      watch: (...args: Parameters<UnixActions["watch"]>) => this.unixImpl!.watch(...args),
      reset: (...args: Parameters<UnixActions["reset"]>) => this.unixImpl!.reset(...args),
    };
  }

  get proof(): ProbesInstance["proof"] {
    if (!this.proofImpl) throw new Error("Proof not initialized");
    return {
      begin: (...args: Parameters<RecordActions["begin"]>) => this.proofImpl!.begin(...args),
      end: (...args: Parameters<RecordActions["end"]>) => this.proofImpl!.end(...args),
      save: (...args: Parameters<RecordActions["save"]>) => this.proofImpl!.save(...args),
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
