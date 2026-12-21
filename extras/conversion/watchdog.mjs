import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const [memoryBytes, timeoutMs, ...args] = process.argv.slice(2);

try {
	const limit = readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim();
	const swap = readFileSync("/sys/fs/cgroup/memory.swap.max", "utf8").trim();
	if (
		!/^\d+$/.test(limit) ||
		Number(limit) > Number(memoryBytes) ||
		swap !== "0"
	)
		process.exit(78);
} catch {
	process.exit(78);
}

// Keep the deadline active inside the container even if its host client disconnects.
const child = spawn(process.execPath, ["/app/convert.mjs", ...args], {
	stdio: "inherit",
});
let expired = false;
const timer = setTimeout(() => {
	expired = true;
	child.kill("SIGKILL");
}, Number(timeoutMs));
child.once("error", () => process.exit(78));
child.once("close", (code, signal) => {
	clearTimeout(timer);
	process.exit(expired ? 124 : (code ?? (signal === "SIGKILL" ? 137 : 65)));
});
