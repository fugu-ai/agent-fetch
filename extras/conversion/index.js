import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { probePdf, probeText } from "./probe.mjs";

const execFileAsync = promisify(execFile);

const defaults = {
	image: "agent-fetch-conversion:local",
	maxInputBytes: 2 * 1024 * 1024,
	maxOutputBytes: 2 * 1024 * 1024,
	memoryBytes: 256 * 1024 * 1024,
	timeoutMs: 5000,
};

const exitReasons = {
	65: "converter-error",
	66: "output-limit",
	78: "unavailable",
	124: "timeout",
	125: "unavailable",
	126: "unavailable",
	127: "unavailable",
	137: "resource-limit",
};

const failed = (reason) => ({ status: "failed", reason });

async function dockerEndpoint(env, timeout) {
	let host = env.DOCKER_HOST;
	if (env.DOCKER_CONTEXT || !host) {
		const args = [
			"context",
			"inspect",
			"--format",
			"{{json .Endpoints.docker.Host}}",
		];
		if (env.DOCKER_CONTEXT) args.push("--", env.DOCKER_CONTEXT);
		const { stdout } = await execFileAsync("docker", args, {
			env,
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: 4096,
		});
		host = JSON.parse(stdout);
	}
	if (typeof host !== "string") return;
	if (
		/^unix:\/\/\/[^/\r\n\0][^\r\n\0]*$/.test(host) ||
		/^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/.test(host)
	)
		return host;
}

function validateImage(image) {
	if (
		typeof image !== "string" ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]*$/.test(image)
	) {
		throw new TypeError("image must be a Docker image reference");
	}
}

export function convert(input, options) {
	return runConversion(input, options);
}

async function runConversion(input, options, session) {
	const {
		format,
		adapter,
		image = defaults.image,
		maxInputBytes = defaults.maxInputBytes,
		maxOutputBytes = defaults.maxOutputBytes,
		memoryBytes = defaults.memoryBytes,
		timeoutMs = defaults.timeoutMs,
	} = options;
	if (!(input instanceof Uint8Array))
		throw new TypeError("input must be a Uint8Array");
	if (format !== "html" && format !== "pdf")
		throw new TypeError("format must be html or pdf");
	for (const [name, value] of Object.entries({
		maxInputBytes,
		maxOutputBytes,
		memoryBytes,
		timeoutMs,
	})) {
		if (!Number.isSafeInteger(value) || value <= 0 || value > 2 ** 31 - 1) {
			throw new RangeError(
				`${name} must be a positive integer up to 2147483647`,
			);
		}
	}
	validateImage(image);
	if (
		adapter !== undefined &&
		(typeof adapter !== "string" ||
			!/^\/app\/plugins\/[\w/-]+\.mjs$/.test(adapter))
	) {
		throw new TypeError(
			"adapter must be a .mjs path under /app/plugins in the image",
		);
	}
	if (input.byteLength > maxInputBytes) return failed("input-limit");

	const deadline = performance.now() + timeoutMs;
	const env = session?.env ?? { ...process.env };
	let host = session?.host;
	if (!session) {
		try {
			host = await dockerEndpoint(env, timeoutMs);
		} catch {
			return failed(performance.now() >= deadline ? "timeout" : "unavailable");
		}
		delete env.DOCKER_HOST;
		delete env.DOCKER_CONTEXT;
	}
	const remaining = Math.ceil(deadline - performance.now());
	if (remaining <= 0) return failed("timeout");
	if (!host) return failed("unavailable");
	const hostFlag = `--host=${host}`;
	const name = `agent-fetch-conversion-${randomUUID()}`;
	// Docker's client config can inject proxy URLs, including credentials, into containers.
	const clearedProxyEnv = [
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"FTP_PROXY",
		"NO_PROXY",
		"ALL_PROXY",
	].flatMap((key) => ["--env", `${key}=`, "--env", `${key.toLowerCase()}=`]);
	const args = [
		hostFlag,
		"run",
		"--rm",
		"--interactive",
		"--pull=never",
		"--name",
		name,
		"--network=none",
		"--ipc=none",
		"--read-only",
		"--cap-drop=ALL",
		"--security-opt=no-new-privileges",
		"--user=65534:65534",
		"--log-driver=none",
		"--pids-limit=32",
		"--cpus=1",
		"--memory",
		String(memoryBytes),
		"--memory-swap",
		String(memoryBytes),
		...clearedProxyEnv,
		"--entrypoint=/usr/local/bin/node",
		image,
		"/app/watchdog.mjs",
		String(memoryBytes),
		String(remaining),
		String(maxInputBytes),
		String(maxOutputBytes),
		format,
		adapter ?? "",
	];
	return new Promise((resolve) => {
		const child = spawn("docker", args, {
			env,
			stdio: ["pipe", "pipe", "ignore"],
		});
		const output = [];
		let outputBytes = 0;
		let finished = false;
		const finish = (result) => {
			finished = true;
			clearTimeout(timer);
			resolve(result);
		};
		const stop = (reason) => {
			child.kill("SIGKILL");
			child.stdin.destroy();
			child.stdout.destroy();
			const cleanup = spawn("docker", [hostFlag, "rm", "--force", name], {
				env,
				stdio: "ignore",
			});
			const cleanupTimer = setTimeout(() => cleanup.kill("SIGKILL"), 2000);
			cleanupTimer.unref();
			cleanup.once("error", () => clearTimeout(cleanupTimer));
			cleanup.once("close", () => clearTimeout(cleanupTimer));
			finish(failed(reason));
		};
		const timer = setTimeout(
			() => stop("timeout"),
			Math.max(1, Math.ceil(deadline - performance.now())),
		);
		child.stdout.on("data", (chunk) => {
			if (finished) return;
			outputBytes += chunk.byteLength;
			if (outputBytes > maxOutputBytes) stop("output-limit");
			else output.push(chunk);
		});
		let inputError = false;
		child.stdin.on("error", () => {
			inputError = true;
		});
		child.once("error", () => {
			if (!finished) finish(failed("unavailable"));
		});
		child.once("close", (code) => {
			if (finished) return;
			if (performance.now() >= deadline) return finish(failed("timeout"));
			if (code !== 0 || inputError) {
				finish(failed(exitReasons[code] ?? "converter-error"));
				return;
			}
			try {
				const text = new TextDecoder("utf-8", {
					fatal: true,
					ignoreBOM: true,
				}).decode(Buffer.concat(output, outputBytes));
				if (performance.now() >= deadline) return finish(failed("timeout"));
				finish({
					status: "converted",
					format: format === "html" ? "markdown" : "text",
					text,
				});
			} catch {
				finish(failed("converter-error"));
			}
		});
		if (performance.now() >= deadline) return stop("timeout");
		child.stdin.end(input);
	});
}

export async function documentConverter({ image = defaults.image, memoryBytes = defaults.memoryBytes } = {}) {
	validateImage(image);
	if (!Number.isSafeInteger(memoryBytes) || memoryBytes <= 0 || memoryBytes > 2 ** 31 - 1)
		throw new RangeError("memoryBytes must be a positive integer up to 2147483647");

	const env = { ...process.env };
	const deadline = performance.now() + defaults.timeoutMs;
	let host;
	let imageId;
	try {
		host = await dockerEndpoint(env, defaults.timeoutMs);
		const timeout = Math.ceil(deadline - performance.now());
		if (!host || timeout <= 0) return undefined;
		delete env.DOCKER_HOST;
		delete env.DOCKER_CONTEXT;
		const { stdout } = await execFileAsync(
			"docker",
			[`--host=${host}`, "image", "inspect", "--format", "{{.Id}}", "--", image],
			{ env, timeout, killSignal: "SIGKILL", maxBuffer: 4096 },
		);
		imageId = stdout.trim();
	} catch {
		return undefined;
	}
	if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) return undefined;
	const timeoutMs = Math.ceil(deadline - performance.now());
	if (timeoutMs <= 0) return undefined;

	const session = { host, env };
	const result = await runConversion(probePdf(), {
		format: "pdf",
		image: imageId,
		memoryBytes,
		timeoutMs,
		maxInputBytes: 4096,
		maxOutputBytes: 4096,
	}, session);
	if (result.status !== "converted" || result.text !== probeText) return undefined;
	return {
		version: imageId,
		convert(input, { format, timeoutMs, maxInputBytes, maxOutputBytes }) {
			return runConversion(input, {
				format,
				image: imageId,
				memoryBytes,
				timeoutMs,
				maxInputBytes,
				maxOutputBytes,
			}, session);
		},
	};
}
