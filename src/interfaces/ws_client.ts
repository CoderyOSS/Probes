import type { WsClientTargetConfig, CapturedWsMessage, WsConnectionHandle } from "./types";
import type { RecordBuffer } from "./record";
import { randomUUID } from "node:crypto";

export interface WsClientActions {
	connect: (params: { name: string; url: string }) => Promise<WsConnectionHandle>;
	disconnect: (handle: WsConnectionHandle) => void;
	send: (handle: WsConnectionHandle, data: string | unknown, binary?: boolean) => Promise<void>;
	watch: (handle: WsConnectionHandle, timeout_ms?: number) => AsyncIterable<CapturedWsMessage>;
	close: () => void;
}

interface ConnectionState {
	id: string;
	name: string;
	url: string;
	ws: WebSocket | null;
	connected: boolean;
	pendingResolve: ((value: CapturedWsMessage) => void) | null;
	pendingReject: ((reason: Error) => void) | null;
	buffered: CapturedWsMessage | null;
}

/**
 * @description Create WebSocket client interface for explicit connection management.
 * Use connect() to establish connections, returns handle for send/watch operations.
 */
export async function createWsClientInterface(_targets: WsClientTargetConfig[], _record?: RecordBuffer): Promise<WsClientActions> {
	const connections = new Map<string, ConnectionState>();

	async function connect({ name, url }: { name: string; url: string }): Promise<WsConnectionHandle> {
		const id = randomUUID();

		return new Promise((resolve, reject) => {
			const state: ConnectionState = {
				id,
				name,
				url,
				ws: null,
				connected: false,
				pendingResolve: null,
				pendingReject: null,
				buffered: null,
			};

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

				if (state.pendingResolve) {
					state.pendingResolve(captured);
					state.pendingResolve = null;
					state.pendingReject = null;
				} else {
					state.buffered = captured;
				}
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

	function watch(handle: WsConnectionHandle, timeout_ms = 30000): AsyncIterable<CapturedWsMessage> {
		const state = connections.get(handle.id);
		if (!state) throw new Error(`WS connection not found: ${handle.id}`);

		return {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						if (state.buffered) {
							const captured = state.buffered;
							state.buffered = null;
							return { value: captured, done: false };
						}

						return new Promise<{ value: CapturedWsMessage; done: false }>(
							(resolve, reject) => {
								const timer = setTimeout(() => {
									state.pendingResolve = null;
									state.pendingReject = null;
									reject(
										new Error(
											`Watch timeout: no message received within ${timeout_ms}ms`
										)
									);
								}, timeout_ms);

								state.pendingReject = (err: Error) => {
									clearTimeout(timer);
									reject(err);
								};

								state.pendingResolve = (captured: CapturedWsMessage) => {
									clearTimeout(timer);
									resolve({ value: captured, done: false });
								};
							}
						);
					},
					async return() {
						if (state.pendingReject) {
							state.pendingReject(new Error("Watch cancelled"));
						}
						state.pendingResolve = null;
						state.pendingReject = null;
						return { value: undefined, done: true as const };
					},
				};
			},
		};
	}

	function close(): void {
		for (const state of connections.values()) {
			if (state.ws) {
				state.ws.close();
			}
			if (state.pendingReject) {
				state.pendingReject(new Error("WS interface closed"));
			}
			state.pendingResolve = null;
			state.pendingReject = null;
		}
		connections.clear();
	}

	return {
		connect,
		disconnect,
		send,
		watch,
		close,
	};
}
