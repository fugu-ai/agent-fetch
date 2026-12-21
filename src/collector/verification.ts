import { coverageIndex, publicUrl, type State } from "./model.js";
import { intact } from "./store.js";

export function verifySnapshot(store: string, state: State) {
	const failed = state.items
		.filter((item) => !intact(store, item))
		.map((item) => ({ url: publicUrl(item.url), hash: item.hash }));
	const { coverage, discovery, acquisition, pending } =
		coverageIndex(state).overall;
	const ok = failed.length === 0;
	const integrity: "VERIFIED" | "DAMAGED" = ok ? "VERIFIED" : "DAMAGED";
	const mode: "map" | "collect" = state.map ? "map" : "collect";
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
			!state.map &&
			coverage === "COMPLETE" &&
			!state.stopped &&
			!state.active,
		checked: state.items.length,
		failed,
	};
}
