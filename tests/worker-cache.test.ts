import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { runDropper } from "../src/agents/dropper/agent.js";
import { runObserver } from "../src/agents/observer/agent.js";
import { runReflector } from "../src/agents/reflector/agent.js";
import { registerConsolidationTrigger } from "../src/hooks/consolidation-trigger.js";
import { observation, reflection } from "./fixtures/session.js";

const SESSION = "01a29d44-cc5b-75d1-b369-6ee09e62974e";
const CODEX = { api: "openai-codex-responses", provider: "openai-codex-2" };

/** Run one worker with a fake loop and return the session id its provider call would carry. */
async function sentSessionId(stage: "observer" | "reflector" | "dropper", model: object, sessionId?: string): Promise<string | undefined> {
	let config: { sessionId?: string } = {};
	const agentLoop = ((_prompts: unknown, _context: unknown, loopConfig: { sessionId?: string }) => {
		config = loopConfig;
		return { async *[Symbol.asyncIterator]() {}, result: async () => ({}) };
	}) as any;
	const common = { apiKey: "test", model: model as any, sessionId, agentLoop };
	const observations = [observation("aaaaaaaaaaaa", { relevance: "medium" }), observation("bbbbbbbbbbbb", { relevance: "low" })];
	if (stage === "observer") {
		await runObserver({ ...common, priorReflections: [], priorObservations: [], chunk: "[Source entry id: entry-a]\nHello.", allowedSourceEntryIds: ["entry-a"] });
	} else if (stage === "reflector") {
		await runReflector({ ...common, reflections: [], observations });
	} else {
		await runDropper({ ...common, reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])], observations, targetTokens: 20 });
	}
	return config.sessionId;
}

describe("worker prompt cache key", () => {
	it.each(["observer", "reflector", "dropper"] as const)("sends a stable per-session key for the %s on Codex", async (stage) => {
		const key = await sentSessionId(stage, CODEX, SESSION);
		expect(key).toBe(`om-${stage}-${SESSION}`);
		// OpenAI truncates longer keys, which would drop the end of the session id.
		expect(key!.length).toBeLessThanOrEqual(64);
	});

	it.each(["observer", "reflector", "dropper"] as const)("sends no key for the %s on other providers or without a session", async (stage) => {
		expect(await sentSessionId(stage, { api: "anthropic-messages", provider: "anthropic" }, SESSION)).toBeUndefined();
		expect(await sentSessionId(stage, CODEX)).toBeUndefined();
	});

	it("closes the workers' own provider connections on session shutdown", () => {
		const cleaned: (string | undefined)[] = [];
		const unregister = registerSessionResourceCleanup((id) => { cleaned.push(id); });
		const handlers: Record<string, (event: unknown, ctx: any) => void> = {};
		registerConsolidationTrigger({ on: vi.fn((name: string, cb: any) => { handlers[name] = cb; }) } as any, {} as any);
		handlers.session_shutdown?.({}, { sessionManager: { getSessionId: () => SESSION } });
		unregister();
		expect(cleaned).toEqual([`om-observer-${SESSION}`, `om-reflector-${SESSION}`, `om-dropper-${SESSION}`]);
	});
});
