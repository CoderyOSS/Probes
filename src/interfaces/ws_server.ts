import type { WsServerTargetConfig, CapturedWsMessage } from "./types";
import type { RecordBuffer } from "./record";
import {
  CaptureLog,
  requireTarget,
  type CaptureEntry,
  type CaptureRead,
} from "../capture";

/**
 * @description The WebSocket server mock's actions: broadcast send to a
 * target and the capture log's read/watch/reset over received messages.
 */
export interface WsServerActions {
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
  close: () => void;
}

interface TargetState {
  name: string;
  server: ReturnType<typeof Bun.serve>;
  sockets: Set<any>;
  log: CaptureLog<CapturedWsMessage>;
}

/**
 * @description Create WebSocket server interface for mocking WebSocket servers.
 * Each target listens on a configured port and appends every incoming message
 * to its capture log: read and watch never consume, and one proof record is
 * made per captured message.
 */
export function createWsServerInterface(
  targets: WsServerTargetConfig[],
  record?: RecordBuffer,
  captureLimit = 10_000
): WsServerActions {
  const targetMap = new Map<string, TargetState>();
  const logs = new Map<string, CaptureLog<CapturedWsMessage>>();

  for (const targetConfig of targets) {
    const log = new CaptureLog<CapturedWsMessage>(captureLimit);
    const state: TargetState = {
      name: targetConfig.name,
      server: null as any,
      sockets: new Set(),
      log,
    };

    const server = Bun.serve({
      port: targetConfig.port,
      fetch(req, server) {
        const success = server.upgrade(req);
        if (!success) {
          return new Response("Upgrade Required", { status: 426 });
        }
        return undefined as any;
      },
      websocket: {
        open(ws: any) {
          state.sockets.add(ws);
          if (targetConfig.idle_timeout_ms) {
            (ws as any).timeout(targetConfig.idle_timeout_ms / 1000);
          }
        },
        message(ws: any, message: string | ArrayBuffer) {
          const isBinary = typeof message !== "string";
          const captured: CapturedWsMessage = {
            data: isBinary ? "" : (message as string),
            ...(isBinary ? { data_base64: Buffer.from(message as unknown as ArrayBuffer).toString("base64") } : {}),
            timestamp: Date.now(),
            remote: (ws as any).remoteAddress as string,
            type: isBinary ? "binary" : "text",
          };

          state.log.append(captured);

          record?.push({
            kind: "recv",
            time: new Date().toISOString(),
            source: "ws:message",
            data: {
              target: state.name,
              remote: captured.remote,
              type: captured.type,
              data: captured.type === "text" ? captured.data : captured.data_base64,
            },
          });
        },
        close(ws: any) {
          state.sockets.delete(ws);
        },
      } as any,
    });

    state.server = server;
    targetMap.set(targetConfig.name, state);
    logs.set(targetConfig.name, log);
  }

  return {
    async send({ target, data, binary }) {
      const state = targetMap.get(target);
      if (!state) throw new Error(`WS target not found: ${target}`);
      if (state.sockets.size === 0) return;

      for (const ws of state.sockets) {
        if (binary) {
          const buf = Buffer.from(data, "base64");
          ws.send(buf);
        } else {
          ws.send(data);
        }
      }
    },

    async read(params?: { target?: string; after?: number }) {
      const log = requireTarget(logs, params?.target, "ws.server");
      return log.read(params?.after);
    },

    watch({
      target,
      timeout_ms,
      after,
    }): AsyncIterable<CaptureEntry<CapturedWsMessage>> {
      const log = requireTarget(logs, target, "ws.server");
      return log.watch(after, timeout_ms);
    },

    async reset({ target }) {
      const log = requireTarget(logs, target, "ws.server");
      log.reset();
    },

    close() {
      for (const state of targetMap.values()) {
        for (const ws of state.sockets) {
          ws.close();
        }
        state.server.stop();
      }
      targetMap.clear();
    },
  };
}
