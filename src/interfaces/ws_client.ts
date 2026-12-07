import type { WsClientTargetConfig, CapturedWsMessage, WsConnectionHandle } from "./types";
import type { RecordBuffer } from "./record";
import { randomUUID } from "node:crypto";
import {
  CaptureLog,
  requireTarget,
  type CaptureRead,
} from "../capture";

/**
 * @description The WebSocket client interface's actions: explicit connect to
 * a handle, send/watch/disconnect by handle, and read/reset by connection
 * name over the connection's capture log.
 */
export interface WsClientActions {
	connect: (params: { name: string; url: string }) => Promise<WsConnectionHandle>;
	disconnect: (handle: WsConnectionHandle) => void;
	send: (handle: WsConnectionHandle, data: string | unknown, binary?: boolean) => Promise<void>;
	read: (params?: { name?: string; after?: number }) => Promise<CaptureRead<CapturedWsMessage>>;
	watch: (handle: WsConnectionHandle, timeout_ms?: number, after?: number) => AsyncIterable<CapturedWsMessage>;
	reset: (params: { name: string }) => Promise<void>;
	close: () => void;
}

interface ConnectionState {
	id: string;
	name: string;
	url: string;
	ws: WebSocket | null;
	connected: boolean;
}

/**
 * @description Create WebSocket client interface for explicit connection management.
 * Use connect() to establish connections, returns handle for send/watch operations.
 * Every received message is appended to the connection's capture log: read and
 * watch never consume, and one proof record is made per captured message. A
 * connection's log stays readable after disconnect, until the interface closes.
 */
export async function createWsClientInterface(
	_targets: WsClientTargetConfig[],
	record?: RecordBuffer,
	captureLimit = 10_000
): Promise<WsClientActions> {
	const connections = new Map<string, ConnectionState>();
	const logs = new Map<string, CaptureLog<CapturedWsMessage>>();

	async function connect({ name, url }: { name: string; url: string }): Promise<WsConnectionHandle> {
		const id = randomUUID();

		return new Promise((resolve, reject) => {
			const state: ConnectionState = {
				id,
				name,
				url,
				ws: null,
				connected: false,
			};

			let log = logs.get(name);
			if (!log) {
				log = new CaptureLog<CapturedWsMessage>(captureLimit);
				logs.set(name, log);
			}

			const ws = new WebSocket(url);

			ws.addEventListener("open", () => {
				state.connected = true;
				state.ws = ws;
				const handle: WsConnectionHandle = { _tag: "ws-client", id, name };
				connections.set(id, state);
				resolve(handle);
			});

			ws.addEventListener("message", (event: MessageEvent) => {
				const message = event.data;
				const isBinary = typeof message !== "string";
				const captured: CapturedWsMessage = {
					data: isBinary ? "" : (message as string),
					...(isBinary ? { data_base64: Buffer.from(message as unknown as ArrayBuffer).toString("base64") } : {}),
					timestamp: Date.now(),
					remote: url,
					type: isBinary ? "binary" : "text",
				};

				log!.append(captured);

				record?.push({
					kind: "recv",
					time: new Date().toISOString(),
					source: "ws.client:message",
					data: {
						connection: state.name,
						remote: captured.remote,
						type: captured.type,
						data: captured.type === "text" ? captured.data : captured.data_base64,
					},
				});
			});

			ws.addEventListener("close", () => {
				state.connected = false;
				if (state.ws === ws) state.ws = null;
			});

			ws.addEventListener("error", () => {
				state.connected = false;
				if (!state.ws) {
					reject(new Error(`WS client connection failed: ${url}`));
				}
			});
		});
	}

	function disconnect(handle: WsConnectionHandle): void {
		const state = connections.get(handle.id);
		if (state && state.ws) {
			state.ws.close();
			state.ws = null;
			state.connected = false;
		}
	}

	async function send(handle: WsConnectionHandle, data: string | unknown, binary = false): Promise<void> {
		const state = connections.get(handle.id);
		if (!state) throw new Error(`WS connection not found: ${handle.id}`);
		if (!state.connected || !state.ws) throw new Error(`WS connection not established: ${handle.name}`);

		if (typeof data === "object" && data !== null && !binary) {
			state.ws.send(JSON.stringify(data));
		} else if (binary) {
			const buf = Buffer.from(String(data), "base64");
			state.ws.send(buf);
		} else {
			state.ws.send(String(data));
		}
	}

	function openLogs(): Map<string, CaptureLog<CapturedWsMessage>> {
		const open = new Map<string, CaptureLog<CapturedWsMessage>>();
		for (const state of connections.values()) {
			if (state.connected) {
				const log = logs.get(state.name);
				if (log) open.set(state.name, log);
			}
		}
		return open;
	}

	async function read(params?: { name?: string; after?: number }): Promise<CaptureRead<CapturedWsMessage>> {
		const pool = params?.name === undefined ? openLogs() : logs;
		const log = requireTarget(pool, params?.name, "ws.client");
		return log.read(params?.after);
	}

	function watch(handle: WsConnectionHandle, timeout_ms = 30000, after?: number): AsyncIterable<CapturedWsMessage> {
		const state = connections.get(handle.id);
		if (!state) throw new Error(`WS connection not found: ${handle.id}`);
		const log = logs.get(state.name);
		if (!log) throw new Error(`WS connection not found: ${handle.name}`);

		const inner = log.watch(after, timeout_ms)[Symbol.asyncIterator]();
		return {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						const result = await inner.next();
						if (result.done) {
							return { value: undefined as unknown as CapturedWsMessage, done: true };
						}
						return { value: result.value.entry, done: false };
					},
					async return() {
						await inner.return?.();
						return { value: undefined, done: true as const };
					},
				};
			},
		};
	}

	async function reset({ name }: { name: string }): Promise<void> {
		const log = requireTarget(logs, name, "ws.client");
		log.reset();
	}

	function close(): void {
		for (const state of connections.values()) {
			if (state.ws) {
				state.ws.close();
			}
		}
		connections.clear();
		logs.clear();
	}

	return {
		connect,
		disconnect,
		send,
		read,
		watch,
		reset,
		close,
	};
}
