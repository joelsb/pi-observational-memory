import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { runObserver } from "../agents/observer/agent.js";
import { createUsageAccumulator, workerFailureRecord, workerRunRecord } from "../agents/worker-usage.js";
import { resolveObserverChunkMaxTokens, resolveWorkerMemoryMaxTokens, workerThinkingLevel } from "../config.js";
import { debugLog } from "../debug-log.js";
import type { Runtime } from "../runtime.js";
import { serializeObserverInput } from "../observer-input.js";
import {
	OM_OBSERVATIONS_RECORDED,
	OM_OBSERVER_SKIPPED,
	OM_WORKER_FAILED,
	boundWorkerMemory,
	buildObservationsRecordedData,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	observationToSummaryLine,
	reflectionToSummaryLine,
	type Entry,
	type UnobservedSourceSpan,
} from "../session-ledger/index.js";

export type CatchUpResult = {
	/** Observer chunks that recorded observations. */
	chunksRecorded: number;
	/** Chunks that advanced coverage without any worker input. */
	chunksSkipped: number;
	/** Why catch-up stopped before covering the whole gap, if it did. */
	stoppedBecause?: "max_chunks" | "empty" | "error" | "model_unavailable" | "aborted";
};

export type CatchUpArgs = {
	pi: ExtensionAPI;
	runtime: Runtime;
	ctx: ExtensionContext;
	entries: Entry[];
	gap: UnobservedSourceSpan;
	maxChunks: number;
	signal?: AbortSignal;
};

/**
 * Observe the unobserved source entries before Pi's proposed cut, one observer
 * chunk at a time, appending coverage as it goes. Runs inside
 * `session_before_compact`, where Pi waits for the hook and no session request
 * is in flight, so the memory model call does not compete with the session.
 * Each recorded chunk advances the observation frontier; the caller re-resolves
 * the cut afterwards. A chunk that yields no observations, fails, or hits the
 * chunk cap stops the catch-up and the remaining gap is handled as before
 * (retained or delegated). Nothing is ever appended for a failed chunk.
 */
export async function catchUpObserver(args: CatchUpArgs): Promise<CatchUpResult> {
	const { pi, runtime, ctx, entries, gap, maxChunks, signal } = args;
	const result: CatchUpResult = { chunksRecorded: 0, chunksSkipped: 0 };
	if (maxChunks <= 0) return result;

	const resolved = await runtime.resolveModel({
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
	}, "observer");
	if (!resolved.ok) {
		debugLog("compaction.catch_up.model_unavailable", { reason: resolved.reason });
		return { ...result, stoppedBecause: "model_unavailable" };
	}

	const contextWindow = (resolved.model as { contextWindow?: number }).contextWindow;
	const maxChunkTokens = resolveObserverChunkMaxTokens(runtime.config, contextWindow);
	// Start at the global observation frontier, not at the gap (which begins
	// at the retained-range start). A coverage marker claims everything before
	// it, so starting later would mark unread source between the frontier and
	// the range start as observed and the background observer would never
	// revisit it.
	const frontierIndex = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
	let remaining = entries.slice(frontierIndex + 1, gap.lastIndex + 1).filter(isSourceEntry);
	let branch = entries;
	const advance = (coversUpToId: string): void => {
		// The marker covers the entire positional prefix, including entries not rendered.
		remaining = remaining.slice(remaining.findIndex((entry) => entry.id === coversUpToId) + 1);
		branch = (ctx.sessionManager?.getBranch?.() as Entry[] | undefined) ?? branch;
	};

	for (let chunkIndex = 0; chunkIndex < maxChunks && remaining.length > 0; chunkIndex++) {
		if (signal?.aborted) return { ...result, stoppedBecause: "aborted" };

		const { text: chunk, sourceEntryIds, estimatedTokens, coverage } = serializeObserverInput(remaining, branch, maxChunkTokens);
		if (!coverage) break;
		const { coversUpToId, omittedOnly } = coverage;
		if (omittedOnly) {
			pi.appendEntry(OM_OBSERVER_SKIPPED, { coversUpToId });
			result.chunksSkipped++;
			advance(coversUpToId);
			continue;
		}

		const fullMemory = fullProjection(branch);
		const memory = boundWorkerMemory(fullMemory.reflections, fullMemory.observations, resolveWorkerMemoryMaxTokens(runtime.config, contextWindow));
		if (runtime.config.showWorkerNotifications && ctx.hasUI) {
			ctx.ui.notify(
				`Observational memory: observing ${sourceEntryIds.length} unobserved source entr${sourceEntryIds.length === 1 ? "y" : "ies"} (~${estimatedTokens.toLocaleString()} tokens) before compacting`,
				"info",
			);
		}
		debugLog("compaction.catch_up.chunk", { chunkIndex, sourceEntryCount: sourceEntryIds.length, estimatedTokens, coversUpToId });

		let observations;
		const usage = createUsageAccumulator();
		const thinkingLevel = workerThinkingLevel(runtime.config, "observer", resolved.fallbackUsed);
		try {
			observations = await runObserver({
				model: resolved.model as any,
				apiKey: resolved.apiKey,
				headers: resolved.headers,
				env: resolved.env,
				sessionId: runtime.config.workerPromptCacheKey ? ctx.sessionManager.getSessionId?.() : undefined,
				priorReflections: memory.reflections.map(reflectionToSummaryLine),
				priorObservations: memory.observations.map(observationToSummaryLine),
				chunk,
				allowedSourceEntryIds: sourceEntryIds,
				signal,
				maxTurns: runtime.config.agentMaxTurns,
				maxOutputTokens: runtime.config.agentMaxTokens,
				thinkingLevel,
				onUsage: usage.add,
				modelRegistry: ctx.modelRegistry as any,
			});
		} catch (error) {
			if (signal?.aborted) return { ...result, stoppedBecause: "aborted" };
			const errorMessage = error instanceof Error ? error.message : String(error);
			debugLog("compaction.catch_up.error", { chunkIndex, errorMessage });
			pi.appendEntry(OM_WORKER_FAILED, workerFailureRecord("observer", resolved.model, thinkingLevel, error));
			if (ctx.hasUI) ctx.ui.notify(`Observational memory: catch-up observer failed: ${errorMessage}`, "warning");
			return { ...result, stoppedBecause: "error" };
		}

		const data = observations && observations.length > 0 ? buildObservationsRecordedData(observations, coversUpToId) : undefined;
		if (!data) {
			debugLog("compaction.catch_up.empty", { chunkIndex, coversUpToId });
			return { ...result, stoppedBecause: "empty" };
		}

		pi.appendEntry(OM_OBSERVATIONS_RECORDED, { ...data, worker: workerRunRecord("observer", resolved.model, thinkingLevel, usage.total()) });
		result.chunksRecorded++;
		debugLog("compaction.catch_up.recorded", { chunkIndex, count: observations!.length, coversUpToId });

		advance(coversUpToId);
	}

	if (remaining.length > 0 && !result.stoppedBecause) result.stoppedBecause = "max_chunks";
	return result;
}
