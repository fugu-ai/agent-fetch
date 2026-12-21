import { writeSync } from "node:fs";

// Capture the CLI's process high-water mark through a separate pipe.
process.on("exit", () => writeSync(3, String(process.resourceUsage().maxRSS)));
