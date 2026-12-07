import { createServer, type Socket } from "node:net";
import type { TcpTargetConfig, CapturedTcpData } from "./types";
import type { RecordBuffer } from "./record";
import { resolveHandshake } from "./handshakes/index.js";
import {
  CaptureLog,
  requireTarget,
  type CaptureEntry,
  type CaptureRead,
} from "../capture";

/**
 * @description The TCP interface's actions: broadcast send to a target and
 * the capture log's read/watch over received chunks.
 */
export interface TcpActions {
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
  close: () => void;
}

interface TargetState {
  name: string;
  server: ReturnType<typeof createServer>;
  sockets: Set<Socket>;
  log: CaptureLog<CapturedTcpData>;
}

/**
 * @description Create TCP interface for mocking TCP servers.
 * Each target listens on a configured port and appends every incoming chunk
 * to its capture log: read and watch never consume, and one proof record is
 * made per captured chunk.
 */
export function createTcpInterface(
  targets: TcpTargetConfig[],
  record?: RecordBuffer,
  captureLimit = 10_000
): TcpActions {
  const targetMap = new Map<string, TargetState>();
  const logs = new Map<string, CaptureLog<CapturedTcpData>>();

  for (const targetConfig of targets) {
    const server = createServer();
    const log = new CaptureLog<CapturedTcpData>(captureLimit);
    const state: TargetState = {
      name: targetConfig.name,
      server,
      sockets: new Set(),
      log,
    };

    server.on("connection", async (socket: Socket) => {
      state.sockets.add(socket);

      const handshakeName = targetConfig.handshake ?? "raw";
      const handshakeMod = resolveHandshake(handshakeName);
      if (handshakeMod) {
        try {
          await handshakeMod.handle(socket);
        } catch {
          socket.destroy();
          state.sockets.delete(socket);
          return;
        }
      }

      socket.on("data", (raw: Buffer) => {
        const captured: CapturedTcpData = {
          data: raw.toString("base64"),
          timestamp: Date.now(),
          remote: `${socket.remoteAddress}:${socket.remotePort}`,
        };

        state.log.append(captured);

        record?.push({
          kind: "recv",
          time: new Date().toISOString(),
          source: "tcp:data",
          data: {
            target: state.name,
            remote: captured.remote,
            data: Buffer.from(captured.data, "base64").toString("utf8"),
          },
        });
      });

      socket.on("close", () => {
        state.sockets.delete(socket);
      });

      if (targetConfig.idle_timeout_ms) {
        socket.setTimeout(targetConfig.idle_timeout_ms);
        socket.on("timeout", () => {
          socket.destroy();
        });
      }
    });

    server.listen(targetConfig.port, "127.0.0.1");
    targetMap.set(targetConfig.name, state);
    logs.set(targetConfig.name, log);
  }

  return {
    async send({ target, data }) {
      const state = targetMap.get(target);
      if (!state) throw new Error(`TCP target not found: ${target}`);
      const buf = Buffer.from(data, "base64");
      for (const socket of state.sockets) {
        socket.write(buf);
      }
    },

    async read(params?: { target?: string; after?: number }) {
      const log = requireTarget(logs, params?.target, "tcp");
      return log.read(params?.after);
    },

    watch(params?: {
      target?: string;
      timeout_ms?: number;
      after?: number;
    }): AsyncIterable<CaptureEntry<CapturedTcpData>> {
      const log = requireTarget(logs, params?.target, "tcp");
      return log.watch(params?.after, params?.timeout_ms);
    },

    close() {
      for (const state of targetMap.values()) {
        for (const socket of state.sockets) {
          socket.destroy();
        }
        state.server.close();
      }
      targetMap.clear();
    },
  };
}
