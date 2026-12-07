import type { UnixClientConfig, UnixServerConfig, UnixServerTargetConfig, CapturedUnixData, UnixConnectionHandle } from "./types";
import type { RecordBuffer } from "./record";
import type { Socket, UnixSocketListener } from "bun";
import { randomUUID } from "node:crypto";

interface TargetState {
	name: string;
	path: string;
	listener: UnixSocketListener<undefined>;
	sockets: Set<Socket<unknown>>;
	buffered: CapturedUnixData | null;
	pendingResolve: ((value: CapturedUnixData) => void) | null;
	pendingReject: ((reason: Error) => void) | null;
}

interface ClientConnection {
	id: string;
	path: string;
	socket: Socket<unknown> | null;
	pending: Map<string, {
		resolve: (value: string | unknown) => void;
		reject: (err: Error) => void;
		timer: NodeJS.Timeout;
		chunks: Buffer[];
		isJson: boolean;
	}>;
}

export interface UnixActions<In = string, Out = string> {
	connect: (params: { path: string; timeout_ms?: number }) => Promise<UnixConnectionHandle>;
	disconnect: (handle: UnixConnectionHandle) => void;
	send: (handle: UnixConnectionHandle, data: In | unknown) => Promise<Out | unknown>;
	watch: (params: { target: string; timeout_ms?: number }) => AsyncIterable<CapturedUnixData>;
	close: () => void;
}

/**
 * @description Create Unix socket interface for client and server modes.
 * Client mode uses explicit connect/handle pattern. Server mode captures incoming data.
 */
export function createUnixInterface(config: {
	client?: UnixClientConfig;
	server?: UnixServerConfig;
}, record?: RecordBuffer): UnixActions & { use: <In, Out>(factory: (raw: UnixActions) => Partial<UnixActions<In, Out>>) => UnixActions<In, Out> } {
	const targetMap = new Map<string, TargetState>();
	const clientConnections = new Map<string, ClientConnection>();

	if (config.server) {
		for (const targetConfig of config.server) {
			const { path } = targetConfig;

			try {
				const stat = require("node:fs").statSync(path);
				if (stat.isSocket()) {
					require("node:fs").unlinkSync(path);
				}
			} catch {
				// path doesn't exist, fine
			}

			const listener = Bun.listen({
				unix: path,
				socket: {
					open(socket) {
						state.sockets.add(socket);
					},
					data(socket, data) {
						const captured: CapturedUnixData = {
							data: Buffer.from(data).toString("base64"),
							timestamp: Date.now(),
							peer_path: undefined,
						};

						if (state.pendingResolve) {
							state.pendingResolve(captured);
							state.pendingResolve = null;
							state.pendingReject = null;
						} else {
							state.buffered = captured;
						}
					},
					close(socket) {
						state.sockets.delete(socket);
					},
				},
			});

			const state: TargetState = {
				name: targetConfig.name,
				path,
				listener,
				sockets: new Set(),
				buffered: null,
				pendingResolve: null,
				pendingReject: null,
			};

			targetMap.set(targetConfig.name, state);
		}
	}

	async function connect({ path, timeout_ms = 30000 }: { path: string; timeout_ms?: number }): Promise<UnixConnectionHandle> {
		const id = randomUUID();
		const connId = `unix:${id}`;

		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				clientConnections.delete(connId);
				reject(new Error(`Unix connect timeout: no connection within ${timeout_ms}ms`));
			}, timeout_ms);

			try {
				Bun.connect({
					unix: path,
					socket: {
						open(sock) {
							clearTimeout(timer);
							const handle: UnixConnectionHandle = { _tag: "unix-client", id, path };
							clientConnections.set(connId, {
								id,
								path,
								socket: sock,
								pending: new Map(),
							});
							resolve(handle);
						},
						data(_sock, incoming) {
							const conn = clientConnections.get(connId);
							if (!conn) return;
							for (const [reqId, req] of conn.pending) {
								req.chunks.push(Buffer.from(incoming));
							}
						},
						close(_sock) {
							const conn = clientConnections.get(connId);
							if (!conn) return;
							for (const req of conn.pending.values()) {
								clearTimeout(req.timer);
								const raw = Buffer.concat(req.chunks).toString().trimEnd();
								if (raw.length === 0) {
									req.reject(new Error("Unix socket closed by peer"));
								} else if (req.isJson) {
									try {
										req.resolve(JSON.parse(raw));
									} catch {
										req.resolve(raw);
									}
								} else {
									req.resolve(raw);
								}
							}
							conn.pending.clear();
							conn.socket = null;
						},
						error(_sock, err) {
							const conn = clientConnections.get(connId);
							if (!conn) return;
							for (const req of conn.pending.values()) {
								clearTimeout(req.timer);
								req.reject(new Error(`Unix socket error: ${err.message}`));
							}
							conn.pending.clear();
						},
					},
				});
			} catch (err: any) {
				clearTimeout(timer);
				reject(new Error(`Unix connect failed: ${err.message}`));
			}
		});
	}

	function disconnect(handle: UnixConnectionHandle): void {
		const connId = `unix:${handle.id}`;
		const conn = clientConnections.get(connId);
		if (conn) {
			conn.socket?.end();
			clientConnections.delete(connId);
		}
	}

	async function send(handle: UnixConnectionHandle, data: string | unknown): Promise<string | unknown> {
		const connId = `unix:${handle.id}`;
		const conn = clientConnections.get(connId);
		if (!conn || !conn.socket) {
			throw new Error("Unix connection not established or already closed");
		}
		const socket = conn.socket;

		const payload = typeof data === "object" ? JSON.stringify(data) + "\n" : String(data);
		const isJsonRequest = typeof data === "object";
		const reqId = randomUUID();

		record?.push({
			kind: "send",
			time: new Date().toISOString(),
			interface: "unix",
			action: "send",
			path: handle.path,
			data: payload.slice(0, 200),
		});

		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			const timer = setTimeout(() => {
				conn.pending.delete(reqId);
				record?.push({
					kind: "response",
					time: new Date().toISOString(),
					interface: "unix",
					raw: "timeout",
				});
				reject(new Error("Unix send timeout: no response within 30s"));
			}, 30000);

			conn.pending.set(reqId, {
				resolve: (raw: string | unknown) => {
					record?.push({
						kind: "response",
						time: new Date().toISOString(),
						interface: "unix",
						raw: String(raw).slice(0, 300),
					});
					resolve(raw);
				},
				reject,
				timer,
				chunks,
				isJson: isJsonRequest,
			});

			socket.write(Buffer.from(payload));
		});
	}

	function watch({
		target,
		timeout_ms = 30000,
	}: { target: string; timeout_ms?: number }): AsyncIterable<CapturedUnixData> {
		const state = targetMap.get(target);
		if (!state) throw new Error(`Unix target not found: ${target}`);

		return {
			[Symbol.asyncIterator]() {
				return {
					async next() {
						if (state.buffered) {
							const captured = state.buffered;
							state.buffered = null;
							return { value: captured, done: false };
						}

						return new Promise<{ value: CapturedUnixData; done: false }>(
							(resolve, reject) => {
								const timer = setTimeout(() => {
									state.pendingResolve = null;
									state.pendingReject = null;
									reject(
										new Error(
											`Watch timeout: no data received within ${timeout_ms}ms`
										)
									);
								}, timeout_ms);

								state.pendingReject = (err: Error) => {
									clearTimeout(timer);
									reject(err);
								};

								state.pendingResolve = (captured: CapturedUnixData) => {
									clearTimeout(timer);
									resolve({ value: captured, done: false });
								};
							}
						);
					},
					async return() {
						if (state.pendingReject) {
							state.pendingReject(new Error("Watch cancelled"));
							state.pendingResolve = null;
							state.pendingReject = null;
						}
						return { value: undefined, done: true as const };
					},
				};
			},
		};
	}

	function close() {
		for (const conn of clientConnections.values()) {
			try {
				conn.socket?.end();
			} catch {}
		}
		clientConnections.clear();

		for (const state of targetMap.values()) {
			for (const socket of state.sockets) {
				socket.end();
			}
			if (state.pendingReject) {
				state.pendingReject(new Error("Unix interface closed"));
			}
			state.pendingResolve = null;
			state.pendingReject = null;
			state.listener.stop();
			try {
				require("node:fs").unlinkSync(state.path);
			} catch {}
		}
		targetMap.clear();
	}

	return {
		connect,
		disconnect,
		send,
		watch,
		close,
		use<In, Out>(factory: (raw: UnixActions) => Partial<UnixActions<In, Out>>): UnixActions<In, Out> {
		const adapted = factory({ connect, disconnect, send, watch, close });
		return {
			connect: adapted.connect ?? connect,
			disconnect: adapted.disconnect ?? disconnect,
			send: adapted.send ?? ((h, d) => send(h, d as any) as any),
			watch: adapted.watch ?? watch,
			close: adapted.close ?? close,
		};
	},
	};
}
