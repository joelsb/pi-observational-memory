import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { observationPoolMetrics } from "../agents/dropper/pool.js";
import type { StagePool } from "../account-pool.js";
import { type Config, isTierModel, MEMORY_STAGES, type MemoryStage, resolveCompactAfterTokens, stageModelConfig, stageThinking } from "../config.js";
import { compactionProgress as compactionProgressFor, progressLabel } from "../hooks/compaction-trigger.js";
import type { Runtime } from "../runtime.js";
import {
	diffProjection,
	foldLedger,
	fullProjection,
	observedTokensSinceLastCompaction,
	rawTokensSinceLastCompaction,
	rawTokensSinceObservationCoverage,
	observedTokensSinceReflectionCoverage,
	visibleProjection,
	type Entry,
} from "../session-ledger/index.js";

function pct(current: number, total: number): number {
	return total > 0 ? Math.round((current / total) * 100) : 0;
}

function tokenSum(items: { tokenCount: number }[]): number {
	return items.reduce((sum, item) => sum + item.tokenCount, 0);
}

function addedSuffix(count: number): string | undefined {
	return count > 0 ? `+${count.toLocaleString()}` : undefined;
}

function removedSuffix(count: number): string | undefined {
	return count > 0 ? `-${count.toLocaleString()}` : undefined;
}

function appendSuffixes(line: string, suffixes: (string | undefined)[]): string {
	const rendered = suffixes.filter((suffix): suffix is string => suffix !== undefined);
	return rendered.length > 0 ? `${line} ${rendered.join(" ")}` : line;
}

const STAGE_LABELS: Record<MemoryStage, string> = { observer: "Observer: ", reflector: "Reflector:", dropper: "Dropper:  " };

/** One status line per stage: the configured model it resolves to (stage key, then `model`, then the session model) and its thinking level. */
export function stageModelLines(
	config: Config,
	sessionModel: unknown,
	modelRegistry: unknown,
	stagePool?: (stage: MemoryStage) => StagePool | undefined,
): string[] {
	const find = (modelRegistry as { find?: (provider: string, id: string) => unknown } | undefined)?.find;
	const session = sessionModel as { provider?: string; id?: string } | undefined;
	const sessionName = session?.provider && session?.id ? `${session.provider}/${session.id}` : "none";
	return MEMORY_STAGES.map((stage) => {
		const thinking = stageThinking(config, stage);
		const configured = stageModelConfig(config, stage);
		if (isTierModel(configured)) {
			const pool = stagePool?.(stage);
			if (!pool) return `${STAGE_LABELS[stage]} tier ${configured.tier} (no multi-pass.json, using model or session model, thinking ${thinking})`;
			const order = pool.candidates.map((candidate) => `${candidate.provider}/${candidate.id}`).join(" > ") || "no accounts";
			const skipped = pool.skipped.length > 0
				? `; skipped ${pool.skipped.map((skip) => `${skip.provider} (${skip.reason})`).join(", ")}`
				: "";
			return `${STAGE_LABELS[stage]} tier ${configured.tier} on chain ${pool.chain ?? "none"} (thinking ${thinking}): ${order}${skipped}`;
		}
		const target = configured;
		if (!target) return `${STAGE_LABELS[stage]} ${sessionName} (session model, thinking ${thinking})`;
		const missing = typeof find === "function" && !find.call(modelRegistry, target.provider, target.id);
		return `${STAGE_LABELS[stage]} ${target.provider}/${target.id} (${missing ? "not found in registry, " : ""}thinking ${thinking})`;
	});
}

export function registerStatusCommand(pi: ExtensionAPI, runtime: Runtime): void {
	pi.registerCommand("om:status", {
		description: "Show observational memory status",
		handler: async (_args, ctx) => {
			runtime.ensureConfig(ctx.cwd);
			const entries = ctx.sessionManager.getBranch() as Entry[];
			const folded = foldLedger(entries);
			const visible = visibleProjection(entries);
			const full = fullProjection(entries);
			const drift = diffProjection(visible, full);

			const visibleObservationTokens = tokenSum(visible.observations);
			const visibleReflectionTokens = tokenSum(visible.reflections);
			const activeObservationPool = observationPoolMetrics(folded.activeObservations, runtime.config.observationsPoolTargetTokens);
			const observationLine = appendSuffixes(
				`Observations: ${folded.observations.length} recorded / ${folded.droppedObservationIds.size} dropped / ${folded.activeObservations.length} active / ${visible.observations.length} visible`,
				[
					addedSuffix(drift.observationsOnlyInFull.length),
					removedSuffix(drift.droppedOnlyInFull.length),
				],
			);
			const reflectionLine = appendSuffixes(
				`Reflections:  ${folded.reflections.length} recorded / ${visible.reflections.length} visible`,
				[addedSuffix(drift.reflectionsOnlyInFull.length)],
			);
			const obsProgress = rawTokensSinceObservationCoverage(entries);
			const reflectionProgress = observedTokensSinceReflectionCoverage(entries);
			const compactionProgress = compactionProgressFor(runtime, entries);
			const unobservedSinceCompaction = Math.max(0, rawTokensSinceLastCompaction(entries) - observedTokensSinceLastCompaction(entries));
			const contextWindow = typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : undefined;
			const compactThreshold = resolveCompactAfterTokens(runtime.config, contextWindow);

			const passiveLines = runtime.config.passive === true
				? [
					"── Mode ──",
					"Passive: automatic memory workers and auto-compaction disabled; manual/Pi compaction, commands, and recall remain active",
					"",
				]
				: [];

			const lines = [
				...passiveLines,
				"── Memory ──",
				observationLine,
				reflectionLine,
				"",
				"── Activity ──",
				`Next observation: ~${obsProgress.toLocaleString()} / ${runtime.config.observeAfterTokens.toLocaleString()} tokens (${pct(obsProgress, runtime.config.observeAfterTokens)}%)`,
				`Next reflection:  ~${reflectionProgress.toLocaleString()} / ${runtime.config.reflectAfterTokens.toLocaleString()} observed tokens (${pct(reflectionProgress, runtime.config.reflectAfterTokens)}%)`,
				`Next compaction:  ~${compactionProgress.toLocaleString()} / ${compactThreshold.toLocaleString()} ${progressLabel(runtime)} source tokens (${pct(compactionProgress, compactThreshold)}%)`,
				`Observer backlog: ~${unobservedSinceCompaction.toLocaleString()} unobserved source tokens since the compaction boundary`,
				`Visible observation pool: ~${visibleObservationTokens.toLocaleString()} / ${runtime.config.observationsPoolMaxTokens.toLocaleString()} tokens (${pct(visibleObservationTokens, runtime.config.observationsPoolMaxTokens)}%)`,
				`Active observation pool: ~${activeObservationPool.observationTokens.toLocaleString()} / ${runtime.config.observationsPoolTargetTokens.toLocaleString()} target tokens (${pct(activeObservationPool.observationTokens, runtime.config.observationsPoolTargetTokens)}%)`,
				`Reflection pool:         ~${visibleReflectionTokens.toLocaleString()} tokens`,
				"",
				"── Models ──",
				...stageModelLines(
					runtime.config,
					ctx.model,
					ctx.modelRegistry,
					typeof runtime.stagePool === "function" ? (stage) => runtime.stagePool(stage) : undefined,
				),
			];

			if (runtime.consolidationInFlight || runtime.compactInFlight || runtime.compactHookInFlight) {
				lines.push("", "── In flight ──");
				if (runtime.consolidationInFlight) {
					const phase = runtime.consolidationPhase ? ` (${runtime.consolidationPhase})` : "";
					lines.push(`Consolidation: running${phase}`);
				}
				if (runtime.compactInFlight) lines.push("Auto-compaction: running");
				if (runtime.compactHookInFlight) lines.push("Compaction hook: running");
			}

			if (runtime.lastObserverError || runtime.lastReflectorError || runtime.lastDropperError) {
				lines.push("", "── Last error ──");
				if (runtime.lastObserverError) lines.push(`Observer: ${runtime.lastObserverError}`);
				if (runtime.lastReflectorError) lines.push(`Reflector: ${runtime.lastReflectorError}`);
				if (runtime.lastDropperError) lines.push(`Dropper: ${runtime.lastDropperError}`);
			}

			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
