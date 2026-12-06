import { describe, test, expect, beforeAll } from "bun:test";
import { probes } from "../src/lib";

const MOCK_WS_PORT = 19578;
let mockServer: ReturnType<typeof Bun.serve>;
let mockSocket: any;
let serverMessages: { data: any; type: string }[] = [];

describe("WS client interface", () => {
	beforeAll(() => {
		mockServer = Bun.serve({
			port: MOCK_WS_PORT,
			fetch(req, server) {
				server.upgrade(req);
				return undefined as any;
			},
			websocket: {
				open(ws) {
					mockSocket = ws;
				},
				message(ws, message) {
					serverMessages.push({
						data: message,
						type: typeof message === "string" ? "text" : "binary",
					});
				},
				close(ws) {},
			},
		});
	});

	async function makeClient() {
		return await probes({
			interfaces: {
				ws: {
					client: [{ name: "mock_server", url: `ws://127.0.0.1:${MOCK_WS_PORT}` }],
				},
			},
		});
	}

	test("connect returns handle with correct tag", async () => {
		const p = await makeClient();
		try {
			const handle = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			expect(handle._tag).toBe("ws-client");
			expect(handle.name).toBe("mock_server");
			p.ws.client!.disconnect(handle);
		} finally {
			await p.close();
		}
	});

	test("send text to server", async () => {
		const p = await makeClient();
		try {
			serverMessages = [];
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			await p.ws.client!.send(conn, "hello from probe");
			await new Promise((r) => setTimeout(r, 50));
			expect(serverMessages.length).toBe(1);
			expect(serverMessages[0].type).toBe("text");
			expect(serverMessages[0].data).toBe("hello from probe");
			p.ws.client!.disconnect(conn);
		} finally {
			await p.close();
		}
	});

	test("watch text message from server", async () => {
		const p = await makeClient();
		try {
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			const watchPromise = (async () => {
				const iter = p.ws.client!.watch(conn, 5000);
				const result = await iter[Symbol.asyncIterator]().next();
				return result.value;
			})();

			await new Promise((r) => setTimeout(r, 50));
			mockSocket.send("hello from server");

			const msg = await watchPromise;
			expect(msg.type).toBe("text");
			expect(msg.data).toBe("hello from server");
			expect(msg.timestamp).toBeGreaterThan(0);
			p.ws.client!.disconnect(conn);
		} finally {
			await p.close();
		}
	});

	test("send binary to server", async () => {
		const p = await makeClient();
		try {
			serverMessages = [];
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			const binaryData = Buffer.from([0xca, 0xfe]).toString("base64");
			await p.ws.client!.send(conn, binaryData, true);
			await new Promise((r) => setTimeout(r, 50));
			expect(serverMessages.length).toBe(1);
			expect(serverMessages[0].type).toBe("binary");
			expect(Buffer.from(serverMessages[0].data as ArrayBuffer)).toEqual(
				Buffer.from([0xca, 0xfe])
			);
			p.ws.client!.disconnect(conn);
		} finally {
			await p.close();
		}
	});

	test("watch binary message from server", async () => {
		const p = await makeClient();
		try {
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			const watchPromise = (async () => {
				const iter = p.ws.client!.watch(conn, 5000);
				const result = await iter[Symbol.asyncIterator]().next();
				return result.value;
			})();

			await new Promise((r) => setTimeout(r, 50));
			mockSocket.send(new Uint8Array([0xbe, 0xef]));

			const msg = await watchPromise;
			expect(msg.type).toBe("binary");
			expect(msg.data_base64).toBeDefined();
			expect(Buffer.from(msg.data_base64!, "base64")).toEqual(
				Buffer.from([0xbe, 0xef])
			);
			p.ws.client!.disconnect(conn);
		} finally {
			await p.close();
		}
	});

	test("send on disconnected handle throws", async () => {
		const p = await makeClient();
		try {
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			p.ws.client!.disconnect(conn);
			await expect(p.ws.client!.send(conn, "test")).rejects.toThrow(
				/not established/
			);
		} finally {
			await p.close();
		}
	});

	test("disconnect is idempotent", async () => {
		const p = await makeClient();
		try {
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			p.ws.client!.disconnect(conn);
			p.ws.client!.disconnect(conn); // Should not throw
		} finally {
			await p.close();
		}
	});

	test("send auto-encodes JSON objects", async () => {
		const p = await makeClient();
		try {
			serverMessages = [];
			const conn = await p.ws.client!.connect({
				name: "mock_server",
				url: `ws://127.0.0.1:${MOCK_WS_PORT}`,
			});
			await p.ws.client!.send(conn, { value: 42, msg: "test" });
			await new Promise((r) => setTimeout(r, 50));
			expect(serverMessages.length).toBe(1);
			expect(serverMessages[0].type).toBe("text");
			expect(JSON.parse(serverMessages[0].data)).toEqual({ value: 42, msg: "test" });
			p.ws.client!.disconnect(conn);
		} finally {
			await p.close();
		}
	});
});
