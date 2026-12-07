import { spawn } from "bun";
import { writeSync } from "node:fs";

const child = spawn({
	cmd: ["sleep", "8"],
	stdout: "inherit",
	stderr: "inherit",
});
writeSync(1, `descendant ${child.pid} holds the pipes\n`);
process.exit(0);
