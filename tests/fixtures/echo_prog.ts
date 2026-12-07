import { writeSync } from "node:fs";

const port = Number(process.argv[2]);
writeSync(1, `args ${JSON.stringify(process.argv.slice(2))}\n`);
writeSync(1, `flag=${process.env.PROBES_LAUNCHER_TEST_FLAG ?? ""}\n`);
writeSync(2, "stderr notice\n");
Bun.listen({
	hostname: "127.0.0.1",
	port,
	socket: {
		data(socket, data) {
			socket.write(data);
		},
	},
});
writeSync(1, `listening on ${port}\n`);
process.on("SIGTERM", () => {
	writeSync(1, "bye\n");
	process.exit(0);
});
