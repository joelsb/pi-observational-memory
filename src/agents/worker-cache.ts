import { cleanupSessionResources, type Model } from "@earendil-works/pi-ai";

const WORKER_STAGES = ["observer", "reflector", "dropper"] as const;
type WorkerStage = (typeof WORKER_STAGES)[number];

/** At most 49 characters for a UUID session: OpenAI keeps only the first 64. */
function workerCacheKey(stage: WorkerStage, sessionId: string): string {
	return `om-${stage}-${sessionId}`;
}

/**
 * Codex reuses a cached prompt only between calls sharing a `prompt_cache_key`,
 * which pi-ai derives from `sessionId`. Each stage has its own prompt, so each
 * gets its own key, never the session's: that one belongs to the chat.
 *
 * Anthropic charges 2x input for a 1-hour cache write and 1.25x for a 5-minute
 * one. A worker rereads its prompt only within its own run, so it always asks for
 * 5 minutes, even when PI_CACHE_RETENTION=long is set for the chat in this process.
 */
export function workerCacheOptions(model: Model<any>, stage: WorkerStage, sessionId: string | undefined): { sessionId?: string; cacheRetention?: "short" } {
	if (model.api === "anthropic-messages") return { cacheRetention: "short" };
	return sessionId && model.api === "openai-codex-responses" ? { sessionId: workerCacheKey(stage, sessionId) } : {};
}

/**
 * pi-ai keeps a Codex connection open per session id for five minutes after a
 * call, and pi closes only the chat's own on exit.
 */
export function closeWorkerConnections(sessionId: string | undefined): void {
	if (!sessionId) return;
	for (const stage of WORKER_STAGES) cleanupSessionResources(workerCacheKey(stage, sessionId));
}
