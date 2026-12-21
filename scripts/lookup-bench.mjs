// Run npm run build, then node scripts/lookup-bench.mjs. No network I/O.
import dns from "node:dns/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { outstandingLookups, resolveApproved } from "../dist/core/policy.js";

const burst = 128;
const workerCount = 4;
const serviceMs = 20;
const syntheticUrl = new URL("https://example.test");
const signal = new AbortController().signal;
const systemLookup = dns.lookup;

async function run(maxLookups) {
	const queued = [];
	const queueTimes = [];
	const completionTimes = [];
	let running = 0;

	function dispatch() {
		while (running < workerCount && queued.length > 0) {
			const job = queued.shift();
			running++;
			queueTimes.push(performance.now() - job.submittedAt);
			void delay(serviceMs).then(() => {
				running--;
				completionTimes.push(performance.now() - job.submittedAt);
				job.resolve([{ address: "93.184.216.34", family: 4 }]);
				dispatch();
			});
		}
	}

	dns.lookup = () =>
		new Promise((resolve) => {
			queued.push({ resolve, submittedAt: performance.now() });
			dispatch();
		});
	const requests = Array.from({ length: burst }, () =>
		resolveApproved(syntheticUrl, { allow: () => true, maxLookups }, signal),
	);
	const outstandingAtSubmission = outstandingLookups();
	const results = await Promise.allSettled(requests);
	const rejected = results.filter((item) => item.status === "rejected");
	for (const item of rejected) {
		if (item.reason.code !== "LOOKUP_LIMIT") throw item.reason;
	}
	return {
		limit: maxLookups ?? "default",
		submitted: outstandingAtSubmission,
		rejected: rejected.length,
		maxQueueMs: Math.round(Math.max(...queueTimes)),
		maxCompletionMs: Math.round(Math.max(...completionTimes)),
	};
}

try {
	console.table([await run(4), await run()]);
} finally {
	dns.lookup = systemLookup;
}
