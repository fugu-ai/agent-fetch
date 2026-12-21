import type { State, Work } from "./model.js";

const familyBurst = 8;

function family(work: Work) {
	const url = new URL(work.url);
	// Keep years and literal categories distinct. The grouping never changes a request URL.
	const path = url.pathname.replace(/\d+/g, (part) =>
		/^(?:19|20)\d\d$/.test(part) ? part : "#",
	);
	return JSON.stringify([url.origin, path, work.kind]);
}

/** Keep small families in discovery order, then alternate across their backlogs. */
export function* dispatch({ seen, queue }: Pick<State, "seen" | "queue">) {
	const discovered = seen.entries();
	const counts = new Map<string, number>();
	const ready: Work[] = [];
	const overflow = new Map<string, { work: Work[]; next: number }>();
	let scanned = 0;
	let next = 0;
	let readySinceOverflow = 0;

	while (true) {
		// A live Map iterator can see appended entries unless it has returned done.
		while (scanned < seen.size) {
			const entry = discovered.next();
			if (entry.done) break;
			const [url, work] = entry.value;
			scanned++;
			const key = family(work);
			const count = (counts.get(key) ?? 0) + 1;
			counts.set(key, count);
			if (!queue.has(url)) continue;
			if (count <= familyBurst) ready.push(work);
			else {
				const waiting = overflow.get(key);
				if (waiting) waiting.work.push(work);
				else overflow.set(key, { work: [work], next: 0 });
			}
		}
		const slow = overflow.entries().next();
		if (
			next < ready.length &&
			(slow.done || readySinceOverflow < familyBurst)
		) {
			readySinceOverflow = Math.min(familyBurst, readySinceOverflow + 1);
			yield ready[next++];
		} else if (!slow.done) {
			const [key, waiting] = slow.value;
			const work = waiting.work[waiting.next++];
			overflow.delete(key);
			if (waiting.next < waiting.work.length) overflow.set(key, waiting);
			readySinceOverflow = 0;
			yield work;
		} else return;
	}
}
