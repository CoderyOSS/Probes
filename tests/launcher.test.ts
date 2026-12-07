import { afterAll, describe, expect, test } from "bun:test";
import { createConnection, createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLauncher } from "../src/launcher";
import { createTestProbes } from "./helpers";
import type { ExitInfo, StartInfo } from "../src/launcher";
import type { RecordEvent } from "../src/interfaces/types";

const FIXTURES = join("tests", "fixtures");
const OUTPUT_BOUND = 1024 * 1024;

let tmpDir = mkdtempSync(join(tmpdir(), "probes-launcher-test-"));

afterAll(() => {
	rmSync(tmpDir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr !== null ? addr.port : 0;
			srv.close(() => (port > 0 ? resolve(port) : reject(new Error("no free port"))));
		});
		srv.once("error", reject);
	});
}

function bindable(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const srv = createServer();
		srv.once("error", () => resolve(false));
		srv.listen(port, "127.0.0.1", () => {
			srv.close(() => resolve(true));
		});
	});
}

async function makeProbes() {
	return createTestProbes({
		proof: { output: join(tmpDir, `proof-${Date.now()}-${Math.random().toString(36).slice(2)}.md`) },
	});
}

describe("launcher", () => {
	test("starts with an argument array and an env var", async () => {
		const p = await makeProbes();
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(port), "extra-arg"],
				env: { PROBES_LAUNCHER_TEST_FLAG: "abc123" },
				ready: { log: "listening" },
				timeout_ms: 250,
				name: "echo",
			});
			expect(prog.name).toBe("echo");
			const out = prog.output();
			expect(out).toContain('"extra-arg"');
			expect(out).toContain("flag=abc123");
			expect(out).toContain("stderr notice");
			const status = await prog.stop();
			expect(status).toEqual({ code: 0, signal: null });
		} finally {
			await p.close();
		}
	});

	test("ready by port", async () => {
		const p = await makeProbes();
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(port)],
				ready: { port },
				timeout_ms: 250,
			});
			const status = await prog.stop();
			expect(status).toEqual({ code: 0, signal: null });
		} finally {
			await p.close();
		}
	});

	test("ready by endpoint", async () => {
		const p = await makeProbes();
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "http_prog.ts"), String(port)],
				ready: { endpoint: { port, path: "/health" } },
				timeout_ms: 250,
			});
			const status = await prog.stop();
			expect(status).toEqual({ code: 0, signal: null });
		} finally {
			await p.close();
		}
	});

	test("ready by log line", async () => {
		const p = await makeProbes();
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(port)],
				ready: { log: "listening on" },
				timeout_ms: 250,
			});
			expect(prog.output()).toContain(`listening on ${port}`);
			const status = await prog.stop();
			expect(status).toEqual({ code: 0, signal: null });
		} finally {
			await p.close();
		}
	});

	test("exits before ready", async () => {
		const events: RecordEvent[] = [];
		let start: StartInfo | null = null;
		let exit: ExitInfo | null = null;
		const launcher = createLauncher(
			{ push: (event: RecordEvent) => events.push(event) },
			{
				onStart: (info) => {
					start = info;
				},
				onExit: (info) => {
					exit = info;
				},
			}
		);
		let err: Error | null = null;
		try {
			await launcher.launch({
				cmd: ["bun", join(FIXTURES, "exit_prog.ts")],
				ready: { log: "listening" },
				timeout_ms: 250,
				name: "dead-3",
			});
		} catch (caught) {
			err = caught as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain("about to exit 3");
		expect(err!.message).toContain("code 3");
		expect(start).not.toBeNull();
		expect(start!.pid).toBeGreaterThan(0);
		expect(start!.name).toBe("dead-3");
		expect(exit).not.toBeNull();
		expect(exit!.code).toBe(3);
		expect(exit!.signal).toBeNull();
		expect(launcher.names()).not.toContain("dead-3");
		const starts = events.filter((e) => e.kind === "recv" && e.source === "launch:start");
		const exits = events.filter((e) => e.kind === "recv" && e.source === "launch:exit");
		expect(starts).toHaveLength(1);
		expect(exits).toHaveLength(1);
	});

	test("stop escalates", async () => {
		const p = await makeProbes();
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "stubborn_prog.ts"), String(port)],
				ready: { log: "listening" },
				timeout_ms: 250,
				grace_ms: 150,
			});
			const status = await prog.stop();
			expect(status).toEqual({ code: null, signal: "SIGKILL" });
			expect(await prog.exited).toEqual(status);
		} finally {
			await p.close();
		}
	});

	test("stop resolves while a descendant holds the pipes", async () => {
		const p = await makeProbes();
		try {
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "spawn_and_exit.ts")],
				ready: { log: "holds the pipes" },
				timeout_ms: 250,
				name: "pipe-holder",
			});
			const status = await prog.stop();
			expect(status).toEqual({ code: 0, signal: null });
			expect(prog.output()).toContain("descendant");
			expect(prog.output()).toContain("holds the pipes");
		} finally {
			await p.close();
		}
	}, 5000);

	test("output is capped at the bound", async () => {
		const p = await makeProbes();
		try {
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "spew_prog.ts")],
			});
			const status = await prog.exited;
			expect(status).toEqual({ code: 0, signal: null });
			const out = prog.output();
			expect(out.length).toBeLessThanOrEqual(OUTPUT_BOUND + 1024);
			expect(out.trimEnd().endsWith("END-OF-OUTPUT")).toBe(true);
		} finally {
			await p.close();
		}
	});

	test("close stops every program", async () => {
		const p = await makeProbes();
		const portA = await freePort();
		const portB = await freePort();
		const a = await p.launch({
			cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(portA)],
			ready: { port: portA },
			timeout_ms: 250,
		});
		const b = await p.launch({
			cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(portB)],
			ready: { port: portB },
			timeout_ms: 250,
		});
		await p.close();
		expect(await a.exited).toEqual({ code: 0, signal: null });
		expect(await b.exited).toEqual({ code: 0, signal: null });
		expect(await bindable(portA)).toBe(true);
		expect(await bindable(portB)).toBe(true);
	});

	test("proof records on start and exit", async () => {
		const proofPath = join(tmpDir, `proof-records-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
		const p = await createTestProbes({ proof: { output: proofPath } });
		try {
			const port = await freePort();
			const prog = await p.launch({
				cmd: ["bun", join(FIXTURES, "echo_prog.ts"), String(port)],
				ready: { log: "listening" },
				timeout_ms: 250,
				name: "proof-prog",
			});
			await prog.stop();
			p.proof.save();
			const md = readFileSync(proofPath, "utf8");
			expect(md).toContain("launch:start");
			expect(md).toContain("launch:exit");
			expect(md).toContain("proof-prog");
			expect(md).toContain("echo_prog.ts");
			expect(md).toContain('"code":0');
		} finally {
			await p.close();
		}
	});

	test("generated names skip names already in use", async () => {
		const launcher = createLauncher();
		const named = await launcher.launch({
			cmd: ["sleep", "30"],
			name: "program-1",
		});
		try {
			const unnamed = await launcher.launch({ cmd: ["sleep", "30"] });
			try {
				expect(unnamed.name).toBe("program-2");
			} finally {
				await unnamed.stop();
			}
		} finally {
			await named.stop();
		}
	});
});
