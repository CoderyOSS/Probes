import { writeSync } from "node:fs";

writeSync(1, "about to exit 3\n");
process.exit(3);
