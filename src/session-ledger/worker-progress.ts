import { createObserverProjection } from "../observer-input.js";
import { estimateEntryTokens } from "../tokens.js";
import { isSourceEntry, latestCoverageIndex, realTokensSinceAnchor } from "./progress.js";
import { OM_OBSERVATIONS_RECORDED, OM_REFLECTIONS_RECORDED, type Entry, type V3MemoryCustomType } from "./types.js";

function estimateObserverRange(entries: Entry[], after: number, through: number): number {
	if (through <= after) return 0;
	const project = createObserverProjection(entries);
	let tokens = 0;
	for (let i = after + 1; i <= through; i++) {
		const entry = entries[i];
		if (isSourceEntry(entry)) tokens += project(entry)?.tokens ?? estimateEntryTokens(entry);
	}
	return tokens;
}

export function observerSourceTokens(entries: Entry[]): number {
	return estimateObserverRange(entries, latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED), entries.length - 1);
}

export function reflectorSourceTokens(entries: Entry[]): number {
	return estimateObserverRange(entries, latestCoverageIndex(entries, OM_REFLECTIONS_RECORDED), latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED));
}

export function workerProviderGrowth(entries: Entry[], stage: V3MemoryCustomType, currentTokens: number): number | undefined {
	return realTokensSinceAnchor(entries, stage, currentTokens, (anchorIndex) => {
		// Provider totals cannot distinguish omitted material from session work.
		// If this delta includes an omission, use the projected source estimate.
		const project = createObserverProjection(entries);
		for (let i = anchorIndex + 1; i < entries.length; i++) {
			if (isSourceEntry(entries[i]) && project(entries[i])) return false;
		}
		return true;
	});
}
