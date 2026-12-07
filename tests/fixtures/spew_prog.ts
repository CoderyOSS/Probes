import { writeSync } from "node:fs";

const chunk = Buffer.from("a".repeat(65536) + "\n");
for (let i = 0; i < 32; i++) {
	writeSync(1, chunk);
}
writeSync(1, "END-OF-OUTPUT\n");
process.exit(0);
