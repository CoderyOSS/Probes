import { writeSync } from "node:fs";

const port = Number(process.argv[2]);
Bun.listen({
	hostname: "127.0.0.1",
	port,
	socket: {
		data() {},
	},
});
writeSync(1, `listening on ${port}\n`);
process.on("SIGTERM", () => {
	writeSync(1, "ignoring SIGTERM\n");
});
setInterval(() => {}, 10_000);
