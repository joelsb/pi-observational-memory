import { classifyWorkerError } from "../account-pool.js";
import type { WorkerFailureRecord } from "../session-ledger/types.js";

const FAILURE_MESSAGE_MAX_CHARS = 200;

/** The `om.worker.failed` data for one failed attempt: model, error class and a truncated error message only. */
export function workerFailureRecord(
	stage: WorkerFailureRecord["stage"],
	model: unknown,
	thinking: string,
	error: unknown,
	next: { rotatedTo?: string; fallbackUsed?: true } = {},
): WorkerFailureRecord {
	const { provider, id } = (model ?? {}) as { provider?: unknown; id?: unknown };
	const message = error instanceof Error ? error.message : String(error);
	return {
		stage,
		...(typeof provider === "string" ? { provider } : {}),
		...(typeof id === "string" ? { model: id } : {}),
		thinking,
		errorClass: classifyWorkerError(message),
		message: message.slice(0, FAILURE_MESSAGE_MAX_CHARS),
		...(next.rotatedTo !== undefined ? { rotatedTo: next.rotatedTo } : {}),
		...(next.fallbackUsed ? { fallbackUsed: true as const } : {}),
	};
}

/**
 * Token usage of one memory-worker run, summed over all of its assistant turns.
 * A field is present only when at least one turn reported it: never invented.
 * `cost` is pi-ai's `usage.cost.total`.
 */
export type WorkerUsage = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: number;
};

export type UsageSink = (usage: unknown) => void;

const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;

function finite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createUsageAccumulator(): { add: UsageSink; total: () => WorkerUsage | undefined } {
	const sum: WorkerUsage = {};
	let reported = false;
	const add: UsageSink = (usage) => {
		if (!usage || typeof usage !== "object") return;
		const record = usage as Record<string, unknown>;
		for (const field of TOKEN_FIELDS) {
			const value = finite(record[field]);
			if (value === undefined) continue;
			sum[field] = (sum[field] ?? 0) + value;
			reported = true;
		}
		const cost = record.cost && typeof record.cost === "object" ? finite((record.cost as Record<string, unknown>).total) : undefined;
		if (cost !== undefined) {
			sum.cost = (sum.cost ?? 0) + cost;
			reported = true;
		}
	};
	return { add, total: () => (reported ? { ...sum } : undefined) };
}

/**
 * Forward the usage of an assistant `message_end` event to `sink`. Only
 * `message_end` counts: `message_start`, `message_update` and `turn_end` carry
 * the same message and would count it twice.
 */
export function reportEventUsage(event: unknown, sink: UsageSink | undefined): void {
	if (!sink) return;
	const { type, message } = event as { type?: string; message?: { role?: string; usage?: unknown } };
	if (type === "message_end" && message?.role === "assistant" && message.usage) sink(message.usage);
}

/** The `worker` record a run writes on its ledger entry: stage, model, thinking and summed usage. */
export function workerRunRecord(
	stage: "observer" | "reflector" | "dropper",
	model: unknown,
	thinking: string,
	usage: WorkerUsage | undefined,
): { stage: typeof stage; provider?: string; model?: string; thinking: string; usage?: WorkerUsage } {
	const { provider, id } = (model ?? {}) as { provider?: unknown; id?: unknown };
	return {
		stage,
		...(typeof provider === "string" ? { provider } : {}),
		...(typeof id === "string" ? { model: id } : {}),
		thinking,
		...(usage ? { usage } : {}),
	};
}
