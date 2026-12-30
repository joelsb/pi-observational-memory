import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { runDropper } from "../agents/dropper/agent.js";
import { observationPoolMetrics } from "../agents/dropper/pool.js";
import { ObserverStreamError, runObserver } from "../agents/observer/agent.js";
import { runReflector } from "../agents/reflector/agent.js";
import { classifyWorkerError, isRotatableError } from "../account-pool.js";
import { closeWorkerConnections } from "../agents/worker-cache.js";
import { createUsageAccumulator, type UsageSink, type WorkerUsage, workerFailureRecord, workerRunRecord } from "../agents/worker-usage.js";
import { debugLog, withDebugLogContext } from "../debug-log.js";
import { isTierModel, resolveObserverChunkMaxTokens, resolveWorkerMemoryMaxTokens, workerThinkingLevel as configWorkerThinkingLevel } from "../config.js";
import type { ConsolidationPhase, ResolveCtx, ResolveResult, Runtime } from "../runtime.js";
import { serializeObserverInput } from "../observer-input.js";
import {
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_RECORDED,
	OM_OBSERVER_SKIPPED,
	OM_REFLECTIONS_RECORDED,
	OM_WORKER_FAILED,
	buildObservationsDroppedData,
	buildObservationsRecordedData,
	boundWorkerMemory,
	buildReflectionsRecordedData,
	earlierCoverageMarkerId,
	foldLedger,
	fullProjection,
	isSourceEntry,
	latestCoverageIndex,
	latestCoverageMarkerId,
	observationToSummaryLine,
	reflectionToSummaryLine,
	type Entry,
	type Observation,
	type Reflection,
	type V3MemoryCustomType,
	type WorkerRunRecord,
} from "../session-ledger/index.js";
import { observerSourceTokens, reflectorSourceTokens, workerProviderGrowth } from "../session-ledger/worker-progress.js";

type ResolvedModel = Extract<ResolveResult, { ok: true }>;

type ConsolidationCtx = {
	cwd: string;
	hasUI: boolean;
	ui?: { notify: (message: string, type?: "warning" | "info" | "error") => void };
	model: unknown;
	modelRegistry: any;
	getContextUsage?: () => { tokens?: number | null; contextWindow?: number } | undefined;
	sessionManager: {
		getBranch: () => unknown;
		getSessionId?: () => string;
		getSessionFile?: () => string | undefined;
	};
};

type StageOutcome = "continue" | "abort";

type ReflectorStageResult = {
	outcome: StageOutcome;
	sameRunReflections: Reflection[];
	effectiveReflectionCoverageId?: string;
};

function sourceEntriesAfter(entries: Entry[], index: number): Entry[] {
	return entries.slice(index + 1).filter(isSourceEntry);
}

function appendEntry(pi: ExtensionAPI, customType: string, data: unknown): void {
	pi.appendEntry(customType, data);
}

function mergeReflections(existing: Reflection[], additional: Reflection[]): Reflection[] {
	const seen = new Set(existing.map((reflection) => reflection.id));
	const merged = [...existing];
	for (const reflection of additional) {
		if (seen.has(reflection.id)) continue;
		seen.add(reflection.id);
		merged.push(reflection);
	}
	return merged;
}

/**
 * Real current context tokens from the session (provider-reported usage, the
 * same basis the footer percentage uses). Falls back to undefined when the
 * host pi lacks getContextUsage or the count is unknown (e.g. right after a
 * compaction, before the next valid assistant response).
 */
function realContextTokens(ctx: ConsolidationCtx): number | undefined {
	const usage = typeof ctx.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
	const tokens = usage?.tokens;
	return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined;
}

function stageDue(
	entries: Entry[],
	runtime: Runtime,
	currentTokens: number | undefined,
	customType: V3MemoryCustomType,
	rawEstimateFn: (entries: Entry[]) => number,
	threshold: number,
): boolean {
	// The raw estimate counts every source entry this stage has not covered yet,
	// including entries a compaction has already removed from context. When coverage lags behind
	// the latest compaction, the provider delta only measures growth since that
	// compaction and would starve the stage forever (a small window that Pi
	// compacts every few thousand tokens never accumulates a threshold's worth
	// of growth), so a due raw backlog always counts.
	if (rawEstimateFn(entries) >= threshold) return true;
	if (currentTokens !== undefined) {
		const real = workerProviderGrowth(entries, customType, currentTokens);
		if (real !== undefined) return real >= threshold;
	}
	// Real delta unmeasurable (no usage baseline, or accounting basis changed) or
	// old pi host without getContextUsage — the raw estimate above already
	// decided, and it cannot over-fire or starve.
	return false;
}

/** Stage progress: the larger of the raw uncovered backlog and the provider-reported growth. */
function stageTokens(entries: Entry[], customType: V3MemoryCustomType, currentTokens: number | undefined, rawEstimateFn: (entries: Entry[]) => number): number {
	const raw = rawEstimateFn(entries);
	const real = currentTokens !== undefined ? workerProviderGrowth(entries, customType, currentTokens) : undefined;
	return real !== undefined ? Math.max(raw, real) : raw;
}

function anyStageDue(entries: Entry[], runtime: Runtime, currentTokens: number | undefined): boolean {
	return stageDue(entries, runtime, currentTokens, OM_OBSERVATIONS_RECORDED, observerSourceTokens, runtime.config.observeAfterTokens)
		|| stageDue(entries, runtime, currentTokens, OM_REFLECTIONS_RECORDED, reflectorSourceTokens, runtime.config.reflectAfterTokens);
}

function shouldNotifyWorker(runtime: Runtime, ctx: ConsolidationCtx): boolean {
	return runtime.config.showWorkerNotifications && ctx.hasUI;
}

function workerHeadersFor(ctx: ConsolidationCtx, resolved: ResolvedModel): ResolvedModel {
	// Console Go (opencode.ai) rejects requests without x-opencode-session
	// (400 MissingSessionID). Mirror pi's own session headers on worker calls.
	const model = (resolved.model ?? {}) as { provider?: string; baseUrl?: string };
	if (
		model.provider !== "opencode"
		&& model.provider !== "opencode-go"
		&& !(typeof model.baseUrl === "string" && model.baseUrl.includes("opencode.ai"))
	) {
		return resolved;
	}
	const sessionId = ctx.sessionManager.getSessionId?.();
	if (!sessionId) return resolved;
	return {
		...resolved,
		headers: {
			...(resolved.headers ?? {}),
			"x-opencode-session": sessionId,
			"x-opencode-client": "pi",
		},
	};
}

/** Thinking level for the worker call: the stage's own setting, or the fallback's when the fallback is active. */
function workerThinkingLevel(runtime: Runtime, stage: ConsolidationPhase, resolved: ResolvedModel) {
	return configWorkerThinkingLevel(runtime.config, stage, resolved.fallbackUsed);
}

/**
 * Context window the observer chunk is sized against. The chunk is serialized
 * once and reused verbatim if the run falls back mid-call, so cap it to the
 * smaller of the primary and fallback windows: otherwise a large-context primary
 * plus a small-context fallback would send the fallback an over-context chunk and
 * make the retry fail for a reason the fallback cannot fix. When no fallback is
 * configured this is exactly the primary model's window.
 */
function observerChunkContextWindow(runtime: Runtime, ctx: ConsolidationCtx, resolved: ResolvedModel): number | undefined {
	let primary = (resolved.model as { contextWindow?: number } | undefined)?.contextWindow;
	// A pooled stage may rotate mid-run to any account in its pool, possibly on
	// another provider: size the chunk for the smallest window among them.
	if (resolved.pooled === true && typeof runtime.stagePool === "function") {
		for (const candidate of runtime.stagePool("observer")?.candidates ?? []) {
			const window = (ctx.modelRegistry.find?.(candidate.provider, candidate.id) as { contextWindow?: number } | undefined)?.contextWindow;
			if (typeof window === "number" && window > 0 && !(typeof primary === "number" && primary > 0 && primary <= window)) primary = window;
		}
	}
	const fallback = runtime.config.fallbackModel;
	if (!fallback) return primary;
	const fallbackTargets = isTierModel(fallback)
		? typeof runtime.fallbackPool === "function" ? runtime.fallbackPool()?.candidates ?? [] : []
		: [fallback];
	let usableFallback: number | undefined;
	for (const target of fallbackTargets) {
		const window = (ctx.modelRegistry.find?.(target.provider, target.id) as { contextWindow?: number } | undefined)?.contextWindow;
		if (typeof window === "number" && window > 0 && !(usableFallback !== undefined && usableFallback <= window)) usableFallback = window;
	}
	const usablePrimary = typeof primary === "number" && primary > 0 ? primary : undefined;
	if (usablePrimary === undefined) return usableFallback;
	if (usableFallback === undefined) return usablePrimary;
	return Math.min(usablePrimary, usableFallback);
}

/**
 * One finished worker attempt: its result, the model it ran on, its summed
 * usage, and, for a pooled stage, how many accounts it rotated past.
 */
type StageRun<T> = { value: T; worker: ResolvedModel; usage: WorkerUsage | undefined; rotations?: number };

/** What a worker run records on the ledger entry it writes (see {@link WorkerRunRecord}). */
function workerRecord(runtime: Runtime, stage: ConsolidationPhase, run: StageRun<unknown>): WorkerRunRecord {
	const record = workerRunRecord(stage, run.worker.model, workerThinkingLevel(runtime, stage, run.worker), run.usage);
	return run.rotations === undefined ? record : { ...record, rotations: run.rotations };
}

/** Records one failed worker attempt; `next` says how the run continued after it, when it did. */
type FailureSink = (worker: ResolvedModel, error: unknown, next?: { rotatedTo?: string; fallbackUsed?: true }) => void;

/** Persist each failed attempt as `om.worker.failed`: pi does not write `ui.notify` warnings to the session file. */
function workerFailureSink(pi: ExtensionAPI, runtime: Runtime, stage: ConsolidationPhase): FailureSink {
	return (worker, error, next) => {
		appendEntry(pi, OM_WORKER_FAILED, workerFailureRecord(stage, worker.model, workerThinkingLevel(runtime, stage, worker), error, next));
		// pi refreshes an OAuth token only on its local expiry; pi-multi-pass, which
		// owns the accounts, forces a refresh when told the provider rejected it.
		const provider = (worker.model as { provider?: string } | undefined)?.provider;
		const message = error instanceof Error ? error.message : String(error);
		if (provider && classifyWorkerError(message) === "auth") pi.events?.emit?.("multi-pass:access-token-rejected", { provider });
	};
}

type ModelResolver = {
	shutdownSignal?: AbortSignal;
	resolve: (stage: ConsolidationPhase) => Promise<ResolvedModel | undefined>;
	/** Resolve the configured fallback, caching it for the rest of the pass. */
	resolveFallback: (stage: ConsolidationPhase, failed?: { provider?: string; id?: string }) => Promise<ResolvedModel | undefined>;
	/** Skip a pooled account that just failed and resolve the next account of the stage's pool, or the fallback's. */
	rotate: (stage: ConsolidationPhase, failedProvider: string, fallback: boolean) => Promise<ResolvedModel | undefined>;
};

function makeModelResolver(runtime: Runtime, ctx: ConsolidationCtx, shutdownSignal?: AbortSignal): ModelResolver {
	// One resolution per stage per pass: each stage may run on its own model.
	const cached = new Map<ConsolidationPhase, ResolveResult>();
	// Once the fallback proves usable, keep it for the rest of the pass so later
	// stages do not re-pay a known-broken primary.
	let fallbackActive: ResolvedModel | undefined;
	// The primary account and model whose failure started the fallback: a pooled
	// fallback never rotates back onto it.
	let fallbackExclude: { provider?: string; id?: string } | undefined;

	const resolve = async (stage: ConsolidationPhase): Promise<ResolvedModel | undefined> => {
		if (fallbackActive) {
			runtime.resolveFailureNotified = false;
			return fallbackActive;
		}
		let result = cached.get(stage);
		if (!result) {
			result = await runtime.resolveModel({
				model: ctx.model,
				modelRegistry: ctx.modelRegistry,
				hasUI: ctx.hasUI,
				ui: ctx.ui,
				signal: shutdownSignal,
			}, stage);
			if (shutdownSignal?.aborted) return undefined;
			cached.set(stage, result);
		}
		if (result.ok) {
			runtime.resolveFailureNotified = false;
			return workerHeadersFor(ctx, result);
		}
		debugLog(`${stage}.model_unavailable`, { reason: result.reason });
		if (!runtime.resolveFailureNotified && ctx.hasUI && ctx.ui) {
			ctx.ui.notify(`Observational memory: ${stage} skipped — ${result.reason}`, "warning");
			runtime.resolveFailureNotified = true;
		}
		return undefined;
	};

	const resolveFallback = async (stage: ConsolidationPhase, failed?: { provider?: string; id?: string }): Promise<ResolvedModel | undefined> => {
		if (fallbackActive) return fallbackActive;
		const resolveFallbackModel = runtime.resolveFallbackModel;
		if (typeof resolveFallbackModel !== "function") {
			debugLog(`${stage}.fallback_unavailable`, { reason: "runtime exposes no resolveFallbackModel" });
			return undefined;
		}
		const resolvedCtx: ResolveCtx = {
			model: ctx.model,
			modelRegistry: ctx.modelRegistry,
			hasUI: ctx.hasUI,
			ui: ctx.ui,
			signal: shutdownSignal,
		};
		fallbackExclude = failed;
		const result = await resolveFallbackModel.call(runtime, resolvedCtx, stage, failed);
		if (shutdownSignal?.aborted) return undefined;
		if (!result.ok) {
			debugLog(`${stage}.fallback_unavailable`, { reason: result.reason });
			return undefined;
		}
		const resolved = workerHeadersFor(ctx, { ...result, fallbackUsed: true });
		fallbackActive = resolved;
		debugLog(`${stage}.fallback_active`, {
			provider: (resolved.model as { provider?: string })?.provider,
			id: (resolved.model as { id?: string })?.id,
		});
		return resolved;
	};

	const rotate = async (stage: ConsolidationPhase, failedProvider: string, fallback: boolean): Promise<ResolvedModel | undefined> => {
		if (typeof runtime.rotateAccount !== "function") return undefined;
		const result = await runtime.rotateAccount({
			model: ctx.model,
			modelRegistry: ctx.modelRegistry,
			hasUI: ctx.hasUI,
			ui: ctx.ui,
			signal: shutdownSignal,
		}, stage, failedProvider, fallback, fallback ? fallbackExclude : undefined);
		if (shutdownSignal?.aborted) return undefined;
		if (!result.ok) {
			debugLog(`${stage}.rotation_exhausted`, { reason: result.reason });
			return undefined;
		}
		if (!fallback) {
			cached.set(stage, result);
			return workerHeadersFor(ctx, result);
		}
		fallbackActive = workerHeadersFor(ctx, { ...result, fallbackUsed: true });
		return fallbackActive;
	};

	return { shutdownSignal, resolve, resolveFallback, rotate };
}

/** Upper bound on account rotations in one stage run; the pool itself is the real limit. */
const MAX_ROTATIONS = 16;

/**
 * Run one worker stage against the resolved primary model, retrying once with the
 * configured fallback model when the call throws. A stage that already resolved
 * through the fallback (resolution-time fallback) is not retried again — its error
 * is final. The last error thrown is what the caller sees, so the existing
 * stream-error classification and failure recording stay intact. Usage is
 * summed per attempt; the returned run carries the attempt that succeeded.
 */
async function runStageWithFallback<T>(
	ctx: ConsolidationCtx,
	stage: ConsolidationPhase,
	resolved: ResolvedModel,
	resolver: ModelResolver,
	work: (model: ResolvedModel, onUsage: UsageSink) => Promise<T>,
	signal: AbortSignal | undefined,
	onFailure: FailureSink,
): Promise<StageRun<T>> {
	let rotations = 0;
	const attempt = async (worker: ResolvedModel): Promise<StageRun<T>> => {
		const usage = createUsageAccumulator();
		const value = await work(worker, usage.add);
		const run: StageRun<T> = { value, worker, usage: usage.total() };
		if (resolved.pooled === true || worker.pooled === true) run.rotations = rotations;
		return run;
	};
	// Attempt `start`, rotating to the next account of its pool (the stage's, or
	// the fallback's when `start` is the fallback) on a rate-limit, quota or auth
	// error. Throws the last error with `current` set to the account that raised it.
	let current = resolved;
	const runRotating = async (start: ResolvedModel): Promise<StageRun<T>> => {
		current = start;
		for (;;) {
			try {
				return await attempt(current);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (signal?.aborted || current.pooled !== true || !isRotatableError(message) || rotations >= MAX_ROTATIONS) throw error;
				const failedProvider = (current.model as { provider?: string })?.provider ?? "unknown";
				const next = await resolver.rotate(stage, failedProvider, current.fallbackUsed === true);
				if (!next || resolver.shutdownSignal?.aborted) throw error;
				rotations += 1;
				const nextProvider = (next.model as { provider?: string })?.provider;
				onFailure(current, error, nextProvider === undefined ? {} : { rotatedTo: nextProvider });
				debugLog(`${stage}.account_rotated`, { from: failedProvider, to: nextProvider, rotations });
				if (ctx.hasUI && ctx.ui) {
					ctx.ui.notify(
						`Observational memory: ${stage} account ${failedProvider} unavailable; rotating to ${nextProvider}`,
						"warning",
					);
				}
				current = next;
			}
		}
	};
	try {
		return await runRotating(resolved);
	} catch (primaryError) {
		// An aborted run (consolidateWhenIdle yielding to the session) is not a
		// model failure: retrying with the fallback would defeat the abort.
		if (signal?.aborted) throw primaryError;
		const failedModel = current.model as { provider?: string; id?: string } | undefined;
		const fallback = current.fallbackUsed === true ? undefined : await resolver.resolveFallback(stage, failedModel);
		if (resolver.shutdownSignal?.aborted) throw primaryError;
		if (!fallback) {
			onFailure(current, primaryError);
			throw primaryError;
		}
		onFailure(current, primaryError, { fallbackUsed: true });
		const message = primaryError instanceof Error ? primaryError.message : String(primaryError);
		debugLog(`${stage}.fallback_retry`, {
			primaryError: message,
			provider: (fallback.model as { provider?: string })?.provider,
			id: (fallback.model as { id?: string })?.id,
		});
		if (ctx.hasUI && ctx.ui) {
			ctx.ui.notify(
				`Observational memory: ${stage} failed (${message}); retrying with fallback model`,
				"warning",
			);
		}
		try {
			return await runRotating(fallback);
		} catch (fallbackError) {
			if (!signal?.aborted) onFailure(current, fallbackError);
			throw fallbackError;
		}
	}
}

export type ConsolidationTriggerHooks = {
	/**
	 * Called after an idle-mode consolidation run finishes (or is skipped) with
	 * the `agent_settled` extension context that launched it, so work that shares
	 * the settled event (proactive compaction) gets its turn afterwards.
	 */
	afterIdleConsolidation?: (ctx: unknown) => void;
};

export function registerConsolidationTrigger(pi: ExtensionAPI, runtime: Runtime, hooks: ConsolidationTriggerHooks = {}): void {
	// Each extension instance owns this signal. Pausing an idle worker must
	// leave credential checks and account failure handling in the open session.
	const shutdown = new AbortController();
	const idleMode = (ctx: ConsolidationCtx): boolean => {
		runtime.ensureConfig(ctx.cwd);
		return runtime.config.consolidateWhenIdle === true;
	};

	pi.on("agent_start", (_event: unknown, ctx: ConsolidationCtx) => {
		if (!idleMode(ctx)) {
			maybeLaunchConsolidation(pi, runtime, ctx, shutdown.signal);
			return;
		}
		// The session model is about to be called: get memory workers off the
		// shared server. Coverage markers are only appended on success, so an
		// aborted run simply retries after the next settled event.
		if (runtime.abortConsolidation?.()) {
			debugLog("consolidation.aborted", { reason: "agent_start" });
			if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
				"Observational memory: memory workers paused while the agent runs (consolidateWhenIdle)",
				"info",
			);
		}
	});
	pi.on("turn_end", (_event: unknown, ctx: ConsolidationCtx) => {
		if (idleMode(ctx)) return;
		maybeLaunchConsolidation(pi, runtime, ctx, shutdown.signal);
	});
	pi.on("agent_settled", (_event: unknown, ctx: ConsolidationCtx) => {
		if (!idleMode(ctx)) return;
		const launched = maybeLaunchConsolidation(pi, runtime, ctx, shutdown.signal);
		if (!hooks.afterIdleConsolidation) return;
		if (!launched) {
			hooks.afterIdleConsolidation(ctx);
			return;
		}
		void launched.finally(() => {
			if (!shutdown.signal.aborted) hooks.afterIdleConsolidation?.(ctx);
		});
	});
	pi.on("session_shutdown", (_event: unknown, ctx: ConsolidationCtx) => {
		// Every shutdown reason invalidates this extension instance after the hook.
		shutdown.abort();
		runtime.abortConsolidation();
		closeWorkerConnections(debugSessionMetadata(ctx).sessionId);
	});
}

function debugSessionMetadata(ctx: ConsolidationCtx): { sessionId?: string; sessionFile?: string } {
	try {
		return {
			sessionId: ctx.sessionManager.getSessionId?.(),
			sessionFile: ctx.sessionManager.getSessionFile?.(),
		};
	} catch {
		return {};
	}
}

/** Launch a consolidation run when any stage is due, on the config the calling hook just refreshed. Returns its promise, or undefined when nothing launched. */
function maybeLaunchConsolidation(pi: ExtensionAPI, runtime: Runtime, ctx: ConsolidationCtx, shutdownSignal: AbortSignal): Promise<void> | undefined {
	if (runtime.config.passive === true) return undefined;
	if (runtime.consolidationInFlight) return undefined;

	const entries = ctx.sessionManager.getBranch() as Entry[];
	if (!anyStageDue(entries, runtime, realContextTokens(ctx))) return undefined;

	const runId = `consolidation-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`;
	const consolidationCtx: ConsolidationCtx = {
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		ui: ctx.ui,
		model: ctx.model,
		modelRegistry: ctx.modelRegistry,
		getContextUsage: ctx.getContextUsage,
		sessionManager: ctx.sessionManager,
	};

	const sessionMetadata = debugSessionMetadata(ctx);
	return runtime.launchConsolidationTask(ctx, async () => withDebugLogContext({
		enabled: runtime.config.debugLog === true,
		cwd: ctx.cwd,
		...sessionMetadata,
		runId,
	}, async () => {
		await runConsolidationPipeline(pi, runtime, consolidationCtx, shutdownSignal);
	}));
}

function consolidationSignal(runtime: Runtime): AbortSignal | undefined {
	return runtime.consolidationAbortController?.signal;
}

function wasAborted(runtime: Runtime): boolean {
	return consolidationSignal(runtime)?.aborted === true;
}

export async function runConsolidationPipeline(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	shutdownSignal?: AbortSignal,
): Promise<void> {
	const resolver = makeModelResolver(runtime, ctx, shutdownSignal);

	runtime.consolidationPhase = "observer";
	try {
		const observerOutcome = await runObserverStage(pi, runtime, ctx, resolver);
		if (observerOutcome === "abort") return;
	} catch (error) {
		if (wasAborted(runtime)) return;
		debugLog("observer.error", { errorMessage: runtime.recordConsolidationStageError(ctx, "observer", error) });
		return;
	}
	if (wasAborted(runtime)) return;

	runtime.consolidationPhase = "reflector";
	let reflectorResult: ReflectorStageResult;
	try {
		reflectorResult = await runReflectorStage(pi, runtime, ctx, resolver);
		if (reflectorResult.outcome === "abort") return;
	} catch (error) {
		if (wasAborted(runtime)) return;
		debugLog("reflector.error", { errorMessage: runtime.recordConsolidationStageError(ctx, "reflector", error) });
		return;
	}
	if (wasAborted(runtime)) return;

	runtime.consolidationPhase = "dropper";
	try {
		await runDropperStage(pi, runtime, ctx, resolver, reflectorResult.sameRunReflections, reflectorResult.effectiveReflectionCoverageId);
	} catch (error) {
		if (wasAborted(runtime)) return;
		debugLog("dropper.error", { errorMessage: runtime.recordConsolidationStageError(ctx, "dropper", error) });
	}
}

async function runObserverStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
): Promise<StageOutcome> {
	const entries = ctx.sessionManager.getBranch() as Entry[];
	const currentTokens = realContextTokens(ctx);
	const sourceTokens = observerSourceTokens(entries);
	const providerTokens = currentTokens === undefined ? undefined : workerProviderGrowth(entries, OM_OBSERVATIONS_RECORDED, currentTokens);
	const tokens = Math.max(sourceTokens, providerTokens ?? 0);
	if (tokens < runtime.config.observeAfterTokens) return "continue";

	const sessionMetadata = debugSessionMetadata(ctx);
	const sessionIdentity = sessionMetadata.sessionId ?? sessionMetadata.sessionFile;
	const coverageId = latestCoverageMarkerId(entries, OM_OBSERVATIONS_RECORDED);

	// Deliberate-empty backoff (#23): an intentional "nothing to record" verdict
	// must not re-fire the observer every turn over the same span. Retry only
	// after another observeAfterTokens worth of new source tokens arrives, and
	// drop the backoff as soon as coverage advances.
	const backoff = runtime.observerEmptyBackoff;
	if (backoff) {
		// Check each clock against its own snapshot. An omission can make
		// provider growth unavailable between the empty attempt and this turn.
		const sourceGrowth = sourceTokens - backoff.sourceTokensAtEmpty;
		const providerGrowth = providerTokens !== undefined && backoff.providerTokensAtEmpty !== undefined
			? providerTokens - backoff.providerTokensAtEmpty : 0;
		if (
			sessionIdentity !== backoff.sessionIdentity
			|| coverageId !== backoff.coverageId
			|| Math.max(sourceGrowth, providerGrowth) >= runtime.config.observeAfterTokens
		) {
			runtime.observerEmptyBackoff = undefined;
		} else {
			debugLog("observer.empty_backoff", { sourceGrowth, providerGrowth, retryAfterTokens: runtime.config.observeAfterTokens });
			return "continue";
		}
	}

	// Resolve the model before building the chunk: the default chunk cap
	// derives from the resolved model's context window.
	const resolved = await resolver.resolve("observer");
	if (!resolved) return "abort";
	if (wasAborted(runtime)) {
		debugLog("observer.aborted", {});
		return "abort";
	}

	const lastCoverageIdx = latestCoverageIndex(entries, OM_OBSERVATIONS_RECORDED);
	const backlogEntries = sourceEntriesAfter(entries, lastCoverageIdx);

	// Budget the text that is actually sent to the observer, including source
	// labels and rendered message content. Complete entries are kept intact.
	// Only a first entry that cannot fit by itself is represented by a clearly
	// marked head/tail excerpt; the original ledger entry remains untouched.
	const contextWindow = observerChunkContextWindow(runtime, ctx, resolved);
	const maxChunkTokens = resolveObserverChunkMaxTokens(runtime.config, contextWindow);
	const {
		text: chunk,
		sourceEntryIds,
		estimatedTokens: chunkTokens,
		truncatedSourceEntryIds,
		coverage,
	} = serializeObserverInput(backlogEntries, entries, maxChunkTokens);
	if (!coverage) return "continue";
	const { coversUpToId, omittedOnly } = coverage;
	if (omittedOnly) {
		appendEntry(pi, OM_OBSERVER_SKIPPED, { coversUpToId });
		runtime.observerEmptyBackoff = undefined;
		return "continue";
	}

	if (sourceEntryIds.length < backlogEntries.length || truncatedSourceEntryIds.length > 0) {
		debugLog("observer.chunk_capped", {
			maxChunkTokens,
			backlogEntries: backlogEntries.length,
			backlogTokens: tokens,
			chunkEntries: sourceEntryIds.length,
			chunkTokens,
			truncatedSourceEntryIds,
		});
	}

	const fullMemory = fullProjection(entries);
	const memory = boundWorkerMemory(fullMemory.reflections, fullMemory.observations, resolveWorkerMemoryMaxTokens(runtime.config, contextWindow));
	const priorReflections = memory.reflections.map(reflectionToSummaryLine);
	const priorObservations = memory.observations.map(observationToSummaryLine);

	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
		`Observational memory: observer running on ~${chunkTokens.toLocaleString()}-token chunk`,
		"info",
	);
	debugLog("observer.start", {
		tokens,
		chunkTokens,
		coversUpToId,
		sourceEntryIds,
		sourceEntryCount: sourceEntryIds.length,
		priorReflections: priorReflections.length,
		priorObservations: priorObservations.length,
		omittedReflections: memory.omittedReflections,
		omittedObservations: memory.omittedObservations,
	});

	let observerRun: StageRun<Observation[] | undefined>;
	try {
		observerRun = await runStageWithFallback(ctx, "observer", resolved, resolver, (worker, onUsage) => runObserver({
			model: worker.model as any,
			apiKey: worker.apiKey,
			headers: worker.headers,
			env: worker.env,
			sessionId: runtime.config.workerPromptCacheKey ? debugSessionMetadata(ctx).sessionId : undefined,
			priorReflections,
			priorObservations,
			chunk,
			allowedSourceEntryIds: sourceEntryIds,
			maxTurns: runtime.config.agentMaxTurns,
			maxOutputTokens: runtime.config.agentMaxTokens,
			signal: consolidationSignal(runtime),
			thinkingLevel: workerThinkingLevel(runtime, "observer", worker),
			modelRegistry: ctx.modelRegistry,
			onUsage,
		}), consolidationSignal(runtime), workerFailureSink(pi, runtime, "observer"));
	} catch (error) {
		if (wasAborted(runtime)) {
			debugLog("observer.aborted", { coversUpToId });
			return "abort";
		}
		if (error instanceof ObserverStreamError) {
			// API/stream failure is not a clean empty (#32): surface it as a real
			// failure instead of the "no observations" path. Coverage stays put.
			runtime.recordConsolidationStageError(ctx, "observer", error);
			return "abort";
		}
		throw error;
	}
	if (wasAborted(runtime)) {
		debugLog("observer.aborted", { coversUpToId });
		return "abort";
	}
	const observations = observerRun.value;
	if (!observations || observations.length === 0) {
		// Deliberate empty: routine info, not a warning, and back off re-fires
		// over the same span (#23).
		debugLog("observer.empty", { coversUpToId });
		runtime.observerEmptyBackoff = { sessionIdentity, coverageId, sourceTokensAtEmpty: sourceTokens, providerTokensAtEmpty: providerTokens };
		if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
			"Observational memory: observer found nothing new in this chunk (coverage unchanged; will retry later)",
			"info",
		);
		return "continue";
	}
	runtime.observerEmptyBackoff = undefined;

	const data = buildObservationsRecordedData(observations, coversUpToId);
	if (!data) return "continue";
	debugLog("observer.records", {
		count: observations.length,
		observationTokens: observations.reduce((sum, observation) => sum + observation.tokenCount, 0),
		coversUpToId,
	});
	appendEntry(pi, OM_OBSERVATIONS_RECORDED, { ...data, worker: workerRecord(runtime, "observer", observerRun) });
	debugLog("observer.appended", { count: observations.length, coversUpToId });
	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
		`Observational memory: ${observations.length} observation${observations.length === 1 ? "" : "s"} recorded`,
		"info",
	);
	return "continue";
}

async function runReflectorStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
): Promise<ReflectorStageResult> {
	const entries = ctx.sessionManager.getBranch() as Entry[];
	const reflectionTokens = stageTokens(entries, OM_REFLECTIONS_RECORDED, realContextTokens(ctx), reflectorSourceTokens);
	if (reflectionTokens < runtime.config.reflectAfterTokens) return { outcome: "continue", sameRunReflections: [] };

	const observationCoverageId = latestCoverageMarkerId(entries, OM_OBSERVATIONS_RECORDED);
	if (!observationCoverageId) return { outcome: "continue", sameRunReflections: [] };

	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
		`Observational memory: reflector running (~${reflectionTokens.toLocaleString()} tokens)`,
		"info",
	);
	const resolved = await resolver.resolve("reflector");
	if (!resolved) return { outcome: "abort", sameRunReflections: [] };
	if (wasAborted(runtime)) {
		debugLog("reflector.aborted", {});
		return { outcome: "abort", sameRunReflections: [] };
	}

	const folded = foldLedger(entries);
	const reflectorRun = await runStageWithFallback(ctx, "reflector", resolved, resolver, (worker, onUsage) => {
		const reflectorMemory = boundWorkerMemory(
			folded.reflections,
			folded.activeObservations,
			resolveWorkerMemoryMaxTokens(runtime.config, (worker.model as { contextWindow?: number }).contextWindow),
		);
		return runReflector({
			model: worker.model as any,
			apiKey: worker.apiKey,
			headers: worker.headers,
			env: worker.env,
			sessionId: runtime.config.workerPromptCacheKey ? debugSessionMetadata(ctx).sessionId : undefined,
			reflections: reflectorMemory.reflections,
			observations: reflectorMemory.observations,
			maxTurns: runtime.config.agentMaxTurns,
			maxOutputTokens: runtime.config.agentMaxTokens,
			signal: consolidationSignal(runtime),
			thinkingLevel: workerThinkingLevel(runtime, "reflector", worker),
			modelRegistry: ctx.modelRegistry,
			onUsage,
		});
	}, consolidationSignal(runtime), workerFailureSink(pi, runtime, "reflector"));
	if (wasAborted(runtime)) {
		debugLog("reflector.aborted", {});
		return { outcome: "abort", sameRunReflections: [] };
	}
	const reflections = reflectorRun.value;
	if (!reflections) return { outcome: "continue", sameRunReflections: [] };

	const data = buildReflectionsRecordedData(reflections, observationCoverageId);
	if (!data) return { outcome: "continue", sameRunReflections: [] };
	appendEntry(pi, OM_REFLECTIONS_RECORDED, { ...data, worker: workerRecord(runtime, "reflector", reflectorRun) });
	return {
		outcome: "continue",
		sameRunReflections: reflections,
		effectiveReflectionCoverageId: data.coversUpToId,
	};
}

async function runDropperStage(
	pi: ExtensionAPI,
	runtime: Runtime,
	ctx: ConsolidationCtx,
	resolver: ModelResolver,
	sameRunReflections: Reflection[],
	sameRunReflectionCoverageId: string | undefined,
): Promise<StageOutcome> {
	if (!sameRunReflectionCoverageId || sameRunReflections.length === 0) {
		debugLog("dropper.waiting_for_reflection", { sameRunReflections: sameRunReflections.length });
		return "continue";
	}

	const entries = ctx.sessionManager.getBranch() as Entry[];
	const observationCoverageId = latestCoverageMarkerId(entries, OM_OBSERVATIONS_RECORDED);
	if (!observationCoverageId) return "continue";

	const folded = foldLedger(entries);
	const metrics = observationPoolMetrics(folded.activeObservations, runtime.config.observationsPoolTargetTokens);
	if (!metrics.ready) {
		debugLog("dropper.not_ready", {
			observationTokens: metrics.observationTokens,
			targetTokens: metrics.targetTokens,
			tokensOverTarget: metrics.tokensOverTarget,
			fullness: metrics.fullness,
			activeObservationCount: metrics.activeObservationCount,
			droppableCount: metrics.droppableCount,
			maxDropsAllowed: metrics.maxDropsAllowed,
		});
		return "continue";
	}
	debugLog("dropper.stage_start", {
		observationCoverageId,
		sameRunReflectionCoverageId,
		sameRunReflectionCount: sameRunReflections.length,
		activeObservationCount: metrics.activeObservationCount,
		observationTokens: metrics.observationTokens,
		targetTokens: metrics.targetTokens,
		tokensOverTarget: metrics.tokensOverTarget,
		fullness: metrics.fullness,
		maxDropsAllowed: metrics.maxDropsAllowed,
	});

	if (shouldNotifyWorker(runtime, ctx)) ctx.ui?.notify(
		`Observational memory: dropper running after reflection — active observation pool ~${metrics.observationTokens.toLocaleString()} / ${metrics.targetTokens.toLocaleString()} target tokens (${Math.round(metrics.fullness * 100).toLocaleString()}%)`,
		"info",
	);
	const resolved = await resolver.resolve("dropper");
	if (!resolved) return "abort";
	if (wasAborted(runtime)) {
		debugLog("dropper.aborted", {});
		return "abort";
	}

	const reflectionsForDropper = mergeReflections(folded.reflections, sameRunReflections);
	const dropperRun = await runStageWithFallback(ctx, "dropper", resolved, resolver, (worker, onUsage) => {
		// The dropper prunes old observations, so it sees the oldest ones that fit.
		const dropperMemory = boundWorkerMemory(
			reflectionsForDropper,
			folded.activeObservations,
			resolveWorkerMemoryMaxTokens(runtime.config, (worker.model as { contextWindow?: number }).contextWindow),
			{ observationsFrom: "oldest" },
		);
		return runDropper({
			model: worker.model as any,
			apiKey: worker.apiKey,
			headers: worker.headers,
			env: worker.env,
			sessionId: runtime.config.workerPromptCacheKey ? debugSessionMetadata(ctx).sessionId : undefined,
			reflections: dropperMemory.reflections,
			observations: dropperMemory.observations,
			targetTokens: runtime.config.observationsPoolTargetTokens,
			maxTurns: runtime.config.agentMaxTurns,
			maxOutputTokens: runtime.config.agentMaxTokens,
			signal: consolidationSignal(runtime),
			thinkingLevel: workerThinkingLevel(runtime, "dropper", worker),
			modelRegistry: ctx.modelRegistry,
			onUsage,
		});
	}, consolidationSignal(runtime), workerFailureSink(pi, runtime, "dropper"));
	if (wasAborted(runtime)) {
		debugLog("dropper.aborted", {});
		return "abort";
	}
	const droppedIds = dropperRun.value;
	const coversUpToId = earlierCoverageMarkerId(entries, observationCoverageId, sameRunReflectionCoverageId);
	const data = coversUpToId && droppedIds ? buildObservationsDroppedData(droppedIds, coversUpToId) : undefined;
	debugLog("dropper.append", {
		droppedIdsCount: droppedIds?.length ?? 0,
		coversUpToId,
		dataBuilt: data !== undefined,
		appended: data !== undefined,
	});
	if (data) appendEntry(pi, OM_OBSERVATIONS_DROPPED, { ...data, worker: workerRecord(runtime, "dropper", dropperRun) });
	return "continue";
}
