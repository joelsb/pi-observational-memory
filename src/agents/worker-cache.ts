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
 */
export function workerCacheOptions(model: Model<any>, stage: WorkerStage, sessionId: string | undefined): { sessionId?: string } {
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
