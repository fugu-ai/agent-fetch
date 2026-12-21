import { coverageIndex, publicUrl, type State } from "./model.js";
import { intact } from "./store.js";

export function verifySnapshot(store: string, state: State) {
	const originals = state.items.filter((item) => item.retained !== false);
	const unchecked =
		state.items.length !== originals.length ||
		state.policy.operator?.retainOriginals === false;
	const failed = originals
		.filter((item) => !intact(store, item))
		.map((item) => ({ url: publicUrl(item.url), hash: item.hash }));
	const { coverage, discovery, acquisition, pending } =
		coverageIndex(state).overall;
	const ok = failed.length === 0;
	const integrity: "DAMAGED" | "UNCHECKED" | "VERIFIED" = !ok
		? "DAMAGED"
		: unchecked
			? "UNCHECKED"
			: "VERIFIED";
	const mode = state.mode;
	return {
		ok,
		integrity,
		mode,
		coverage,
		discovery,
		acquisition,
		pending,
		gapCount: state.gaps.length,
		verifiedComplete:
			ok &&
			!unchecked &&
			!state.map &&
			coverage === "COMPLETE" &&
			!state.stopped &&
			!state.active,
		checked: originals.length,
		failed,
	};
}
