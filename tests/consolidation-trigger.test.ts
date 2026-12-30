import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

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

import { ObserverStreamError } from "../src/agents/observer/agent.js";
import { recallObservationTool } from "../src/tools/recall-observation.js";
import { registerConsolidationTrigger } from "../src/hooks/consolidation-trigger.js";
import observationalMemory from "../src/index.js";
import { Runtime } from "../src/runtime.js";
import {
	OM_OBSERVATIONS_DROPPED,
	OM_OBSERVATIONS_RECORDED,
	OM_REFLECTIONS_RECORDED,
} from "../src/session-ledger/index.js";
import {
	compactionEntry,
	observation,
	piSkillBlock,
	observationsDroppedEntry,
	observationsRecordedEntry,
	rawMessage,
	reflection,
	reflectionsRecordedEntry,
	textCustomMessage,
	type TestEntry,
} from "./fixtures/session.js";

beforeEach(() => {
	mockAgents.runObserver.mockReset();
	mockAgents.runReflector.mockReset();
	mockAgents.runDropper.mockReset();
	mockAgents.runObserver.mockResolvedValue(undefined);
	mockAgents.runReflector.mockResolvedValue(undefined);
	mockAgents.runDropper.mockResolvedValue(undefined);
});

function setup(args: {
	entries: TestEntry[];
	observeAfterTokens?: number;
	reflectAfterTokens?: number;
	observerChunkMaxTokens?: number;
	observationsPoolMaxTokens?: number;
	observationsPoolTargetTokens?: number;
	workerMemoryMaxTokens?: number;
	showWorkerNotifications?: boolean;
	passive?: boolean;
	consolidationInFlight?: boolean;
	appendEntryReturnsId?: boolean;
	sessionId?: string;
	consolidateWhenIdle?: boolean;
	workerPromptCacheKey?: boolean;
	afterIdleConsolidation?: (ctx: unknown) => void;
}) {
	let entries = [...args.entries];
	let sessionId = args.sessionId ?? "session-1";
	const handlers: Record<string, ((event: unknown, ctx: any) => void) | undefined> = {};
	const pi = {
		on: vi.fn((eventName: string, cb: (event: unknown, ctx: any) => void) => {
			handlers[eventName] = cb;
		}),
		appendEntry: vi.fn((customType: string, data: unknown) => {
			const id = `appended-${pi.appendEntry.mock.calls.length}`;
			entries = [...entries, { type: "custom", id, parentId: entries.at(-1)?.id ?? null, timestamp: "2026-05-02T10:00:00.000Z", customType, data }];
			return args.appendEntryReturnsId === false ? undefined : id;
		}),
	};
	let launchedWork: (() => Promise<void>) | undefined;
	let resolveLaunched: (() => void) | undefined;
	const runtime = {
		config: {
			showWorkerNotifications: args.showWorkerNotifications ?? true,
			passive: args.passive ?? false,
			consolidateWhenIdle: args.consolidateWhenIdle ?? false,
			workerPromptCacheKey: args.workerPromptCacheKey ?? false,
			debugLog: false,
			observeAfterTokens: args.observeAfterTokens ?? 1,
			reflectAfterTokens: args.reflectAfterTokens ?? 1,
			observerChunkMaxTokens: args.observerChunkMaxTokens,
			workerMemoryMaxTokens: args.workerMemoryMaxTokens,
			observationsPoolMaxTokens: args.observationsPoolMaxTokens ?? 100,
			observationsPoolTargetTokens: args.observationsPoolTargetTokens ?? Math.floor((args.observationsPoolMaxTokens ?? 100) / 2),
			agentMaxTurns: 9,
			agentMaxTokens: 32000,
			model: { provider: "anthropic", id: "memory", thinking: "minimal" },
		},
		consolidationInFlight: args.consolidationInFlight ?? false,
		consolidationAbortController: undefined as AbortController | undefined,
		abortConsolidation: vi.fn(() => {
			if (!runtime.consolidationInFlight || !runtime.consolidationAbortController) return false;
			runtime.consolidationAbortController.abort();
			return true;
		}),
		consolidationPhase: undefined as "observer" | "reflector" | "dropper" | undefined,
		resolveFailureNotified: false,
		lastObserverError: undefined as string | undefined,
		lastReflectorError: undefined as string | undefined,
		lastDropperError: undefined as string | undefined,
		ensureConfig: vi.fn(),
		resolveModel: vi.fn(async () => ({ ok: true, model: { reasoning: true }, apiKey: "key", headers: { h: "v" } })),
		resolveFallbackModel: vi.fn(async () => ({ ok: false, reason: "no fallback model configured" })),
		launchConsolidationTask: vi.fn((_ctx, work) => {
			runtime.consolidationInFlight = true;
			runtime.consolidationAbortController = new AbortController();
			launchedWork = work;
			// Resolve when the test drives the work via runLaunchedWork().
			return new Promise<void>((resolve) => {
				resolveLaunched = () => {
					runtime.consolidationInFlight = false;
					resolve();
				};
			});
		}),
		recordConsolidationStageError: vi.fn((ctx, phase: "observer" | "reflector" | "dropper", error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			if (phase === "observer") runtime.lastObserverError = message;
			if (phase === "reflector") runtime.lastReflectorError = message;
			if (phase === "dropper") runtime.lastDropperError = message;
			ctx.ui?.notify(`Observational memory: ${phase} failed: ${message}`, "warning");
			return message;
		}),
	};
	registerConsolidationTrigger(pi as any, runtime as any, { afterIdleConsolidation: args.afterIdleConsolidation });
	if (!handlers.agent_start) throw new Error("agent_start consolidation handler not registered");
	if (!handlers.turn_end) throw new Error("turn_end consolidation handler not registered");
	if (!handlers.agent_settled) throw new Error("agent_settled consolidation handler not registered");
	const ctx = {
		cwd: "/tmp/project",
		hasUI: true,
		ui: { notify: vi.fn() },
		model: { provider: "session" },
		modelRegistry: {},
		sessionManager: {
			getBranch: () => entries,
			getSessionId: () => sessionId,
		},
	};
	return {
		pi,
		runtime,
		ctx,
		fire: (eventName = "turn_end") => handlers[eventName]!(undefined, ctx),
		fireAgentStart: () => handlers.agent_start!(undefined, ctx),
		fireTurnEnd: () => handlers.turn_end!(undefined, ctx),
		runLaunchedWork: async () => {
			try {
				await launchedWork?.();
			} finally {
				resolveLaunched?.();
			}
		},
		fireAgentSettled: () => handlers.agent_settled!(undefined, ctx),
		addEntries: (...more: TestEntry[]) => {
			entries = [...entries, ...more];
		},
		setSessionId: (next: string) => {
			sessionId = next;
		},
		getEntries: () => entries,
	};
}

function shutdownHost(entries: TestEntry[] = [textCustomMessage("raw-1", "aaaaaaaa")]) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
	const pi = {
		on: (type: string, handler: (event: unknown, ctx: unknown) => void) => handlers.set(type, handler),
		appendEntry: vi.fn(),
		events: { emit: vi.fn() },
		registerCommand: vi.fn(),
		registerTool: vi.fn(),
	};
	const ctx = {
		cwd: "/tmp/project",
		hasUI: true,
		ui: { notify: vi.fn() },
		model: { provider: "primary", id: "model" },
		modelRegistry: {
			find: vi.fn((provider: string, id: string) => ({ provider, id })),
			getApiKeyAndHeaders: vi.fn(async (_model: { provider: string; id: string }): Promise<{ ok: boolean; apiKey?: string }> => ({ ok: true, apiKey: "key" })),
			refresh: vi.fn(async (_options: { signal: AbortSignal }): Promise<void> => {}),
			hasConfiguredAuth: vi.fn(() => false),
		},
		sessionManager: { getBranch: () => entries },
	};
	return {
		pi, ctx,
		emit: (type: string, details?: object) => handlers.get(type)!({ type, ...details }, ctx),
	};
}

function setupShutdown(entries?: TestEntry[]) {
	const runtime = new Runtime();
	vi.spyOn(runtime, "ensureConfig").mockImplementation(() => {});
	runtime.config = { ...runtime.config, observeAfterTokens: 1, reflectAfterTokens: 1, showWorkerNotifications: false };
	const { pi, ctx, emit } = shutdownHost(entries);
	registerConsolidationTrigger(pi as any, runtime);
	return {
		runtime, pi, ctx,
		turnEnd: () => {
			emit("turn_end");
			return runtime.consolidationPromise!;
		},
		agentStart: () => emit("agent_start"),
		agentSettled: () => {
			emit("agent_settled");
			return runtime.consolidationPromise!;
		},
		shutdown: (reason = "quit") => emit("session_shutdown", { reason }),
	};
}

function configureWorkerPool(runtime: Runtime): string {
	const agentDir = mkdtempSync(join(tmpdir(), "om-shutdown-"));
	runtime.agentDir = agentDir;
	runtime.config.observerModel = { tier: "small" };
	writeFileSync(join(agentDir, "multi-pass.json"), JSON.stringify({
		pools: [{ name: "pool", baseProvider: "primary", members: ["primary", "secondary"] }],
		chains: [{ name: "chain", entries: [{ pool: "pool" }] }],
		tiers: [{ name: "small", models: { primary: "model" } }],
	}));
	return agentDir;
}

function pendingWorker(agent: typeof mockAgents.runObserver) {
	let rejectCall!: (error: Error) => void;
	const started = new Promise<AbortSignal>((resolve) => {
		agent.mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
			resolve(signal);
			return new Promise((_resolve, reject) => { rejectCall = reject; });
		});
	});
	return { started, reject: () => rejectCall(new Error("429 rate limited")) };
}

describe("shutdown of background consolidation", () => {
	it("cancels the observer already streaming when print mode quits without failing over or writing memory", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		const observer = pendingWorker(mockAgents.runObserver);
		const run = turnEnd();
		const signal = await observer.started;
		shutdown();
		observer.reject();
		await run;

		expect(signal.aborted).toBe(true);
		expect(ctx.modelRegistry.getApiKeyAndHeaders.mock.calls).toEqual([[{ provider: "primary", id: "model" }]]);
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("cancels the reflector already streaming at shutdown without saving or starting another stage", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown([
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
		]);
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		const reflector = pendingWorker(mockAgents.runReflector);
		const run = turnEnd();
		const signal = await reflector.started;
		shutdown("reload");
		reflector.reject();
		await run;

		expect(signal.aborted).toBe(true);
		expect(ctx.modelRegistry.getApiKeyAndHeaders.mock.calls).toEqual([[{ provider: "primary", id: "model" }]]);
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("cancels the dropper already streaming at shutdown without dropping memory or retrying", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const ref = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown([
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
		]);
		runtime.config.observationsPoolTargetTokens = 5;
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		mockAgents.runReflector.mockResolvedValueOnce([ref]);
		const dropper = pendingWorker(mockAgents.runDropper);
		const run = turnEnd();
		const signal = await dropper.started;
		shutdown("fork");
		dropper.reject();
		await run;

		expect(signal.aborted).toBe(true);
		expect(ctx.modelRegistry.getApiKeyAndHeaders.mock.calls).toEqual([
			[{ provider: "primary", id: "model" }], [{ provider: "primary", id: "model" }],
		]);
		expect(pi.appendEntry.mock.calls).toEqual([["om.reflections.recorded", {
			coversUpToId: "raw-1", reflections: [ref], worker: expect.any(Object),
		}]]);
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("does not start the next stage when shutdown arrives between stages", async () => {
		const prior = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-0"], tokenCount: 10 });
		const next = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown([
			textCustomMessage("raw-0", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [prior], coversUpToId: "raw-0" }),
			textCustomMessage("raw-1", "bbbb"),
		]);
		runtime.config.showWorkerNotifications = true;
		mockAgents.runObserver.mockResolvedValueOnce([next]);
		pi.appendEntry.mockImplementationOnce(() => queueMicrotask(() => shutdown("resume")));
		await turnEnd();

		expect(pi.appendEntry.mock.calls).toEqual([["om.observations.recorded", {
			coversUpToId: "raw-1", observations: [next], worker: expect.any(Object),
		}]]);
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("reflector running"), "info");
		expect(mockAgents.runReflector).not.toHaveBeenCalled();
	});

	it("still saves the observation after a normal turn in an open session", async () => {
		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		const { pi, turnEnd } = setupShutdown();
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		await turnEnd();

		expect(pi.appendEntry.mock.calls).toEqual([["om.observations.recorded", {
			coversUpToId: "raw-1", observations: [obs], worker: expect.any(Object),
		}]]);
	});

	it("starts and saves memory in a new session after shutting down the old one in the same process", async () => {
		const config = vi.spyOn(Runtime.prototype, "ensureConfig").mockImplementation(function (this: Runtime) {
			this.config = { ...this.config, observeAfterTokens: 1, reflectAfterTokens: 999, showWorkerNotifications: false };
		});
		try {
			const first = shutdownHost();
			const observer = pendingWorker(mockAgents.runObserver);
			observationalMemory(first.pi as any);
			first.emit("turn_end");
			const signal = await observer.started;
			first.emit("session_shutdown", { reason: "new" });
			observer.reject();

			const second = shutdownHost([textCustomMessage("other", "bbbbbbbb")]);
			const obs = observation("bbbbbbbbbbbb", { sourceEntryIds: ["other"], tokenCount: 10 });
			mockAgents.runObserver.mockResolvedValueOnce([obs]);
			observationalMemory(second.pi as any);
			second.emit("turn_end");
			await vi.waitFor(() => expect(second.pi.appendEntry.mock.calls).toEqual([["om.observations.recorded", {
				coversUpToId: "other", observations: [obs], worker: expect.any(Object),
			}]]), { timeout: 100 });
			expect(signal.aborted).toBe(true);
			expect(first.pi.appendEntry).not.toHaveBeenCalled();
		} finally {
			config.mockRestore();
		}
	});

	it("finishes at shutdown while primary auth is pending before the first worker request", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		let releaseAuth!: () => void;
		ctx.modelRegistry.getApiKeyAndHeaders.mockImplementationOnce(() => new Promise((resolve) => {
			releaseAuth = () => resolve({ ok: false, apiKey: "" });
		}));
		const run = turnEnd();
		shutdown();
		try {
			await vi.waitFor(() => expect(runtime.consolidationInFlight).toBe(false), { timeout: 100 });
		} finally {
			releaseAuth();
			await run;
		}

		expect(ctx.modelRegistry.getApiKeyAndHeaders.mock.calls).toEqual([[{ provider: "primary", id: "model" }]]);
		expect(mockAgents.runObserver).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("cancels the fallback stream without a second failure record or warning", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		mockAgents.runObserver.mockRejectedValueOnce(new Error("primary unavailable"));
		const fallback = pendingWorker(mockAgents.runObserver);
		const run = turnEnd();
		const signal = await fallback.started;
		shutdown("new");
		fallback.reject();
		await run;

		expect(signal.aborted).toBe(true);
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
		expect(pi.appendEntry.mock.calls).toEqual([["om.worker.failed", expect.objectContaining({
			message: "primary unavailable", fallbackUsed: true,
		})]]);
		expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
	});

	it("finishes at shutdown while fallback auth is pending without retrying or recording failure", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		mockAgents.runObserver.mockRejectedValueOnce(new Error("primary unavailable"));
		let releaseAuth!: () => void;
		const authStarted = new Promise<void>((started) => {
			ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValueOnce({ ok: true, apiKey: "key" });
			ctx.modelRegistry.getApiKeyAndHeaders.mockImplementationOnce(() => new Promise((resolve) => {
				releaseAuth = () => resolve({ ok: true, apiKey: "fallback-key" });
				started();
			}));
		});
		const run = turnEnd();
		await authStarted;
		shutdown();
		try {
			await vi.waitFor(() => expect(runtime.consolidationInFlight).toBe(false), { timeout: 100 });
		} finally {
			releaseAuth();
			await run;
		}

		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("cancels the availability refresh when shutdown interrupts an ambient credential check", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValueOnce({ ok: true });
		let releaseRefresh!: () => void;
		const refreshStarted = new Promise<AbortSignal>((started) => {
			ctx.modelRegistry.refresh.mockImplementationOnce(({ signal }) => new Promise((resolve) => {
				releaseRefresh = resolve;
				started(signal);
			}));
		});
		const run = turnEnd();
		const signal = await refreshStarted;
		shutdown();
		try {
			await vi.waitFor(() => expect(runtime.consolidationInFlight).toBe(false), { timeout: 100 });
			expect(signal.aborted).toBe(true);
		} finally {
			releaseRefresh();
			await run;
		}

		expect(mockAgents.runObserver).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("finishes at shutdown while rotating accounts without cooling down the failed account", async () => {
		const { runtime, pi, ctx, turnEnd, shutdown } = setupShutdown();
		const agentDir = configureWorkerPool(runtime);
		mockAgents.runObserver.mockRejectedValueOnce(new Error("429 rate limited"));
		let releaseAuth!: () => void;
		const authStarted = new Promise<void>((started) => {
			ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValueOnce({ ok: true, apiKey: "key" });
			ctx.modelRegistry.getApiKeyAndHeaders.mockImplementationOnce(() => new Promise((resolve) => {
				releaseAuth = () => resolve({ ok: true, apiKey: "secondary-key" });
				started();
			}));
		});
		const run = turnEnd();
		try {
			await authStarted;
			shutdown();
			await vi.waitFor(() => expect(runtime.consolidationInFlight).toBe(false), { timeout: 100 });
			expect(runtime.accountFailedAt.size).toBe(0);
		} finally {
			releaseAuth?.();
			await run;
			rmSync(agentDir, { recursive: true });
		}

		expect(ctx.modelRegistry.getApiKeyAndHeaders.mock.calls).toEqual([
			[{ provider: "primary", id: "model" }], [{ provider: "secondary", id: "model" }],
		]);
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});
});

describe("idle pause preserves account handling", () => {
	it("finishes an ambient credential check during a pause and saves on the next idle run", async () => {
		const { runtime, pi, ctx, agentStart, agentSettled } = setupShutdown();
		runtime.config.consolidateWhenIdle = true;
		ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValue({ ok: true });
		let releaseRefresh!: () => void;
		const refreshStarted = new Promise<void>((started) => {
			ctx.modelRegistry.refresh.mockImplementationOnce(({ signal }) => new Promise((resolve) => {
				releaseRefresh = () => {
					if (!signal.aborted) ctx.modelRegistry.hasConfiguredAuth.mockReturnValue(true);
					resolve();
				};
				started();
			}));
		});
		const paused = agentSettled();
		await refreshStarted;
		agentStart();
		releaseRefresh();
		await paused;
		expect(mockAgents.runObserver).not.toHaveBeenCalled();

		const obs = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		await agentSettled();
		expect(pi.appendEntry.mock.calls).toEqual([["om.observations.recorded", {
			coversUpToId: "raw-1", observations: [obs], worker: expect.any(Object),
		}]]);
		expect(ctx.modelRegistry.refresh).toHaveBeenCalledTimes(1);
	});

	it("keeps the cooldown and 429 failure record when paused during account rotation", async () => {
		const { runtime, pi, ctx, agentStart, agentSettled } = setupShutdown();
		const agentDir = configureWorkerPool(runtime);
		runtime.config.consolidateWhenIdle = true;
		mockAgents.runObserver.mockRejectedValueOnce(new Error("429 rate limited"));
		let releaseAuth!: () => void;
		const authStarted = new Promise<void>((started) => {
			ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValueOnce({ ok: true, apiKey: "key" });
			ctx.modelRegistry.getApiKeyAndHeaders.mockImplementationOnce(() => new Promise((resolve) => {
				releaseAuth = () => resolve({ ok: true, apiKey: "secondary-key" });
				started();
			}));
		});
		try {
			const paused = agentSettled();
			await authStarted;
			agentStart();
			releaseAuth();
			await paused;
			expect(runtime.accountFailedAt.has("primary")).toBe(true);
			expect(pi.appendEntry.mock.calls).toEqual([["om.worker.failed", expect.objectContaining({
				provider: "primary", errorClass: "429", rotatedTo: "secondary",
			})]]);
		} finally {
			rmSync(agentDir, { recursive: true });
		}
	});

	it("reports the rejected token when paused during fallback auth", async () => {
		const { runtime, pi, ctx, agentStart, agentSettled } = setupShutdown();
		runtime.config.consolidateWhenIdle = true;
		runtime.config.fallbackModel = { provider: "fallback", id: "model" };
		mockAgents.runObserver.mockRejectedValueOnce(new Error("401 unauthorized"));
		let releaseAuth!: () => void;
		const authStarted = new Promise<void>((started) => {
			ctx.modelRegistry.getApiKeyAndHeaders.mockResolvedValueOnce({ ok: true, apiKey: "key" });
			ctx.modelRegistry.getApiKeyAndHeaders.mockImplementationOnce(() => new Promise((resolve) => {
				releaseAuth = () => resolve({ ok: true, apiKey: "fallback-key" });
				started();
			}));
		});
		const paused = agentSettled();
		await authStarted;
		agentStart();
		releaseAuth();
		await paused;

		expect(pi.events.emit.mock.calls).toEqual([["multi-pass:access-token-rejected", { provider: "primary" }]]);
		expect(pi.appendEntry.mock.calls).toEqual([["om.worker.failed", expect.objectContaining({
			provider: "primary", errorClass: "auth", fallbackUsed: true,
		})]]);
	});
});

describe("V3 consolidation trigger", () => {
	const obsA = observation("aaaaaaaaaaaa", { sourceEntryIds: ["raw-1"], tokenCount: 10 });
	const obsB = observation("bbbbbbbbbbbb", { sourceEntryIds: ["raw-2"], tokenCount: 10 });
	const refA = reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"]);

	it("records observation coverage without sending the system message to the worker", async () => {
		const { fireTurnEnd, runLaunchedWork, pi } = setup({ entries: [
			rawMessage("system", "", { message: { role: "system", content: "", sections: { projectContext: "synthetic system rules" } } }),
			rawMessage("raw-1", "Real session work"),
		], reflectAfterTokens: 1000 });
		mockAgents.runObserver.mockResolvedValue([obsA]);

		fireTurnEnd();
		await runLaunchedWork();

		expect(mockAgents.runObserver.mock.calls[0]?.[0].allowedSourceEntryIds).toEqual(["raw-1"]);
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, expect.objectContaining({ coversUpToId: "raw-1" }));
	});

	it("replaces a successful skill read with its path even when the call is before coverage", async () => {
		const { fireTurnEnd, runLaunchedWork, pi, ctx } = setup({ entries: [
			rawMessage("call", "", { message: { role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "Read", arguments: { path: "./skills/alpha/reference.md" } }] } }),
			observationsRecordedEntry("prior", { observations: [obsA], coversUpToId: "call" }),
			rawMessage("result", "", { message: { role: "toolResult", toolName: "Read", toolCallId: "read-1", isError: false, content: [{ type: "text", text: "Complete pack of skill text" }] } }),
			rawMessage("raw-1", "Real session work"),
		], reflectAfterTokens: 1000 });
		mockAgents.runObserver.mockResolvedValue([observation("cccccccccccc", { sourceEntryIds: ["result"] })]);

		fireTurnEnd();
		await runLaunchedWork();

		const input = mockAgents.runObserver.mock.calls[0]?.[0];
		expect(input?.chunk).toContain('[text of "./skills/alpha/reference.md" left out: skill or rule file]');
		expect(input?.chunk).not.toContain("Complete pack of skill text");
		expect(input?.allowedSourceEntryIds).toEqual(["result", "raw-1"]);
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, expect.objectContaining({ coversUpToId: "raw-1" }));
		const recalled = await recallObservationTool.execute("recall-1", { id: "cccccccccccc" }, undefined, undefined, ctx as any);
		expect(recalled.details?.sourceEntries[0].content).toBe("Complete pack of skill text");
	});

	it("pairs each result with the nearest earlier call when a tool id is reused", async () => {
		const pairs = [
			{ id: "read-first", callId: "same-a", name: "Read", path: "AGENTS.md", text: "First rule body" },
			{ id: "work-second", callId: "same-a", name: "read", path: "src/output.txt", text: "Work after the rule read" },
			{ id: "work-first", callId: "same-b", name: "read", path: "src/output.txt", text: "Work before the rule read" },
			{ id: "read-second", callId: "same-b", name: "read", path: "CLAUDE.md", text: "Second rule body" },
			{ id: "missing-id", callId: "", name: "read", path: "SKILL.md", text: "Unmatched result stays" },
		];
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: pairs.flatMap(({ id, callId, name, path, text }) => [
			rawMessage(`${id}-call`, "", { message: { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: { path } }] } }),
			rawMessage(id, "", { message: { role: "toolResult", toolName: "read", toolCallId: callId, isError: false, content: [{ type: "text", text }] } }),
		]), reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain("Work after the rule read");
		expect(chunk).toContain("Work before the rule read");
		expect(chunk).toContain("Unmatched result stays");
		expect(chunk).not.toContain("First rule body");
		expect(chunk).not.toContain("Second rule body");
	});

	it.each([
		["read", false], ["read", true], ["bash", false], ["bash", true],
	] as const)("keeps every parallel result for an ambiguous %s id (rule first: %s)", async (tool, ruleFirst) => {
		const work = tool === "read" ? { path: "src/a.ts" } : { command: "npm test" };
		const rule = tool === "read" ? { path: "AGENTS.md" } : { command: "cat AGENTS.md" };
		const call = (args: object) => ({ type: "toolCall", id: "reused", name: tool, arguments: args });
		const result = (id: string, text: string) => rawMessage(id, "", { message: {
			role: "toolResult", toolName: tool, toolCallId: "reused", isError: false, content: [{ type: "text", text }],
		} });
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			rawMessage("parallel", "", { message: { role: "assistant", content: (ruleFirst ? [rule, work] : [work, rule]).map(call) } }),
			result("first", ruleFirst ? "First rule body" : "First work body"),
			result("second", ruleFirst ? "Second work body" : "Second rule body"),
			rawMessage("next", "", { message: { role: "assistant", content: [call(rule)] } }),
			result("third", "Later unambiguous rule body"),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk: string = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain(ruleFirst ? "Second work body" : "First work body");
		expect(chunk).toContain(ruleFirst ? "First rule body" : "Second rule body");
		expect(chunk).not.toContain("Later unambiguous rule body");
		expect(chunk).toContain('[text of "AGENTS.md" left out: skill or rule file]');
	});

	it("omits pure bash prints but keeps mixed commands, failures and skill edits", async () => {
		const calls = [
			{ id: "print", name: "Bash", arguments: { command: "cd ./skills/alpha && sed -n '1,10p' reference.md" } },
			{ id: "mixed", name: "bash", arguments: { command: "cat SKILL.md && git diff -- SKILL.md" } },
			{ id: "edit", name: "edit", arguments: { path: "SKILL.md", oldText: "old", newText: "new" } },
			{ id: "failed", name: "Read", arguments: { path: "AGENTS.md" } },
		];
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			rawMessage("call", "", { message: { role: "assistant", content: calls.map((call) => ({ type: "toolCall", ...call })) } }),
			...[
				["print", "Bash", false, "Skill print body"],
				["mixed", "bash", false, "Skill body, then real diff"],
				["edit", "edit", false, "Replaced old with new in SKILL.md"],
				["failed", "Read", true, "Could not read AGENTS.md"],
			].map(([id, toolName, isError, text]) => rawMessage(String(id), "", { message: { role: "toolResult", toolName, toolCallId: id, isError, content: [{ type: "text", text }] } })),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain('[text of "./skills/alpha/reference.md" left out: skill or rule file]');
		expect(chunk).not.toContain("Skill print body");
		expect(chunk).toContain("Skill body, then real diff");
		expect(chunk).toContain("Replaced old with new in SKILL.md");
		expect(chunk).toContain(`"path":"SKILL.md","oldText":"old","newText":"new"`);
		expect(chunk).toContain("Could not read AGENTS.md");
	});

	it("keeps the user's exact words beside a skill and preserves an unclosed block", async () => {
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			rawMessage("raw-1", `Before  \n${piSkillBlock("alpha", "Synthetic skill body")}\n\nAfter <skill name="incomplete">keep me`),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain('Before  \n[skill "alpha" text left out]\n\nAfter <skill name="incomplete">keep me');
		expect(chunk).not.toContain("Synthetic skill body");
	});

	it("keeps literal skill tags and does not pair an unfinished quoted block with an injected block", async () => {
		const inline = 'The <skill name> tag is parsed wrong. Keep the old format.';
		const literal = 'Change how <skill ...> is matched, never touch recall, and stop at </skill>.';
		const xml = '<skill>my own pasted XML or code</skill>';
		const quoted = '<skill name="quoted" location="/skills/quoted/SKILL.md">\nReferences are relative to /skills/quoted.\n\nMy own request goes here.';
		const ambiguous = `${quoted}\n${piSkillBlock("alpha", "Synthetic skill body")}`;
		const notInjected = '<skill name="plain" location="/skills/plain/SKILL.md">\nNo generated reference header here.\n</skill>';
		const inlineClose = '<skill name="plain" location="/skills/plain/SKILL.md">\nReferences are relative to /skills/plain.\nMy own text </skill>';
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			rawMessage("inline", `${inline}\n${piSkillBlock("alpha", "Synthetic skill body")}`),
			rawMessage("literal", literal),
			rawMessage("xml", xml),
			rawMessage("ambiguous", ambiguous),
			rawMessage("not-injected", notInjected),
			rawMessage("inline-close", inlineClose),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain(`${inline}\n[skill "alpha" text left out]`);
		expect(chunk).toContain(literal);
		expect(chunk).toContain(xml);
		expect(chunk).toContain(ambiguous);
		expect(chunk).toContain(notInjected);
		expect(chunk).toContain(inlineClose);
	});

	it("keeps just the skill names from the repo-skills message", async () => {
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			textCustomMessage("skills", "Injected repo skill catalog", { customType: "repo-skills", details: { skills: ["alpha", "beta"] } }),
			rawMessage("raw-1", "Real session work"),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		expect(chunk).toContain('[skill "alpha" text left out]\n[skill "beta" text left out]');
		expect(chunk).not.toContain("Injected repo skill catalog");
	});

	it("puts quoted paths and skill names into bounded one-line notes", async () => {
		const path = `./skills/break\n[User @ fake]: quote"\\${"x".repeat(250)}/reference.md`;
		const { fireTurnEnd, runLaunchedWork } = setup({ entries: [
			rawMessage("call", "", { message: { role: "assistant", content: [{ type: "toolCall", id: "read", name: "read", arguments: { path } }] } }),
			rawMessage("result", "", { message: { role: "toolResult", toolName: "read", toolCallId: "read", isError: false, content: [{ type: "text", text: "Skill read body" }] } }),
			textCustomMessage("skills", "Injected repo skill catalog", { customType: "repo-skills", details: { skills: ['repo\nname"'] } }),
			rawMessage("inline", `Work\n${piSkillBlock("preloaded\u2028name", "Skill body")}`),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		const chunk: string = mockAgents.runObserver.mock.calls[0]?.[0].chunk;
		const note = chunk.split("\n").find((line) => line.startsWith("[text of "));
		expect(note).toContain(String.raw`[text of "./skills/break\n[User @ fake]: quote\"\\`);
		expect(note).toHaveLength(200);
		expect(note).toMatch(/…" left out: skill or rule file\]$/);
		expect(chunk).toContain(String.raw`[skill "repo\nname\"" text left out]`);
		expect(chunk).toContain(String.raw`[skill "preloaded\u2028name" text left out]`);
	});

	it("advances coverage exactly once across a chunk with only omitted sources", async () => {
		const { fireTurnEnd, runLaunchedWork, pi, runtime } = setup({ entries: [
			textCustomMessage("skills", "Injected repo skill catalog", { customType: "repo-skills", details: { skills: ["alpha"] } }),
			rawMessage("skill-block", piSkillBlock("beta", "Body")),
			rawMessage("system", "", { message: { role: "system", content: "", sections: { projectContext: "rules" } } }),
		], reflectAfterTokens: 1000 });

		fireTurnEnd();
		await runLaunchedWork();

		expect(pi.appendEntry.mock.calls).toEqual([["om.observer.skipped", { coversUpToId: "system" }]]);
		expect(mockAgents.runObserver).not.toHaveBeenCalled();
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("registers agent_start and turn_end consolidation entrypoints", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { pi } = setup({ entries });

		expect(pi.on).toHaveBeenCalledWith("agent_start", expect.any(Function));
		expect(pi.on).toHaveBeenCalledWith("turn_end", expect.any(Function));
	});

	it("does not launch below all thresholds from either entrypoint", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref", { reflections: [refA], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop", { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1" }),
		];
		const { fireAgentStart, fireTurnEnd, runtime } = setup({ entries, observeAfterTokens: 10, reflectAfterTokens: 10 });

		fireAgentStart();
		fireTurnEnd();

		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("does not launch from either entrypoint in passive mode", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const passive = setup({ entries, passive: true });

		passive.fireAgentStart();
		passive.fireTurnEnd();

		expect(passive.runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("does not launch from either entrypoint while consolidation is already in flight", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const locked = setup({ entries, consolidationInFlight: true });

		locked.fireAgentStart();
		locked.fireTurnEnd();

		expect(locked.runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("counts the repo-skill note and not the original system or skill text for observation", () => {
		const { fireTurnEnd, runtime, addEntries } = setup({ entries: [
			rawMessage("system", "", { message: { role: "system", content: "", sections: { projectContext: "rules".repeat(8000) } } }),
			textCustomMessage("skills", "guide".repeat(8000), { customType: "repo-skills", details: { skills: ["alpha"] } }),
			rawMessage("work", "Work"),
		], observeAfterTokens: 10, reflectAfterTokens: 20_000 });

		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		addEntries(rawMessage("newer", "More"));
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledOnce();
	});

	it("counts only the projected source through observation coverage for reflection", async () => {
		const { fireTurnEnd, runLaunchedWork, runtime, addEntries } = setup({ entries: [
			rawMessage("raw-1", "Earlier work"),
			reflectionsRecordedEntry("prior-reflection", { reflections: [refA], coversUpToId: "raw-1" }),
			rawMessage("skill-block", piSkillBlock("alpha", "guide".repeat(8000))),
			rawMessage("work", "Work"),
			observationsRecordedEntry("observed-work", { observations: [obsA], coversUpToId: "work" }),
		], observeAfterTokens: 10_000, reflectAfterTokens: 10 });

		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		addEntries(rawMessage("newer", "More"));
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		addEntries(observationsRecordedEntry("observed-more", { observations: [obsB], coversUpToId: "newer" }));
		fireTurnEnd();
		await runLaunchedWork();
		expect(mockAgents.runReflector).toHaveBeenCalledOnce();
	});

	it("does not reintroduce omitted tool text through provider growth", () => {
		const { fireTurnEnd, runtime, ctx } = setup({ entries: [
			rawMessage("first-reply", "", { message: { role: "assistant", content: [{ type: "text", text: "Starting work" }], stopReason: "end_turn", usage: { totalTokens: 72_106 } } }),
			observationsRecordedEntry("prior-observation", { observations: [obsA], coversUpToId: "first-reply" }),
			reflectionsRecordedEntry("prior-reflection", { reflections: [refA], coversUpToId: "first-reply" }),
			rawMessage("call", "", { message: { role: "assistant", content: [{ type: "toolCall", id: "read-large", name: "read", arguments: { path: "AGENTS.md" } }] } }),
			rawMessage("result", "", { message: { role: "toolResult", toolName: "read", toolCallId: "read-large", isError: false, content: [{ type: "text", text: "rules".repeat(8000) }] } }),
		], observeAfterTokens: 1000, reflectAfterTokens: 1000 });
		Object.assign(ctx, { getContextUsage: () => ({ tokens: 100_106 }) });

		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("starts provider growth at the first valid assistant reply, not the initial context size", () => {
		const { fireTurnEnd, runtime, ctx, addEntries } = setup({ entries: [
			rawMessage("question", "A brief question"),
			rawMessage("aborted", "", { message: { role: "assistant", content: [], stopReason: "aborted", usage: { totalTokens: 10 } } }),
			rawMessage("reply", "", { message: { role: "assistant", content: [{ type: "text", text: "A brief reply" }], stopReason: "end_turn", usage: { totalTokens: 72_106 } } }),
		], observeAfterTokens: 10_000, reflectAfterTokens: 20_000 });
		let tokens = 72_106;
		Object.assign(ctx, { getContextUsage: () => ({ tokens }) });

		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		addEntries(rawMessage("newer", "Another reply"));
		tokens = 82_106;
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledOnce();
	});

	it("launches on a due raw backlog even when provider growth since the last compaction is below the threshold", () => {
		// Coverage stops before the latest compaction, so the provider delta is
		// measured from the post-compaction baseline (1000 -> 1000 = 0 growth)
		// while the uncovered raw backlog is far above observeAfterTokens.
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
			compactionEntry("cmp-1", { firstKeptEntryId: "assistant-1" }),
			rawMessage("assistant-1", "done", {
				message: { role: "assistant", content: "done", stopReason: "end_turn", usage: { totalTokens: 1000 } },
			}),
			textCustomMessage("raw-3", "cccc"),
		];
		const { fireTurnEnd, runtime, ctx } = setup({ entries, observeAfterTokens: 5, reflectAfterTokens: 1000 });
		(ctx as any).getContextUsage = () => ({ tokens: 1000, contextWindow: 65536 });

		fireTurnEnd();

		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("does not launch when both the raw backlog and provider growth are below the threshold", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			compactionEntry("cmp-1", { firstKeptEntryId: "assistant-1" }),
			rawMessage("assistant-1", "done", {
				message: { role: "assistant", content: "done", stopReason: "end_turn", usage: { totalTokens: 1000 } },
			}),
			textCustomMessage("raw-2", "bbbb"),
		];
		const { fireTurnEnd, runtime, ctx } = setup({ entries, observeAfterTokens: 5, reflectAfterTokens: 1000 });
		(ctx as any).getContextUsage = () => ({ tokens: 1002, contextWindow: 65536 });

		fireTurnEnd();

		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("launches from agent_start when work is due", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fireAgentStart, runtime } = setup({ entries });

		fireAgentStart();

		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("uses the shared lock when agent_start fires before turn_end", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fireAgentStart, fireTurnEnd, runtime } = setup({ entries });

		fireAgentStart();
		fireTurnEnd();

		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("uses the shared lock when turn_end fires before agent_start", () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fireAgentStart, fireTurnEnd, runtime } = setup({ entries });

		fireTurnEnd();
		fireAgentStart();

		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("runs observer first and appends source-addressed observations", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(runtime.launchConsolidationTask).toHaveBeenCalled();
		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			allowedSourceEntryIds: ["raw-1"],
			maxTurns: 9,
			thinkingLevel: "minimal",
		}));
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [obs], coversUpToId: "raw-1", worker: expect.any(Object) });
	});

	it("forwards OAuth-shaped auth (headers, no apiKey) to the observer agent", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, reflectAfterTokens: 999 });
		runtime.resolveModel.mockResolvedValueOnce({
			ok: true,
			model: { provider: "kimi-coding" },
			apiKey: undefined,
			headers: { Authorization: "Bearer oauth-token" },
		});

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			apiKey: undefined,
			headers: { Authorization: "Bearer oauth-token" },
		}));
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [obs], coversUpToId: "raw-1", worker: expect.any(Object) });
	});

	it("adds x-opencode-session headers for opencode-go worker models", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, reflectAfterTokens: 999, sessionId: "session-abc" });
		runtime.resolveModel.mockResolvedValueOnce({
			ok: true,
			model: { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1", reasoning: true },
			apiKey: "go-key",
		});

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			apiKey: "go-key",
			headers: { "x-opencode-session": "session-abc", "x-opencode-client": "pi" },
		}));
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [obs], coversUpToId: "raw-1", worker: expect.any(Object) });
	});

	it("merges x-opencode-session with existing auth headers and preserves them", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999, sessionId: "session-1" });
		runtime.resolveModel.mockResolvedValueOnce({
			ok: true,
			model: { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" },
			apiKey: "go-key",
			headers: { Authorization: "Bearer go-key" },
		});

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			headers: {
				Authorization: "Bearer go-key",
				"x-opencode-session": "session-1",
				"x-opencode-client": "pi",
			},
		}));
	});

	it("detects opencode hosts by baseUrl even when provider is generic", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999, sessionId: "session-1" });
		runtime.resolveModel.mockResolvedValueOnce({
			ok: true,
			model: { provider: "custom", baseUrl: "https://opencode.ai/zen/go/v1" },
			apiKey: "go-key",
		});

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			headers: { "x-opencode-session": "session-1", "x-opencode-client": "pi" },
		}));
	});

	it("leaves headers untouched for non-opencode worker models", async () => {
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999, sessionId: "session-1" });
		runtime.resolveModel.mockResolvedValueOnce({
			ok: true,
			model: { provider: "anthropic", baseUrl: "https://api.anthropic.com" },
			apiKey: "k",
		});

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
			apiKey: "k",
			headers: undefined,
		}));
	});

	it("uses existing observation coverage and retries larger ranges after no-output", async () => {
		const prior = observation("cccccccccccc", { sourceEntryIds: ["raw-1"] });
		const newObs = observation("dddddddddddd", { sourceEntryIds: ["raw-2"] });
		mockAgents.runObserver.mockResolvedValueOnce([newObs]);
		const entries = [
			textCustomMessage("raw-1", "aaaa"),
			observationsRecordedEntry("om-prior", { observations: [prior], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			textCustomMessage("raw-3", "cccccccc"),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({ allowedSourceEntryIds: ["raw-2", "raw-3"] }));
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [newObs], coversUpToId: "raw-3", worker: expect.any(Object) });
	});

	it("observer no-output appends nothing and does not fake observation coverage", async () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi } = setup({ entries });

		fire();
		await runLaunchedWork();

		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(mockAgents.runReflector).not.toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
	});

	it("shows routine worker notifications by default", async () => {
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runObserver.mockResolvedValueOnce([obsA]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, ctx } = setup({ entries, observationsPoolTargetTokens: 5 });

		fire();
		await runLaunchedWork();

		expect(ctx.ui.notify.mock.calls).toEqual([
			[expect.stringMatching(/^Observational memory: observer running on ~\d+-token chunk$/), "info"],
			["Observational memory: 1 observation recorded", "info"],
			["Observational memory: reflector running (~2 tokens)", "info"],
			["Observational memory: dropper running after reflection — active observation pool ~19 / 5 target tokens (380%)", "info"],
		]);
	});

	it("suppresses routine worker notifications without hiding warnings", async () => {
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runObserver.mockResolvedValueOnce([obsA]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const quiet = setup({ entries, observationsPoolTargetTokens: 5, showWorkerNotifications: false });

		quiet.fire();
		await quiet.runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledOnce();
		expect(mockAgents.runReflector).toHaveBeenCalledOnce();
		expect(mockAgents.runDropper).toHaveBeenCalledOnce();
		expect(quiet.ctx.ui.notify).not.toHaveBeenCalled();

		// Deliberate empty is routine info: also hidden when quiet.
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver.mockResolvedValueOnce(undefined);
		const noOutput = setup({ entries, reflectAfterTokens: 999, showWorkerNotifications: false });

		noOutput.fire();
		await noOutput.runLaunchedWork();

		expect(noOutput.ctx.ui.notify).not.toHaveBeenCalled();

		// Real failures still surface as warnings when quiet.
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver.mockRejectedValueOnce(new ObserverStreamError("error", "prompt is too long"));
		const failed = setup({ entries, reflectAfterTokens: 999, showWorkerNotifications: false });

		failed.fire();
		await failed.runLaunchedWork();

		expect(failed.ctx.ui.notify).toHaveBeenCalledOnce();
		expect(failed.ctx.ui.notify.mock.calls[0][1]).toBe("warning");
		expect(failed.ctx.ui.notify.mock.calls[0][0]).toContain("observer failed");
	});

	it("reports deliberate empty as info, not a warning", async () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, ctx } = setup({ entries, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(ctx.ui.notify.mock.calls).toEqual([
			[expect.stringMatching(/^Observational memory: observer running on ~\d+-token chunk$/), "info"],
			["Observational memory: observer found nothing new in this chunk (coverage unchanged; will retry later)", "info"],
		]);
	});

	it("backs off observer re-fires after a deliberate empty until enough new tokens arrive", async () => {
		const entries = [textCustomMessage("raw-1", "a".repeat(40))]; // 10 tokens
		const { fire, runLaunchedWork, addEntries, runtime } = setup({ entries, observeAfterTokens: 10, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
		expect(runtime.observerEmptyBackoff).toEqual({
			sessionIdentity: "session-1",
			coverageId: undefined,
			sourceTokensAtEmpty: 10,
			providerTokensAtEmpty: undefined,
		});

		// Same span, only 5 new tokens (< observeAfterTokens more): no re-fire.
		addEntries(textCustomMessage("raw-2", "b".repeat(20)));
		runtime.consolidationInFlight = false;
		fire();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(2);
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);

		// 10 more new tokens: backoff satisfied, observer re-fires over the grown span.
		addEntries(textCustomMessage("raw-3", "c".repeat(40)));
		runtime.consolidationInFlight = false;
		mockAgents.runObserver.mockResolvedValueOnce([obsA]);
		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
		expect(runtime.observerEmptyBackoff).toBeUndefined();
	});

	it("retries after projected growth when a skill makes provider growth incomparable", async () => {
		const { fire, runLaunchedWork, addEntries, ctx } = setup({ entries: [
			rawMessage("anchor", "", { message: { role: "assistant", content: [], stopReason: "end_turn", usage: { totalTokens: 1000 } } }),
			textCustomMessage("raw-1", "a".repeat(16)),
		], observeAfterTokens: 20, reflectAfterTokens: 999 });
		let tokens = 1100;
		Object.assign(ctx, { getContextUsage: () => ({ tokens }) });
		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledOnce();

		tokens = 1200;
		addEntries(textCustomMessage("skills", "guide".repeat(1000), { customType: "repo-skills", details: { skills: ["alpha"] } }));
		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledOnce();

		addEntries(rawMessage("new-work", "b".repeat(48)));
		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
	});

	it("does not apply deliberate-empty backoff to another session", async () => {
		const entries = [textCustomMessage("raw-1", "a".repeat(40))];
		const { fire, runLaunchedWork, runtime, setSessionId } = setup({
			entries,
			observeAfterTokens: 10,
			reflectAfterTokens: 999,
		});

		fire();
		await runLaunchedWork();
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);

		runtime.consolidationInFlight = false;
		setSessionId("session-2");
		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
	});

	it("surfaces API stream errors as observer failure, never as empty", async () => {
		mockAgents.runObserver.mockRejectedValueOnce(new ObserverStreamError("error", "prompt is too long: 5198507 tokens > 1000000 maximum"));
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi, runtime, ctx } = setup({ entries, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(runtime.lastObserverError).toContain("prompt is too long");
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			'Observational memory: observer failed: observer stream ended with stopReason "error": prompt is too long: 5198507 tokens > 1000000 maximum',
			"warning",
		);
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("no observations"), expect.anything());
		expect(pi.appendEntry.mock.calls.map(([type]) => type)).toEqual(["om.worker.failed"]);
		expect(runtime.observerEmptyBackoff).toBeUndefined();
		expect(mockAgents.runReflector).not.toHaveBeenCalled();
	});


	it("model resolution failure skips appending and notifies once", async () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi, runtime, ctx } = setup({ entries });
		runtime.resolveModel.mockResolvedValueOnce({ ok: false, reason: "no model" });

		fire();
		await runLaunchedWork();

		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith("Observational memory: observer skipped — no model", "warning");
	});

	it("re-reads branch so observer append can unblock reflector in the same consolidation run", async () => {
		mockAgents.runObserver.mockResolvedValueOnce([obsA]);
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi } = setup({ entries });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalled();
		expect(mockAgents.runReflector).toHaveBeenCalledWith(expect.objectContaining({ observations: [obsA] }));
		expect(mockAgents.runObserver.mock.invocationCallOrder[0]).toBeLessThan(mockAgents.runReflector.mock.invocationCallOrder[0]);
		expect(pi.appendEntry.mock.calls[0]).toEqual([OM_OBSERVATIONS_RECORDED, { observations: [obsA], coversUpToId: "raw-1", worker: expect.any(Object) }]);
		expect(pi.appendEntry.mock.calls[1]).toEqual([OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) }]);
	});

	it("runs reflector-only and appends non-empty reflections", async () => {
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsDroppedEntry("om-drop", { observationIds: ["bbbbbbbbbbbb"], coversUpToId: "raw-2" }),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runReflector).toHaveBeenCalledWith(expect.objectContaining({ observations: [obsA], maxTurns: 9, thinkingLevel: "minimal" }));
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) });
	});

	it("runs dropper after same-run non-empty reflector output and appends non-empty drops", async () => {
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999, observationsPoolTargetTokens: 5 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runReflector).toHaveBeenCalled();
		expect(mockAgents.runDropper).toHaveBeenCalledWith(expect.objectContaining({ reflections: [newRef], observations: [obsA] }));
		expect(pi.appendEntry.mock.calls[0]).toEqual([OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) }]);
		expect(pi.appendEntry.mock.calls[1]).toEqual([OM_OBSERVATIONS_DROPPED, { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1", worker: expect.any(Object) }]);
	});

	it.each([[true, "session-x"], [false, undefined]])("with workerPromptCacheKey %s passes session id %s to every stage", async (workerPromptCacheKey, sessionId) => {
		mockAgents.runObserver.mockResolvedValueOnce([observation("dddddddddddd", { sourceEntryIds: ["raw-2"], tokenCount: 4 })]);
		mockAgents.runReflector.mockResolvedValueOnce([reflection("ffffffffffff", ["aaaaaaaaaaaa"])]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork } = setup({ entries, observationsPoolTargetTokens: 5, sessionId: "session-x", workerPromptCacheKey });

		fire();
		await runLaunchedWork();

		for (const run of [mockAgents.runObserver, mockAgents.runReflector, mockAgents.runDropper]) {
			expect(run).toHaveBeenCalledWith(expect.objectContaining({ sessionId }));
		}
	});

	it("resolves each stage's own model and thinking level", async () => {
		const newObs = observation("dddddddddddd", { sourceEntryIds: ["raw-2"], tokenCount: 4 });
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runObserver.mockResolvedValueOnce([newObs]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork, runtime } = setup({ entries, observationsPoolTargetTokens: 5 });
		Object.assign(runtime.config, {
			observerModel: { provider: "anthropic-2", id: "obs", thinking: "high" },
			reflectorModel: { provider: "anthropic-2", id: "refl", thinking: "medium" },
			dropperModel: { provider: "anthropic-2", id: "drop" },
		});
		runtime.resolveModel.mockImplementation(async (_ctx: unknown, stage?: string) => ({
			ok: true,
			model: { provider: "anthropic-2", id: stage, reasoning: true },
			apiKey: "key",
		}) as any);

		fire();
		await runLaunchedWork();

		expect(runtime.resolveModel.mock.calls.map((call: unknown[]) => call[1])).toEqual(["observer", "reflector", "dropper"]);
		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({ model: expect.objectContaining({ id: "observer" }), thinkingLevel: "high" }));
		expect(mockAgents.runReflector).toHaveBeenCalledWith(expect.objectContaining({ model: expect.objectContaining({ id: "reflector" }), thinkingLevel: "medium" }));
		expect(mockAgents.runDropper).toHaveBeenCalledWith(expect.objectContaining({ model: expect.objectContaining({ id: "dropper" }), thinkingLevel: "minimal" }));
	});

	it("records the stage, model, thinking and summed usage on every worker ledger entry", async () => {
		const newObs = observation("dddddddddddd", { sourceEntryIds: ["raw-2"], tokenCount: 4 });
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		const turn = { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, totalTokens: 135, cost: { total: 0.25 } };
		mockAgents.runObserver.mockImplementationOnce(async (args: any) => {
			args.onUsage(turn);
			args.onUsage(turn);
			return [newObs];
		});
		mockAgents.runReflector.mockImplementationOnce(async (args: any) => {
			args.onUsage({ input: 7, output: 3 });
			return [newRef];
		});
		mockAgents.runDropper.mockImplementationOnce(async () => ["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork, runtime, pi } = setup({ entries, observationsPoolTargetTokens: 5 });
		Object.assign(runtime.config, { observerModel: { provider: "anthropic-2", id: "obs", thinking: "high" } });
		runtime.resolveModel.mockImplementation(async (_ctx: unknown, stage?: string) => ({
			ok: true,
			model: { provider: "anthropic-2", id: `${stage}-model`, reasoning: true },
			apiKey: "key",
		}) as any);

		fire();
		await runLaunchedWork();

		const byType = Object.fromEntries(pi.appendEntry.mock.calls.map(([type, data]: any[]) => [type, data]));
		expect(byType[OM_OBSERVATIONS_RECORDED].worker).toEqual({
			stage: "observer",
			provider: "anthropic-2",
			model: "observer-model",
			thinking: "high",
			usage: { input: 20, output: 10, cacheRead: 200, cacheWrite: 40, totalTokens: 270, cost: 0.5 },
		});
		expect(byType[OM_REFLECTIONS_RECORDED].worker).toEqual({
			stage: "reflector",
			provider: "anthropic-2",
			model: "reflector-model",
			thinking: "minimal",
			usage: { input: 7, output: 3 },
		});
		expect(byType[OM_OBSERVATIONS_DROPPED].worker).toEqual({
			stage: "dropper",
			provider: "anthropic-2",
			model: "dropper-model",
			thinking: "minimal",
		});
	});

	it("does not launch dropper-only work when active pool is over target", () => {
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			reflectionsRecordedEntry("om-ref", { reflections: [refA], coversUpToId: "raw-1" }),
		];
		const { fire, runtime } = setup({ entries, observeAfterTokens: 999, reflectAfterTokens: 999, observationsPoolTargetTokens: 5 });

		fire();

		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("waits for successful reflection even when active observation pool is over target", async () => {
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork, runtime } = setup({ entries, observeAfterTokens: 999, reflectAfterTokens: 1, observationsPoolTargetTokens: 5 });

		fire();
		await runLaunchedWork();

		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
		expect(mockAgents.runReflector).toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
	});

	it("does not launch dropper-only work when dropped tombstones reduce active pool below budget", () => {
		const heavy = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 100 });
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [heavy], coversUpToId: "raw-1" }),
			observationsDroppedEntry("om-drop", { observationIds: ["cccccccccccc"], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			reflectionsRecordedEntry("om-ref", { reflections: [refA], coversUpToId: "raw-2" }),
		];
		const { fire, runtime } = setup({ entries, observeAfterTokens: 999, reflectAfterTokens: 1, observationsPoolMaxTokens: 100 });

		fire();

		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
	});

	it("uses same-run reflection coverage for drop coverage", async () => {
		const newRef = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs-a", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-obs-b", { observations: [obsB], coversUpToId: "raw-2" }),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999, observationsPoolMaxTokens: 10 });

		fire();
		await runLaunchedWork();

		expect(pi.appendEntry.mock.calls[0]).toEqual([OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-2", worker: expect.any(Object) }]);
		expect(pi.appendEntry.mock.calls[1]).toEqual([OM_OBSERVATIONS_DROPPED, { observationIds: ["bbbbbbbbbbbb"], coversUpToId: "raw-2", worker: expect.any(Object) }]);
	});

	it("does not bootstrap dropper without same-run reflection output", async () => {
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999, observationsPoolMaxTokens: 10 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runReflector).toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("does not append reflect/drop entries without observation coverage", async () => {
		mockAgents.runReflector.mockResolvedValueOnce([reflection("ffffffffffff", ["aaaaaaaaaaaa"])]);
		mockAgents.runDropper.mockResolvedValueOnce(["aaaaaaaaaaaa"]);
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runReflector).not.toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("runs reflector before dropper and covers drops through same-run reflection coverage", async () => {
		const newRef = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs-a", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-obs-b", { observations: [obsB], coversUpToId: "raw-2" }),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999, observationsPoolMaxTokens: 10 });

		fire();
		await runLaunchedWork();

		expect(mockAgents.runDropper).toHaveBeenCalledWith(expect.objectContaining({ reflections: [newRef] }));
		expect(pi.appendEntry.mock.calls[0]).toEqual([OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-2", worker: expect.any(Object) }]);
		expect(pi.appendEntry.mock.calls[1]).toEqual([OM_OBSERVATIONS_DROPPED, { observationIds: ["bbbbbbbbbbbb"], coversUpToId: "raw-2", worker: expect.any(Object) }]);
	});

	it("does not use appended reflection entry id for drop coverage when appendEntry returns no id", async () => {
		const newRef = reflection("ffffffffffff", ["bbbbbbbbbbbb"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockResolvedValueOnce(["bbbbbbbbbbbb"]);
		const entries = [
			textCustomMessage("raw-1", "aaaaaaaa"),
			observationsRecordedEntry("om-obs-a", { observations: [obsA], coversUpToId: "raw-1" }),
			textCustomMessage("raw-2", "bbbbbbbb"),
			observationsRecordedEntry("om-obs-b", { observations: [obsB], coversUpToId: "raw-2" }),
		];
		const { fire, runLaunchedWork, pi } = setup({ entries, observeAfterTokens: 999, appendEntryReturnsId: false, observationsPoolMaxTokens: 10 });

		fire();
		await runLaunchedWork();

		expect(pi.appendEntry.mock.calls[1]).toEqual([OM_OBSERVATIONS_DROPPED, { observationIds: ["bbbbbbbbbbbb"], coversUpToId: "raw-2", worker: expect.any(Object) }]);
	});

	it("appends no empty reflection or drop entries", async () => {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa"), observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" })];
		const { fire, runLaunchedWork, pi, ctx } = setup({ entries, observeAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("dropper running"), "info");
	});

	it("preserves stage failure boundaries", async () => {
		mockAgents.runObserver.mockRejectedValueOnce(new Error("observe failed"));
		const observerFailure = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa")] });
		observerFailure.fire();
		await observerFailure.runLaunchedWork();
		expect(observerFailure.runtime.lastObserverError).toBe("observe failed");
		expect(mockAgents.runReflector).not.toHaveBeenCalled();
		expect(mockAgents.runDropper).not.toHaveBeenCalled();

		mockAgents.runObserver.mockReset();
		mockAgents.runObserver.mockResolvedValue(undefined);
		mockAgents.runReflector.mockReset();
		mockAgents.runReflector.mockRejectedValueOnce(new Error("reflect failed"));
		const reflectorFailure = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa"), observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" })], observeAfterTokens: 999 });
		reflectorFailure.fire();
		await reflectorFailure.runLaunchedWork();
		expect(reflectorFailure.runtime.lastReflectorError).toBe("reflect failed");
		expect(mockAgents.runDropper).not.toHaveBeenCalled();
		expect(reflectorFailure.pi.appendEntry.mock.calls).toEqual([
			["om.worker.failed", { stage: "reflector", thinking: "minimal", errorClass: "other", message: "reflect failed" }],
		]);

		mockAgents.runReflector.mockReset();
		const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
		mockAgents.runReflector.mockResolvedValueOnce([newRef]);
		mockAgents.runDropper.mockReset();
		mockAgents.runDropper.mockRejectedValueOnce(new Error("drop failed"));
		const dropperFailure = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa"), observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" })], observeAfterTokens: 999, observationsPoolMaxTokens: 10 });
		dropperFailure.fire();
		await dropperFailure.runLaunchedWork();
		expect(dropperFailure.runtime.lastDropperError).toBe("drop failed");
		expect(dropperFailure.pi.appendEntry).toHaveBeenCalledTimes(2);
		expect(dropperFailure.pi.appendEntry).toHaveBeenCalledWith("om.worker.failed", { stage: "dropper", thinking: "minimal", errorClass: "other", message: "drop failed" });
		expect(dropperFailure.pi.appendEntry).toHaveBeenCalledWith(OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) });
	});

	describe("fallback model retry", () => {
		it("uses the resolution-level fallback model for the observer", async () => {
			const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			mockAgents.runObserver.mockResolvedValueOnce([obs]);
			const { fire, runLaunchedWork, pi, runtime } = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa")], reflectAfterTokens: 999 });
			(runtime.config as any).fallbackModel = { provider: "opencode-go", id: "deepseek-v4.1-flash", thinking: "high" };
			const fallback = { provider: "opencode-go", id: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1" };
			runtime.resolveModel.mockResolvedValueOnce({
				ok: true,
				model: fallback,
				apiKey: "go-key",
				fallbackUsed: true,
				primaryFailure: "primary unavailable",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenCalledOnce();
			expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({
				model: fallback,
				apiKey: "go-key",
				headers: { "x-opencode-session": "session-1", "x-opencode-client": "pi" },
				thinkingLevel: "high",
			}));
			expect(runtime.resolveFallbackModel).not.toHaveBeenCalled();
			expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [obs], coversUpToId: "raw-1", worker: expect.any(Object) });
		});

		it("retries the observer once with the fallback model after a primary stream error", async () => {
			const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			mockAgents.runObserver
				.mockRejectedValueOnce(new ObserverStreamError("error", "primary down"))
				.mockResolvedValueOnce([obs]);
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, pi, runtime, ctx } = setup({ entries, reflectAfterTokens: 999 });
			runtime.resolveFallbackModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash", baseUrl: "https://opencode.ai/zen/go/v1" },
				apiKey: "go-key",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
			expect(mockAgents.runObserver).toHaveBeenNthCalledWith(2, expect.objectContaining({
				apiKey: "go-key",
				headers: { "x-opencode-session": "session-1", "x-opencode-client": "pi" },
			}));
			expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, { observations: [obs], coversUpToId: "raw-1", worker: expect.any(Object) });
			expect(runtime.lastObserverError).toBeUndefined();
			expect(ctx.ui.notify).toHaveBeenCalledWith(
				expect.stringContaining("retrying with fallback model"),
				"warning",
			);
		});

		it("reuses the fallback model for later stages in the same pass", async () => {
			const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			const ref = reflection("ffffffffffff", ["cccccccccccc"]);
			mockAgents.runObserver
				.mockRejectedValueOnce(new ObserverStreamError("error", "primary down"))
				.mockResolvedValueOnce([obs]);
			mockAgents.runReflector.mockResolvedValueOnce([ref]);
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 1 });
			runtime.resolveFallbackModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
				apiKey: "go-key",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runReflector).toHaveBeenCalledWith(expect.objectContaining({ apiKey: "go-key" }));
			expect(runtime.resolveFallbackModel).toHaveBeenCalledTimes(1);
		});

		it("aborts the observer when the fallback retry also fails", async () => {
			mockAgents.runObserver
				.mockRejectedValueOnce(new ObserverStreamError("error", "primary down"))
				.mockRejectedValueOnce(new ObserverStreamError("error", "fallback down"));
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, runtime, pi } = setup({ entries, reflectAfterTokens: 999 });
			runtime.resolveFallbackModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
				apiKey: "go-key",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
			expect(runtime.lastObserverError).toContain("fallback down");
			expect(pi.appendEntry.mock.calls).toEqual([
				["om.worker.failed", expect.objectContaining({ stage: "observer", fallbackUsed: true, message: expect.stringContaining("primary down") })],
				["om.worker.failed", expect.objectContaining({ stage: "observer", provider: "opencode-go", model: "deepseek-v4.1-flash", message: expect.stringContaining("fallback down") })],
			]);
			expect(pi.appendEntry.mock.calls[1][1]).not.toHaveProperty("fallbackUsed");
		});

		it("retries the reflector once with the fallback model", async () => {
			const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
			mockAgents.runReflector
				.mockRejectedValueOnce(new Error("reflect failed"))
				.mockResolvedValueOnce([newRef]);
			const entries = [
				textCustomMessage("raw-1", "aaaaaaaa"),
				observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			];
			const { fire, runLaunchedWork, pi, runtime } = setup({ entries, observeAfterTokens: 999 });
			runtime.resolveFallbackModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
				apiKey: "go-key",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runReflector).toHaveBeenCalledTimes(2);
			expect(pi.appendEntry).toHaveBeenCalledWith(OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) });
		});

		it("retries the dropper once with the fallback model after a primary error", async () => {
			const newRef = reflection("ffffffffffff", ["aaaaaaaaaaaa"]);
			mockAgents.runReflector.mockResolvedValueOnce([newRef]);
			mockAgents.runDropper.mockRejectedValueOnce(new Error("primary down")).mockResolvedValueOnce(["aaaaaaaaaaaa"]);
			const entries = [
				textCustomMessage("raw-1", "aaaaaaaa"),
				observationsRecordedEntry("om-obs", { observations: [obsA], coversUpToId: "raw-1" }),
			];
			const { fire, runLaunchedWork, pi, runtime, ctx } = setup({ entries, observeAfterTokens: 999, observationsPoolMaxTokens: 10 });
			const fallback = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
			runtime.resolveFallbackModel.mockResolvedValueOnce({ ok: true, model: fallback, apiKey: "go-key" });

			fire();
			await runLaunchedWork();

			expect(mockAgents.runDropper).toHaveBeenCalledTimes(2);
			expect(mockAgents.runDropper).toHaveBeenNthCalledWith(1, expect.objectContaining({ apiKey: "key", headers: { h: "v" } }));
			expect(mockAgents.runDropper).toHaveBeenNthCalledWith(2, expect.objectContaining({ model: fallback, apiKey: "go-key" }));
			expect(runtime.resolveFallbackModel).toHaveBeenCalledTimes(1);
			expect(runtime.lastDropperError).toBeUndefined();
			expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("dropper failed (primary down); retrying with fallback model"), "warning");
			expect(pi.appendEntry.mock.calls).toEqual([
				[OM_REFLECTIONS_RECORDED, { reflections: [newRef], coversUpToId: "raw-1", worker: expect.any(Object) }],
				["om.worker.failed", { stage: "dropper", thinking: "minimal", errorClass: "other", message: "primary down", fallbackUsed: true }],
				[OM_OBSERVATIONS_DROPPED, { observationIds: ["aaaaaaaaaaaa"], coversUpToId: "raw-1", worker: expect.any(Object) }],
			]);
		});

		it("does not retry when no fallback model is configured", async () => {
			mockAgents.runObserver.mockRejectedValueOnce(new Error("observe failed"));
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999 });

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
			expect(runtime.resolveFallbackModel).toHaveBeenCalledTimes(1);
			expect(runtime.lastObserverError).toBe("observe failed");
		});

		it("does not retry a stage that already resolved through the fallback", async () => {
			mockAgents.runObserver.mockRejectedValueOnce(new ObserverStreamError("error", "fallback down"));
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999 });
			runtime.resolveModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
				apiKey: "go-key",
				fallbackUsed: true,
				primaryFailure: "primary down",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
			expect(runtime.resolveFallbackModel).not.toHaveBeenCalled();
		});

		it("uses the fallback model's thinking level on retry", async () => {
			const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			mockAgents.runObserver
				.mockRejectedValueOnce(new ObserverStreamError("error", "primary down"))
				.mockResolvedValueOnce([obs]);
			const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
			const { fire, runLaunchedWork, runtime } = setup({ entries, reflectAfterTokens: 999 });
			(runtime.config as any).fallbackModel = { provider: "opencode-go", id: "deepseek-v4.1-flash", thinking: "high" };
			runtime.resolveFallbackModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "opencode-go", id: "deepseek-v4.1-flash" },
				apiKey: "go-key",
			});

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenNthCalledWith(1, expect.objectContaining({ thinkingLevel: "minimal" }));
			expect(mockAgents.runObserver).toHaveBeenNthCalledWith(2, expect.objectContaining({ thinkingLevel: "high" }));
		});

		it("caps the observer chunk to a smaller-context fallback window", async () => {
			const first = observation("111111111111", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			mockAgents.runObserver.mockResolvedValueOnce([first]);
			const entries = [
				textCustomMessage("raw-1", "a".repeat(800)),
				textCustomMessage("raw-2", "b".repeat(800)),
			];
			const { fire, runLaunchedWork, runtime, ctx } = setup({ entries, reflectAfterTokens: 999 });
			(runtime.config as any).fallbackModel = { provider: "opencode-go", id: "deepseek-v4.1-flash" };
			runtime.resolveModel.mockResolvedValueOnce({
				ok: true,
				model: { provider: "anthropic", contextWindow: 200000 },
				apiKey: "key",
			});
			// Only the fallback model advertises a window; its 100-token window caps the
			// chunk at the 256-token minimum so a single source entry fits per run.
			ctx.modelRegistry = { find: vi.fn(() => ({ contextWindow: 100 })) };

			fire();
			await runLaunchedWork();

			expect(mockAgents.runObserver).toHaveBeenNthCalledWith(1, expect.objectContaining({ allowedSourceEntryIds: ["raw-1"] }));
		});
	});

	describe("worker failure entries", () => {
		const failed = (pi: { appendEntry: { mock: { calls: any[][] } } }) =>
			pi.appendEntry.mock.calls.filter(([type]) => type === "om.worker.failed").map(([, data]) => data);

		it("appends om.worker.failed with stage, model, thinking, error class and truncated message", async () => {
			mockAgents.runObserver.mockRejectedValueOnce(new ObserverStreamError("error", `429 rate_limit_error: too many requests ${"x".repeat(400)}`));
			const { fire, runLaunchedWork, pi, runtime } = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa")], reflectAfterTokens: 999 });
			runtime.resolveModel.mockResolvedValueOnce({ ok: true, model: { provider: "anthropic-2", id: "claude-sonnet-5-5" }, apiKey: "key" } as any);

			fire();
			await runLaunchedWork();

			const records = failed(pi);
			expect(records).toHaveLength(1);
			expect(records[0]).toEqual({
				stage: "observer",
				provider: "anthropic-2",
				model: "claude-sonnet-5-5",
				thinking: "minimal",
				errorClass: "429",
				message: expect.stringMatching(/^observer stream ended with stopReason "error": 429 rate_limit_error/),
			});
			expect(records[0].message.length).toBe(200);
		});

		it("records each pooled attempt that rotates to another account", async () => {
			const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
			mockAgents.runObserver
				.mockRejectedValueOnce(new Error("401 authentication_error: invalid x-api-key"))
				.mockResolvedValueOnce([obs]);
			const { fire, runLaunchedWork, pi, runtime } = setup({ entries: [textCustomMessage("raw-1", "aaaaaaaa")], reflectAfterTokens: 999 });
			runtime.resolveModel.mockResolvedValueOnce({ ok: true, model: { provider: "anthropic-2", id: "claude-sonnet-5-5" }, apiKey: "k2", pooled: true } as any);
			(runtime as any).rotateAccount = vi.fn(async () => ({ ok: true, model: { provider: "anthropic-3", id: "claude-sonnet-5-5" }, apiKey: "k3", pooled: true }));

			fire();
			await runLaunchedWork();

			expect(failed(pi)).toEqual([{
				stage: "observer",
				provider: "anthropic-2",
				model: "claude-sonnet-5-5",
				thinking: "minimal",
				errorClass: "auth",
				message: "401 authentication_error: invalid x-api-key",
				rotatedTo: "anthropic-3",
			}]);
			expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, expect.objectContaining({ observations: [obs] }));
		});
	});
});

describe("observer chunk cap", () => {
	it("caps an oversized backlog and drains it incrementally across runs", async () => {
		const first = observation("111111111111", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		const second = observation("222222222222", { sourceEntryIds: ["raw-2"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
		const entries = [
			textCustomMessage("raw-1", "a".repeat(800)),
			textCustomMessage("raw-2", "b".repeat(800)),
			textCustomMessage("raw-3", "c".repeat(800)),
		];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, observerChunkMaxTokens: 256, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		// Only the oldest entry fits under the cap; coverage advances to it, not to the backlog tail.
		expect(mockAgents.runObserver).toHaveBeenNthCalledWith(1, expect.objectContaining({ allowedSourceEntryIds: ["raw-1"] }));
		expect(pi.appendEntry).toHaveBeenNthCalledWith(1, OM_OBSERVATIONS_RECORDED, { observations: [first], coversUpToId: "raw-1", worker: expect.any(Object) });

		// The next run continues from the advanced coverage.
		runtime.consolidationInFlight = false;
		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenNthCalledWith(2, expect.objectContaining({ allowedSourceEntryIds: ["raw-2"] }));
		expect(pi.appendEntry).toHaveBeenNthCalledWith(2, OM_OBSERVATIONS_RECORDED, { observations: [second], coversUpToId: "raw-2", worker: expect.any(Object) });
	});

	it("bounds one oversized tool result, preserves provenance, and continues on the next run", async () => {
		const first = observation("333333333333", { sourceEntryIds: ["raw-huge"], tokenCount: 4 });
		const second = observation("555555555555", { sourceEntryIds: ["raw-next"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([first]).mockResolvedValueOnce([second]);
		const hugeText = `HEAD:${"m".repeat(2_000)}:TAIL`;
		const entries: TestEntry[] = [
			{
				type: "message",
				id: "raw-huge",
				parentId: null,
				timestamp: "2026-05-02T10:00:00.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tool-1",
					toolName: "bash",
					content: [{ type: "text", text: hugeText }],
					isError: false,
					timestamp: Date.parse("2026-05-02T10:00:00.000Z"),
				},
			},
			textCustomMessage("raw-next", "later"),
		];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, observerChunkMaxTokens: 100, reflectAfterTokens: 999 });

		fire();
		await runLaunchedWork();

		const firstCall = mockAgents.runObserver.mock.calls[0][0];
		expect(firstCall.allowedSourceEntryIds).toEqual(["raw-huge"]);
		expect(firstCall.chunk).toContain("HEAD:");
		expect(firstCall.chunk).toContain(":TAIL");
		expect(firstCall.chunk).toContain("middle omitted: source exceeds observer input budget");
		expect(firstCall.chunk).not.toContain("raw-next");
		expect(pi.appendEntry).toHaveBeenNthCalledWith(1, OM_OBSERVATIONS_RECORDED, { observations: [first], coversUpToId: "raw-huge", worker: expect.any(Object) });

		// The source id still points at the full ledger entry; the next run starts
		// after it instead of retrying the oversized input forever.
		runtime.consolidationInFlight = false;
		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenNthCalledWith(2, expect.objectContaining({ allowedSourceEntryIds: ["raw-next"] }));
		expect(pi.appendEntry).toHaveBeenNthCalledWith(2, OM_OBSERVATIONS_RECORDED, { observations: [second], coversUpToId: "raw-next", worker: expect.any(Object) });
	});

	it("derives the cap from the resolved model's context window when not configured", async () => {
		const obs = observation("444444444444", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const entries = [
			textCustomMessage("raw-1", "a".repeat(800)),
			textCustomMessage("raw-2", "b".repeat(800)),
		];
		const { fire, runLaunchedWork, pi, runtime } = setup({ entries, reflectAfterTokens: 999 });
		// contextWindow 1,280 -> cap = floor(1,280 * 0.2) = 256, so only raw-1 fits.
		runtime.resolveModel.mockResolvedValue({ ok: true, model: { reasoning: true, contextWindow: 1_280 }, apiKey: "key", headers: { h: "v" } } as any);

		fire();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({ allowedSourceEntryIds: ["raw-1"] }));
		expect(pi.appendEntry).toHaveBeenCalledWith(OM_OBSERVATIONS_RECORDED, expect.objectContaining({ coversUpToId: "raw-1" }));
	});
});

describe("consolidateWhenIdle", () => {
	const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
	const dueEntries = [textCustomMessage("raw-1", "aaaaaaaa")];

	it("launches only from agent_settled", () => {
		const { fireAgentStart, fireTurnEnd, fireAgentSettled, runtime } = setup({ entries: dueEntries, consolidateWhenIdle: true });

		fireAgentStart();
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();

		fireAgentSettled();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("keeps the default entrypoints when disabled", () => {
		const { fireAgentSettled, fireTurnEnd, runtime } = setup({ entries: dueEntries, consolidateWhenIdle: false });

		fireAgentSettled();
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		fireTurnEnd();
		expect(runtime.launchConsolidationTask).toHaveBeenCalledTimes(1);
	});

	it("passes the run's abort signal to the workers", async () => {
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const { fireAgentSettled, runLaunchedWork } = setup({ entries: dueEntries, consolidateWhenIdle: true, reflectAfterTokens: 999 });

		fireAgentSettled();
		await runLaunchedWork();

		expect(mockAgents.runObserver).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
	});

	it("aborts an in-flight run when the agent starts, without reporting a failure", async () => {
		mockAgents.runObserver.mockImplementationOnce((args: { signal: AbortSignal }) => new Promise((_, reject) => {
			if (args.signal.aborted) return reject(new Error("aborted"));
			args.signal.addEventListener("abort", () => reject(new Error("aborted")));
		}));
		const { fireAgentSettled, fireAgentStart, runLaunchedWork, runtime, pi, ctx } = setup({ entries: dueEntries, consolidateWhenIdle: true, reflectAfterTokens: 999 });

		fireAgentSettled();
		const work = runLaunchedWork();
		expect(runtime.consolidationInFlight).toBe(true);

		fireAgentStart();
		await work;

		expect(runtime.abortConsolidation).toHaveBeenCalledTimes(1);
		expect(pi.appendEntry).not.toHaveBeenCalled();
		expect(runtime.lastObserverError).toBeUndefined();
		expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("failed"), "warning");
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			"Observational memory: memory workers paused while the agent runs (consolidateWhenIdle)",
			"info",
		);
	});

	it("does not retry with the fallback model when the run was aborted", async () => {
		mockAgents.runObserver.mockImplementationOnce((args: { signal: AbortSignal }) => new Promise((_, reject) => {
			if (args.signal.aborted) return reject(new Error("aborted"));
			args.signal.addEventListener("abort", () => reject(new Error("aborted")));
		}));
		const { fireAgentSettled, fireAgentStart, runLaunchedWork, runtime, pi } = setup({ entries: dueEntries, consolidateWhenIdle: true, reflectAfterTokens: 999 });
		runtime.resolveFallbackModel.mockResolvedValue({ ok: true, model: { provider: "opencode-go", id: "fallback" }, apiKey: "go-key" });

		fireAgentSettled();
		const work = runLaunchedWork();
		await vi.waitFor(() => expect(mockAgents.runObserver).toHaveBeenCalledTimes(1));
		fireAgentStart();
		await work;

		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
		expect(runtime.resolveFallbackModel).not.toHaveBeenCalled();
		expect(pi.appendEntry).not.toHaveBeenCalled();
	});

	it("does not abort anything when no run is in flight", () => {
		const { fireAgentStart, runtime, ctx } = setup({ entries: dueEntries, consolidateWhenIdle: true });

		fireAgentStart();

		expect(runtime.abortConsolidation).toHaveBeenCalledTimes(1);
		expect(runtime.launchConsolidationTask).not.toHaveBeenCalled();
		expect(ctx.ui.notify).not.toHaveBeenCalled();
	});

	it("does not start idle-mode compaction after shutdown cancels consolidation", async () => {
		const observer = pendingWorker(mockAgents.runObserver);
		const afterIdleConsolidation = vi.fn();
		const { fireAgentSettled, fire, runLaunchedWork } = setup({ entries: dueEntries, consolidateWhenIdle: true, afterIdleConsolidation });
		fireAgentSettled();
		const run = runLaunchedWork();
		await observer.started;
		fire("session_shutdown");
		observer.reject();
		await run;

		expect(afterIdleConsolidation).not.toHaveBeenCalled();
	});

	it("calls afterIdleConsolidation once the run finishes, or immediately when nothing is due", async () => {
		mockAgents.runObserver.mockResolvedValueOnce([obs]);
		const afterIdleConsolidation = vi.fn();
		const { fireAgentSettled, runLaunchedWork, ctx } = setup({ entries: dueEntries, consolidateWhenIdle: true, reflectAfterTokens: 999, afterIdleConsolidation });

		fireAgentSettled();
		expect(afterIdleConsolidation).not.toHaveBeenCalled();
		await runLaunchedWork();
		await Promise.resolve();
		expect(afterIdleConsolidation).toHaveBeenCalledTimes(1);
		expect(afterIdleConsolidation).toHaveBeenCalledWith(ctx);

		const idle = setup({
			entries: [
				textCustomMessage("raw-1", "aaaa"),
				observationsRecordedEntry("om-obs", { observations: [obs], coversUpToId: "raw-1" }),
			],
			consolidateWhenIdle: true,
			observeAfterTokens: 100,
			reflectAfterTokens: 100,
			afterIdleConsolidation,
		});
		idle.fireAgentSettled();
		expect(afterIdleConsolidation).toHaveBeenCalledTimes(2);
	});
});

describe("bounded worker memory in consolidation", () => {
	it("sends the observer only the newest prior memory that fits workerMemoryMaxTokens", async () => {
		const old = [1, 2, 3].map((i) => observation(`a${i}`.padEnd(12, "a"), { sourceEntryIds: [`raw-${i}`], content: `Old ${"o".repeat(120)}` }));
		const entries = [
			textCustomMessage("raw-1", "a"), textCustomMessage("raw-2", "b"), textCustomMessage("raw-3", "c"),
			observationsRecordedEntry("om-obs", { observations: old, coversUpToId: "raw-3" }),
			textCustomMessage("raw-4", "dddddddd"),
		];
		mockAgents.runObserver.mockResolvedValueOnce([observation("cccccccccccc", { sourceEntryIds: ["raw-4"] })]);
		const { fire, runLaunchedWork } = setup({ entries, reflectAfterTokens: 999, workerMemoryMaxTokens: 50 });

		fire();
		await runLaunchedWork();

		const args = mockAgents.runObserver.mock.calls[0][0];
		expect(args.priorObservations).toHaveLength(1);
		expect(args.priorObservations[0]).toContain("[a3aaaaaaaaaa]");
	});
});
