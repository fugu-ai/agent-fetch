// Explicit-state study of a serial archive job. Run with node scripts/recovery-model.mjs.
import assert from "node:assert/strict";

const documents = 2;
const bodyBytes = 1;
const fileLimit = 2;
const initial = {
	phase: "ready",
	staging: false,
	requests: [],
	responses: [],
	blobs: [],
	committed: [],
};
const charged = ({ responses }) =>
	responses.reduce((total, response) => total + response.bytes, 0);

function advance(state, { maxRequests, maxBytes }, underchargeRetry) {
	const { phase, requests, responses, blobs, committed } = state;
	const document = committed.length;
	const request = responses.length;
	const respond = (kind, bytes, next) => [
		kind,
		{ phase: next, responses: [...responses, { request, kind, bytes }] },
	];

	switch (phase) {
		case "ready":
			if (
				document === documents ||
				requests.length === maxRequests ||
				charged(state) === maxBytes
			)
				return;
			return [
				"reserve",
				{
					phase: "reserved",
					staging: true,
					requests: [
						...requests,
						{ document, limit: Math.min(fileLimit, maxBytes - charged(state)) },
					],
				},
			];
		case "reserved":
			return ["dispatch and stage prefix", { phase: "receiving" }];
		case "receiving":
			return ["finish body", { phase: "received" }];
		case "received":
			return respond("settle", bodyBytes, "settled");
		case "settled":
			return [
				"publish",
				{
					phase: "published",
					blobs: blobs.includes(document) ? blobs : [...blobs, document],
				},
			];
		case "published":
			return ["discard staging", { phase: "disposed", staging: false }];
		case "disposed":
			return [
				"commit",
				{ phase: "ready", committed: [...committed, document] },
			];
		case "crashed":
			return [
				"resume and clean staging",
				{ phase: "reopened", staging: false },
			];
		case "reopened": {
			const active = requests[request];
			if (!active) return ["resume work", { phase: "ready" }];
			const repeated = responses.some(
				(entry) =>
					entry.kind === "interrupt" &&
					requests[entry.request].document === active.document,
			);
			return respond(
				"interrupt",
				underchargeRetry && repeated ? 0 : active.limit,
				"ready",
			);
		}
		default:
			assert.fail(`Unknown phase ${phase}`);
	}
}

function checkStep(state, action, next, { maxRequests, maxBytes }) {
	const { requests, responses, blobs, committed } = next;
	const outstanding = requests.length - responses.length;
	assert.ok(outstanding === 0 || outstanding === 1, "one active reservation");
	assert.ok(requests.length <= maxRequests, "request budget");
	assert.ok(
		charged(next) + (requests[responses.length]?.limit ?? 0) <= maxBytes,
		"byte budget covers charges and the active reservation",
	);
	if (action === "reserve") {
		assert.equal(state.requests.length, state.responses.length);
		assert.equal(requests.length, state.requests.length + 1);
		assert.deepEqual(requests.slice(0, -1), state.requests);
		assert.equal(requests.at(-1).document, state.committed.length);
		assert.equal(
			requests.at(-1).limit,
			Math.min(fileLimit, maxBytes - charged(state)),
		);
		assert.ok(requests.at(-1).limit > 0);
	} else {
		assert.deepEqual(requests, state.requests);
	}
	if (action === "settle" || action === "interrupt") {
		assert.equal(state.phase, action === "settle" ? "received" : "reopened");
		assert.equal(state.requests.length, state.responses.length + 1);
		assert.equal(responses.length, state.responses.length + 1);
		assert.deepEqual(responses.slice(0, -1), state.responses);
		assert.deepEqual(
			responses.at(-1),
			{
				request: state.responses.length,
				kind: action,
				bytes: action === "interrupt" ? state.requests.at(-1).limit : bodyBytes,
			},
			action === "interrupt"
				? "full interrupted reservation charge"
				: "exact transfer charge",
		);
		assert.ok(responses.at(-1).bytes <= state.requests.at(-1).limit);
	} else {
		assert.deepEqual(responses, state.responses);
	}
	if (action === "dispatch and stage prefix") {
		assert.equal(outstanding, 1, "dispatch requires a durable reservation");
		assert.ok(next.staging, "a body prefix is staged before publication");
	}
	if (action === "resume and clean staging") {
		assert.equal(next.staging, false, "resume discards staging");
	}
	if (action === "publish") {
		assert.equal(
			state.phase,
			"settled",
			"publish only a finished and settled body",
		);
		assert.ok(state.staging, "publish from staging");
		assert.equal(outstanding, 0);
		assert.equal(responses.at(-1)?.kind, "settle");
		assert.deepEqual(blobs, [
			...new Set([...state.blobs, state.committed.length]),
		]);
	} else {
		assert.deepEqual(blobs, state.blobs);
	}
	if (action === "commit") {
		assert.equal(outstanding, 0);
		assert.equal(next.staging, false);
		assert.deepEqual(committed, [...state.committed, state.committed.length]);
	} else {
		assert.deepEqual(committed, state.committed);
	}
	assert.ok(committed.length <= documents);
	assert.ok(
		committed.every((document) => blobs.includes(document)),
		"committed reference has a blob",
	);
}

function explore(policy, underchargeRetry = false) {
	const states = [{ state: initial, trace: [] }];
	const seen = new Set([JSON.stringify(initial)]);
	let transitions = 0;

	for (const { state, trace } of states) {
		const choices = [];
		const progress = advance(state, policy, underchargeRetry);
		if (progress) choices.push(progress);
		if (state.phase !== "crashed")
			choices.push(["crash", { phase: "crashed" }]);

		for (const [action, changes] of choices) {
			transitions++;
			const next = { ...state, ...changes };
			const steps = [...trace, action];
			try {
				checkStep(state, action, next, policy);
			} catch (error) {
				throw new Error(
					`${JSON.stringify(policy)}: ${steps.join(" -> ")}\n${error.message}`,
				);
			}
			const key = JSON.stringify(next);
			if (seen.has(key)) continue;
			seen.add(key);
			states.push({ state: next, trace: steps });
		}
	}

	// From any reachable state, a restart without further crashes completes or runs out of budget.
	for (const entry of states) {
		let state = entry.state;
		const visited = new Set();
		for (
			let step = advance(state, policy, underchargeRetry);
			step;
			step = advance(state, policy, underchargeRetry)
		) {
			const key = JSON.stringify(state);
			assert.ok(
				!visited.has(key),
				`Recovery loop after ${entry.trace.join(" -> ")}`,
			);
			visited.add(key);
			state = { ...state, ...step[1] };
		}
		assert.equal(state.phase, "ready");
		assert.equal(state.requests.length, state.responses.length);
		assert.ok(
			state.committed.length === documents ||
				state.requests.length === policy.maxRequests ||
				charged(state) === policy.maxBytes,
			"recovery only stops at completion or a budget limit",
		);
	}
	return { states: states.length, transitions };
}

let states = 0;
let transitions = 0;
for (const maxRequests of [1, 2, 3, 4]) {
	for (const maxBytes of [1, 2, 3, 4, 5, 6, 7]) {
		const checked = explore({ maxRequests, maxBytes });
		states += checked.states;
		transitions += checked.transitions;
	}
}
console.log(
	`28 policies: ${states} reachable states, ${transitions} transitions checked`,
);

try {
	explore({ maxRequests: 4, maxBytes: 7 }, true);
	assert.fail("Repeated-interruption undercharge was not detected");
} catch (error) {
	assert.match(error.message, /full interrupted reservation charge/);
	console.log(`Injected undercharge detected:\n${error.message}`);
}
