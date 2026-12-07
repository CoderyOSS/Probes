import { writeSync } from "node:fs";

const port = Number(process.argv[2]);
Bun.serve({
	port,
	hostname: "127.0.0.1",
	fetch(req) {
		const path = new URL(req.url).pathname;
		if (path === "/health") {
			return new Response("ok");
		}
		return new Response("not found", { status: 404 });
	},
});
writeSync(1, `listening on ${port}\n`);
process.on("SIGTERM", () => {
	writeSync(1, "bye\n");
	process.exit(0);
});
