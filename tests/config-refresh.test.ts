import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAgents = vi.hoisted(() => ({
	runObserver: vi.fn(),
	runReflector: vi.fn(),
	runDropper: vi.fn(),
}));

vi.mock("../src/agents/observer/agent.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/agents/observer/agent.js")>()),
	runObserver: mockAgents.runObserver,
}));
vi.mock("../src/agents/reflector/agent.js", () => ({ runReflector: mockAgents.runReflector }));
vi.mock("../src/agents/dropper/agent.js", () => ({ runDropper: mockAgents.runDropper }));

import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { registerCompactionTrigger } from "../src/hooks/compaction-trigger.js";
import { registerConsolidationTrigger } from "../src/hooks/consolidation-trigger.js";
import { Runtime } from "../src/runtime.js";
import { observation, observationsRecordedEntry, rawMessage, type TestEntry } from "./fixtures/session.js";

let root: string;
let cwd: string;
let agentDir: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "om-config-refresh-"));
	cwd = join(root, "project");
	agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	for (const agent of Object.values(mockAgents)) agent.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

const globalSettings = () => join(agentDir, "settings.json");
const projectSettings = () => join(cwd, ".pi", "settings.json");

function writeSettings(memory: Record<string, unknown>, path = globalSettings()) {
	writeFileSync(path, JSON.stringify({ "observational-memory": { observeAfterTokens: 1, ...memory } }), "utf-8");
}

/** One running session: the real runtime, hooks and settings files; only the model calls are faked. */
function startSession() {
	let entries: TestEntry[] = [rawMessage("raw-0", "first message")];
	const handlers: Record<string, ((event: unknown, ctx: unknown) => unknown)[]> = {};
	const pi = {
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			(handlers[name] ??= []).push(handler);
		},
		appendEntry: (customType: string, data: unknown) => {
			entries = [...entries, { type: "custom", id: `om-${entries.length}`, parentId: null, timestamp: "2026-05-02T10:00:00.000Z", customType, data }];
		},
	};
	const runtime = new Runtime();
	registerConsolidationTrigger(pi as any, runtime);
	registerCompactionTrigger(pi as any, runtime);
	registerCompactionHook(pi as any, runtime);
	const ctx = {
		cwd,
		hasUI: false,
		model: { provider: "session", id: "session-model", contextWindow: 200_000 },
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id, contextWindow: 200_000 }),
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "key" }),
		},
		isIdle: () => true,
		compact: vi.fn(),
		sessionManager: { getBranch: () => entries, getSessionId: () => "session-1" },
	};
	const fire = (name: string, event?: unknown) => Promise.all((handlers[name] ?? []).map((handler) => handler(event, ctx)));
	return {
		runtime,
		fire,
		getEntries: () => entries,
		setEntries: (next: TestEntry[]) => {
			entries = next;
		},
		/** Add a source message, end the turn, and wait for the memory run it starts. */
		memoryRun: async () => {
			entries = [...entries, rawMessage(`raw-${entries.length}`, "another message")];
			void fire("turn_end");
			await runtime.consolidationPromise;
		},
	};
}

const observerTurns = () => mockAgents.runObserver.mock.calls.map(([args]) => args.maxTurns);

describe("settings changes in a running session", () => {
	it("uses changed settings from the next memory run", async () => {
		writeSettings({ agentMaxTurns: 3, model: { provider: "p", id: "old" } });
		const session = startSession();
		await session.memoryRun();

		writeSettings({ agentMaxTurns: 7, model: { provider: "p", id: "new" } });
		await session.memoryRun();

		expect(observerTurns()).toEqual([3, 7]);
		expect(mockAgents.runObserver.mock.calls.map(([args]) => args.model.id)).toEqual(["old", "new"]);
	});

	it("finishes a run, account rotation and fallback included, on the settings it started with", async () => {
		writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify({
			pools: [
				{ name: "a", baseProvider: "anthropic", members: ["anthropic", "anthropic-2"], enabled: true },
				{ name: "c", baseProvider: "openai-codex", members: ["openai-codex"], enabled: true },
			],
			chains: [
				{ name: "old-chain", enabled: true, entries: [{ pool: "a", model: "opus", enabled: true }] },
				{ name: "new-chain", enabled: true, entries: [{ pool: "c", model: "gpt", enabled: true }] },
			],
			tiers: [{ name: "sonnet", models: { anthropic: "sonnet", "openai-codex": "gpt" } }],
		}), "utf-8");
		writeSettings({
			reflectAfterTokens: 1, agentMaxTurns: 3, chain: "old-chain",
			observerModel: { tier: "sonnet" }, fallbackModel: { provider: "p", id: "old-fallback" },
		});
		const session = startSession();
		mockAgents.runObserver
			.mockImplementationOnce(async () => {
				writeSettings({
					reflectAfterTokens: 1, agentMaxTurns: 7, chain: "new-chain",
					observerModel: { tier: "sonnet" }, fallbackModel: { provider: "p", id: "new-fallback" },
				});
				await session.fire("turn_end");
				await session.fire("agent_start");
				await session.fire("agent_settled");
				await session.fire("session_before_compact", {
					preparation: { firstKeptEntryId: "raw-0", tokensBefore: 1 },
					branchEntries: session.getEntries(),
					signal: new AbortController().signal,
				});
				throw new Error("429 rate_limit_error");
			})
			.mockRejectedValueOnce(new Error("429 rate_limit_error"))
			.mockResolvedValueOnce([observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-0"], tokenCount: 10 })]);

		await session.memoryRun();

		expect(mockAgents.runObserver.mock.calls.map(([args]) => [args.model.provider, args.model.id, args.maxTurns])).toEqual([
			["anthropic", "sonnet", 3],
			["anthropic-2", "sonnet", 3],
			["p", "old-fallback", 3],
		]);
		expect(mockAgents.runReflector.mock.calls.map(([args]) => [args.model.id, args.maxTurns])).toEqual([["old-fallback", 3]]);

		await session.memoryRun();
		expect(observerTurns().at(-1)).toBe(7);
	});

	it("finishes a compaction catch-up on the settings it started with", async () => {
		writeSettings({ agentMaxTurns: 3, observerChunkMaxTokens: 256, passive: true });
		const session = startSession();
		await session.fire("turn_end");
		const entries = [
			rawMessage("u0", "covered"),
			observationsRecordedEntry("om-u0", {
				observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: ["u0"], tokenCount: 10 })],
				coversUpToId: "u0",
			}),
			rawMessage("u1", "x".repeat(4000)),
			rawMessage("u2", "y".repeat(4000)),
			rawMessage("u3", "kept"),
		];
		session.setEntries(entries);
		writeSettings({ agentMaxTurns: 5, observerChunkMaxTokens: 256, passive: true });
		mockAgents.runObserver
			.mockImplementationOnce(async () => {
				writeSettings({ agentMaxTurns: 7, observerChunkMaxTokens: 256, passive: true });
				await session.fire("turn_end");
				return [observation("bbbbbbbbbbbb", { sourceEntryIds: ["u1"], tokenCount: 10 })];
			})
			.mockResolvedValueOnce([observation("cccccccccccc", { sourceEntryIds: ["u2"], tokenCount: 10 })]);

		await session.fire("session_before_compact", {
			preparation: { firstKeptEntryId: "u3", tokensBefore: 1 },
			branchEntries: entries,
			signal: new AbortController().signal,
		});

		expect(observerTurns()).toEqual([5, 5]);
	});

	it.each([
		["half-written", (path: string) => writeFileSync(path, '{"observational-memory": {"agentMaxTurns": 7', "utf-8")],
		["empty", (path: string) => writeFileSync(path, "", "utf-8")],
		["not an object", (path: string) => writeFileSync(path, "null", "utf-8")],
		["missing", (path: string) => rmSync(path)],
	])("keeps the last good settings while a settings file is %s", async (_label, breakFile) => {
		writeFileSync(globalSettings(), JSON.stringify({
			compaction: { enabled: false },
			"observational-memory": { observeAfterTokens: 1, agentMaxTurns: 3 },
		}), "utf-8");
		writeSettings({ agentMaxTokens: 4096 }, projectSettings());
		const session = startSession();
		await session.memoryRun();

		breakFile(globalSettings());
		breakFile(projectSettings());
		await session.memoryRun();
		await session.memoryRun();

		expect(mockAgents.runObserver.mock.calls.map(([args]) => [args.maxTurns, args.maxOutputTokens])).toEqual([[3, 4096], [3, 4096], [3, 4096]]);
		expect(session.runtime.config.piAutoCompactionEnabled).toBe(false);

		writeSettings({ agentMaxTurns: 7 });
		await session.memoryRun();
		expect(observerTurns().at(-1)).toBe(7);
	});

	it("returns to the defaults when the settings block is removed from a valid file", async () => {
		writeSettings({ agentMaxTurns: 3 });
		const session = startSession();
		await session.memoryRun();

		writeFileSync(globalSettings(), JSON.stringify({ "observational-memory": { observeAfterTokens: 1 } }), "utf-8");
		await session.memoryRun();

		expect(observerTurns()).toEqual([3, 16]);
	});
});
