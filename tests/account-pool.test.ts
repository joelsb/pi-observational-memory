import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ agentDir: "" }));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => mock.agentDir,
}));

const mockAgents = vi.hoisted(() => ({ runObserver: vi.fn() }));

vi.mock("../src/agents/observer/agent.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/agents/observer/agent.js")>()),
	runObserver: mockAgents.runObserver,
}));

import { classifyWorkerError, isRotatableError, poolCandidates, readMultiPass } from "../src/account-pool.js";
import { ObserverStreamError } from "../src/agents/observer/agent.js";
import { runConsolidationPipeline } from "../src/hooks/consolidation-trigger.js";
import { registerStatusCommand } from "../src/commands/status.js";
import { Runtime } from "../src/runtime.js";
import { OM_OBSERVATIONS_RECORDED } from "../src/session-ledger/index.js";
import { observation, textCustomMessage } from "./fixtures/session.js";

const SPEND_LIMIT = "429 rate_limit_error: This request would exceed your account's monthly spend limit";

// Synthetic multi-pass config shaped like pi-multi-pass's multi-pass.json.
const MULTI_PASS = {
	pools: [
		{ name: "anthropic", baseProvider: "anthropic", members: ["anthropic", "anthropic-2", "anthropic-3"], enabled: true, cooldownMs: 0 },
		{ name: "codex", baseProvider: "openai-codex", members: ["openai-codex", "openai-codex-2"], enabled: true, cooldownMs: 0 },
	],
	chains: [
		{ name: "off", enabled: false, entries: [{ pool: "codex", model: "x", enabled: true }] },
		{
			name: "all",
			enabled: true,
			entries: [
				{ pool: "anthropic", model: "claude-opus-5-5", enabled: true },
				{ pool: "codex", model: "gpt-6.2-astra", enabled: true },
			],
		},
	],
	tiers: [
		{ name: "opus", models: { anthropic: "claude-opus-5-5", "openai-codex": "gpt-6.2-astra" } },
		{ name: "sonnet", models: { anthropic: "claude-sonnet-5-5", "openai-codex": "gpt-6.2-sol" } },
	],
	disabledProviders: ["openai-codex"],
};

function writeJson(path: string, value: unknown) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, JSON.stringify(value), "utf-8");
}

/** Synthetic credential per account, never a real key. */
const fakeKey = (provider: string) => `fake:${provider}`;

/** Registry that knows every provider/id and authenticates all except `noAuth`. */
function registry(noAuth: string[] = []) {
	return {
		find: vi.fn((provider: string, id: string) => ({ provider, id })),
		getApiKeyAndHeaders: vi.fn(async (model: { provider: string }) =>
			noAuth.includes(model.provider) ? { ok: false } : { ok: true, apiKey: fakeKey(model.provider) },
		),
	};
}

describe("account pool rotation", () => {
	let root: string;
	let agentDir: string;

	beforeEach(() => {
		root = `${tmpdir()}/om-pool-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		agentDir = join(root, "agent");
		mkdirSync(join(root, "project"), { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mock.agentDir = agentDir;
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("tracer: a tier stage config resolves to the first pool account with the tier's model", async () => {
		writeJson(join(agentDir, "multi-pass.json"), MULTI_PASS);
		writeJson(join(agentDir, "settings.json"), {
			"observational-memory": { observerModel: { tier: "sonnet", thinking: "high" } },
		});
		const runtime = new Runtime();
		runtime.ensureConfig(join(root, "project"));

		const result = await runtime.resolveModel({ model: { provider: "session", id: "s" }, modelRegistry: registry(), hasUI: false }, "observer");

		expect(result).toMatchObject({ ok: true, model: { provider: "anthropic", id: "claude-sonnet-5-5" }, apiKey: fakeKey("anthropic"), pooled: true });
	});

	function tierRuntime() {
		writeJson(join(agentDir, "multi-pass.json"), MULTI_PASS);
		writeJson(join(agentDir, "settings.json"), {
			"observational-memory": {
				observerModel: { tier: "sonnet", thinking: "high" },
				observeAfterTokens: 1,
				reflectAfterTokens: 999_999,
				showWorkerNotifications: false,
			},
		});
		const runtime = new Runtime();
		runtime.ensureConfig(join(root, "project"));
		return runtime;
	}

	function pipelineCtx(reg = registry()) {
		const entries = [textCustomMessage("raw-1", "aaaaaaaa")];
		// Ledger entries; failed attempts (`om.worker.failed`) go to `failures`.
		const appended: { customType: string; data: any }[] = [];
		const failures: any[] = [];
		const busEvents: { channel: string; data: any }[] = [];
		const pi = {
			events: { emit: vi.fn((channel: string, data: unknown) => busEvents.push({ channel, data })) },
			appendEntry: vi.fn((customType: string, data: unknown) => {
				if (customType === "om.worker.failed") failures.push(data);
				else appended.push({ customType, data });
			}),
		};
		const ctx = {
			cwd: join(root, "project"),
			hasUI: false,
			model: { provider: "session", id: "s" },
			modelRegistry: reg,
			sessionManager: { getBranch: () => entries, getSessionId: () => "session-1" },
		};
		return { pi, ctx, appended, failures, busEvents };
	}

	it("rotates the observer to the next account in the same run on a spend-limit 429", async () => {
		const runtime = tierRuntime();
		const obs = observation("cccccccccccc", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockResolvedValueOnce([obs]);
		const { pi, ctx, appended } = pipelineCtx();

		await runConsolidationPipeline(pi as any, runtime, ctx as any);

		expect(mockAgents.runObserver).toHaveBeenCalledTimes(2);
		expect(mockAgents.runObserver).toHaveBeenNthCalledWith(2, expect.objectContaining({
			model: { provider: "anthropic-2", id: "claude-sonnet-5-5" },
			apiKey: fakeKey("anthropic-2"),
			thinkingLevel: "high",
		}));
		expect(appended).toHaveLength(1);
		expect(appended[0]!.customType).toBe(OM_OBSERVATIONS_RECORDED);
		expect(appended[0]!.data.worker).toEqual({
			stage: "observer",
			provider: "anthropic-2",
			model: "claude-sonnet-5-5",
			thinking: "high",
			rotations: 1,
		});
		expect(runtime.lastObserverError).toBeUndefined();
	});

	it("does not rotate on a validation error", async () => {
		const runtime = tierRuntime();
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver.mockRejectedValue(new ObserverStreamError("error", "400 invalid_request_error: prompt is too long"));
		const { pi, ctx, appended, failures } = pipelineCtx();

		await runConsolidationPipeline(pi as any, runtime, ctx as any);

		expect(mockAgents.runObserver).toHaveBeenCalledTimes(1);
		expect(appended).toHaveLength(0);
		expect(failures).toEqual([expect.objectContaining({ provider: "anthropic", errorClass: "other" })]);
		expect(runtime.lastObserverError).toContain("prompt is too long");
		expect([...runtime.accountFailedAt.keys()]).toEqual([]);
	});

	it("skips a failed account in later runs and crosses to the codex pool when every Anthropic account fails", async () => {
		const runtime = tierRuntime();
		const obs = observation("dddddddddddd", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockRejectedValueOnce(new ObserverStreamError("error", "429 Too Many Requests"))
			.mockRejectedValueOnce(new ObserverStreamError("error", "401 authentication_error: invalid x-api-key"))
			.mockResolvedValueOnce([obs])
			.mockResolvedValueOnce([obs]);
		const first = pipelineCtx();

		await runConsolidationPipeline(first.pi as any, runtime, first.ctx as any);

		const providers = mockAgents.runObserver.mock.calls.map(([options]) => `${options.model.provider}/${options.model.id}`);
		expect(providers).toEqual([
			"anthropic/claude-sonnet-5-5",
			"anthropic-2/claude-sonnet-5-5",
			"anthropic-3/claude-sonnet-5-5",
			"openai-codex-2/gpt-6.2-sol",
		]);
		expect(first.appended[0]!.data.worker).toMatchObject({ provider: "openai-codex-2", model: "gpt-6.2-sol", rotations: 3 });
		expect(first.failures.map((failure) => [failure.provider, failure.errorClass, failure.rotatedTo])).toEqual([
			["anthropic", "429", "anthropic-2"],
			["anthropic-2", "429", "anthropic-3"],
			["anthropic-3", "auth", "openai-codex-2"],
		]);

		// A later run starts on the first account that has not failed.
		const second = pipelineCtx();
		await runConsolidationPipeline(second.pi as any, runtime, second.ctx as any);
		expect(mockAgents.runObserver.mock.calls[4]![0].model).toEqual({ provider: "openai-codex-2", id: "gpt-6.2-sol" });
		expect(second.appended[0]!.data.worker).toMatchObject({ provider: "openai-codex-2", rotations: 0 });
	});

	it("uses fallbackModel after the last pool account fails", async () => {
		const runtime = tierRuntime();
		runtime.config = { ...runtime.config, fallbackModel: { provider: "local", id: "backup", thinking: "low" } };
		const obs = observation("eeeeeeeeeeee", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockRejectedValueOnce(new ObserverStreamError("error", "usage limit reached"))
			.mockResolvedValueOnce([obs]);
		const { pi, ctx, appended, failures } = pipelineCtx();

		await runConsolidationPipeline(pi as any, runtime, ctx as any);

		expect(failures).toHaveLength(4);
		expect(failures[3]).toMatchObject({ stage: "observer", provider: "openai-codex-2", errorClass: "429", message: expect.stringContaining("usage limit reached"), fallbackUsed: true });
		expect(failures[3]).not.toHaveProperty("rotatedTo");
		expect(mockAgents.runObserver).toHaveBeenCalledTimes(5);
		expect(mockAgents.runObserver.mock.calls[4]![0]).toMatchObject({ model: { provider: "local", id: "backup" }, thinkingLevel: "low" });
		expect(appended[0]!.data.worker).toMatchObject({ provider: "local", model: "backup", rotations: 3 });
	});

	it("a tier fallbackModel runs through the chain's pools, skips the account that just failed and rotates", async () => {
		writeJson(join(agentDir, "multi-pass.json"), {
			...MULTI_PASS,
			chains: [
				...MULTI_PASS.chains,
				{
					name: "memory",
					enabled: true,
					entries: [
						{ pool: "codex", model: "gpt-6.3-astra", enabled: true },
						{ pool: "anthropic", model: "claude-sonnet-5-5", enabled: true },
					],
				},
			],
			tiers: [...MULTI_PASS.tiers, { name: "astra", models: { "openai-codex": "gpt-6.3-astra", anthropic: "claude-sonnet-5-5" } }],
		});
		writeJson(join(agentDir, "settings.json"), {
			"observational-memory": {
				observerModel: { tier: "astra", thinking: "high" },
				fallbackModel: { tier: "astra", thinking: "medium" },
				chain: "memory",
				observeAfterTokens: 1,
				reflectAfterTokens: 999_999,
				showWorkerNotifications: false,
			},
		});
		const runtime = new Runtime();
		runtime.ensureConfig(join(root, "project"));
		const obs = observation("ffffffffffff", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver
			.mockRejectedValueOnce(new ObserverStreamError("error", "observer stream ended with stopReason \"error\": WebSocket error"))
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockResolvedValueOnce([obs]);
		const { pi, ctx, appended, failures } = pipelineCtx();

		await runConsolidationPipeline(pi as any, runtime, ctx as any);

		const calls = mockAgents.runObserver.mock.calls.map(([options]) => `${options.model.provider}/${options.model.id}/${options.thinkingLevel}`);
		expect(calls).toEqual([
			"openai-codex-2/gpt-6.3-astra/high",
			"anthropic/claude-sonnet-5-5/medium",
			"anthropic-2/claude-sonnet-5-5/medium",
		]);
		expect(failures.map((failure) => [failure.provider, failure.errorClass, failure.rotatedTo ?? null, failure.fallbackUsed ?? null])).toEqual([
			["openai-codex-2", "other", null, true],
			["anthropic", "429", "anthropic-2", null],
		]);
		expect(appended[0]!.data.worker).toMatchObject({ provider: "anthropic-2", model: "claude-sonnet-5-5", thinking: "medium" });
	});

	it("reports a rejected OAuth token on the event bus so pi-multi-pass forces a refresh", async () => {
		const runtime = tierRuntime();
		const obs = observation("abababababab", { sourceEntryIds: ["raw-1"], tokenCount: 4 });
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver
			.mockRejectedValueOnce(new ObserverStreamError("error", "Your authentication token has expired. Please try refreshing it."))
			.mockRejectedValueOnce(new ObserverStreamError("error", SPEND_LIMIT))
			.mockResolvedValueOnce([obs]);
		const { pi, ctx, busEvents } = pipelineCtx();

		await runConsolidationPipeline(pi as any, runtime, ctx as any);

		expect(busEvents).toEqual([{ channel: "multi-pass:access-token-rejected", data: { provider: "anthropic" } }]);
	});

	it("skips accounts with no usable auth at resolution", async () => {
		const runtime = tierRuntime();
		const result = await runtime.resolveModel({ model: undefined, modelRegistry: registry(["anthropic"]), hasUI: false }, "observer");
		expect(result).toMatchObject({ ok: true, model: { provider: "anthropic-2" }, pooled: true });
	});

	it("sizes the observer chunk to the smallest window among the pool's accounts", async () => {
		const runtime = tierRuntime();
		mockAgents.runObserver.mockReset();
		mockAgents.runObserver.mockResolvedValue(undefined);
		const reg = registry();
		reg.find.mockImplementation(((provider: string, id: string) => ({
			provider,
			id,
			contextWindow: provider.startsWith("openai-codex") ? 1_000 : 1_000_000,
		})) as any);
		const entries = [textCustomMessage("raw-1", "a".repeat(1_000)), textCustomMessage("raw-2", "b".repeat(1_000))];
		const ctx = {
			cwd: join(root, "project"),
			hasUI: false,
			model: undefined,
			modelRegistry: reg,
			sessionManager: { getBranch: () => entries, getSessionId: () => "session-1" },
		};

		await runConsolidationPipeline({ appendEntry: vi.fn() } as any, runtime, ctx as any);

		// A 1,000-token codex window caps the chunk at 256 tokens: only raw-1 fits.
		expect(mockAgents.runObserver.mock.calls[0]![0].allowedSourceEntryIds).toEqual(["raw-1"]);
	});

	it("/om:status lists the candidate order per tier stage", async () => {
		const runtime = tierRuntime();
		runtime.accountFailedAt.set("anthropic-2", Date.now());
		let handler: ((args: unknown, ctx: any) => Promise<void>) | undefined;
		registerStatusCommand({ registerCommand: (_name: string, def: any) => { handler = def.handler; } } as any, runtime);
		const notify = vi.fn();

		await handler!("", {
			cwd: join(root, "project"),
			hasUI: true,
			ui: { notify },
			model: { provider: "session", id: "opus" },
			modelRegistry: registry(),
			sessionManager: { getBranch: () => [] },
		});

		const output = notify.mock.calls.map(([text]) => text).join("\n");
		expect(output).toContain(
			"Observer:  tier sonnet on chain all (thinking high): anthropic/claude-sonnet-5-5 > anthropic-3/claude-sonnet-5-5 > openai-codex-2/gpt-6.2-sol; skipped anthropic-2 (cooling down), openai-codex (disabled)",
		);
		expect(output).toContain("Reflector: session/opus (session model, thinking low)");
	});

	it("keeps the old resolution when multi-pass.json is absent", async () => {
		writeJson(join(agentDir, "settings.json"), {
			"observational-memory": { observerModel: { tier: "sonnet" }, model: { provider: "anthropic", id: "memory" } },
		});
		const runtime = new Runtime();
		runtime.ensureConfig(join(root, "project"));

		const result = await runtime.resolveModel({ model: { provider: "session", id: "s" }, modelRegistry: registry(), hasUI: false }, "observer");

		expect(result).toEqual({ ok: true, model: { provider: "anthropic", id: "memory" }, apiKey: fakeKey("anthropic") });
	});
});

describe("poolCandidates", () => {
	const multiPass = MULTI_PASS as any;

	it("orders chain pools then members, maps the tier per base provider, and drops disabled accounts", () => {
		const pool = poolCandidates({ multiPass, tier: "sonnet", now: 1_000_000 });
		expect(pool.chain).toBe("all");
		expect(pool.candidates.map((c) => `${c.provider}/${c.id}`)).toEqual([
			"anthropic/claude-sonnet-5-5",
			"anthropic-2/claude-sonnet-5-5",
			"anthropic-3/claude-sonnet-5-5",
			"openai-codex-2/gpt-6.2-sol",
		]);
		expect(pool.skipped).toEqual([{ provider: "openai-codex", reason: "disabled" }]);
	});

	it("honours the exhausted ledger only within the pool's cooldown, and this process's 1h cooldown", () => {
		const withCooldown = {
			...multiPass,
			pools: multiPass.pools.map((p: any) => (p.name === "anthropic" ? { ...p, cooldownMs: 60_000 } : p)),
		};
		const now = 10_000_000;
		const pool = poolCandidates({
			multiPass: withCooldown,
			tier: "sonnet",
			ledger: { anthropic: now - 30_000, "anthropic-2": now - 90_000, "openai-codex-2": now - 1 },
			failedAt: new Map([["anthropic-3", now - 59 * 60_000]]),
			now,
		});
		// anthropic: in ledger 30s ago, pool cooldown 60s: skipped. anthropic-2: 90s ago, expired.
		// openai-codex-2: codex pool cooldownMs 0, so its ledger entry never blocks.
		expect(pool.candidates.map((c) => c.provider)).toEqual(["anthropic-2", "openai-codex-2"]);
		expect(pool.skipped).toEqual([
			{ provider: "anthropic", reason: "exhausted" },
			{ provider: "anthropic-3", reason: "cooling down" },
			{ provider: "openai-codex", reason: "disabled" },
		]);
	});

	it("uses the named chain and returns nothing for an unknown tier", () => {
		expect(poolCandidates({ multiPass, tier: "sonnet", chain: "off", now: 0 }).candidates).toEqual([]);
		expect(poolCandidates({ multiPass, tier: "nope", now: 0 }).candidates).toEqual([]);
	});

	it("reads multi-pass.json defensively", () => {
		expect(readMultiPass(`${tmpdir()}/om-pool-missing-${Date.now()}`)).toBeUndefined();
	});
});

describe("isRotatableError", () => {
	it("rotates on rate limits, spend limits, credit and auth failures, not on validation errors", () => {
		expect(isRotatableError(SPEND_LIMIT)).toBe(true);
		expect(isRotatableError("You're out of extra usage. Ask your workspace admin to add more")).toBe(true);
		expect(isRotatableError("401 authentication_error: invalid x-api-key")).toBe(true);
		expect(isRotatableError("observer stream ended with stopReason \"error\": Your authentication token has expired. Please try refreshing it.")).toBe(true);
		expect(classifyWorkerError("Your authentication token has expired. Please try refreshing it.")).toBe("auth");
		expect(isRotatableError("400 invalid_request_error: prompt is too long: 250000 tokens > 200000 maximum")).toBe(false);
		expect(isRotatableError("observer stream ended with stopReason \"error\": fetch failed")).toBe(false);
	});
});
