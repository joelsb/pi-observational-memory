import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error plain ESM script without type declarations
import { resolveContextWindow } from "../bin/om-context-window.mjs";

const BIN = join(__dirname, "..", "bin", "om-context-window");
const dirs: string[] = [];

function fixture(args: { builtin?: unknown[]; store?: Record<string, unknown>; modelsJson?: unknown; settings?: unknown } = {}) {
	const root = mkdtempSync(join(tmpdir(), "om-ctxwin-"));
	dirs.push(root);
	const agentDir = join(root, "agent");
	const dataDir = join(root, "data");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(dataDir);
	mkdirSync(cwd);
	writeFileSync(join(dataDir, "anthropic.json"), JSON.stringify({
		"anthropic-messages": args.builtin ?? [{ id: "claude-test", provider: "anthropic", contextWindow: 200_000 }],
	}));
	if (args.store) writeFileSync(join(agentDir, "models-store.json"), JSON.stringify(args.store));
	if (args.modelsJson) writeFileSync(join(agentDir, "models.json"), JSON.stringify(args.modelsJson));
	if (args.settings) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(args.settings));
	return { agentDir, dataDir, cwd };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveContextWindow", () => {
	it("maps a multi-pass provider (anthropic-2) to the base provider's built-in catalog", () => {
		const { agentDir, dataDir } = fixture();
		expect(resolveContextWindow({ provider: "anthropic-2", modelId: "claude-test", agentDir, dataDir }))
			.toEqual({ contextWindow: 200_000, source: "built-in catalog (anthropic)" });
	});

	it("prefers the models-store.json overlay over the built-in catalog", () => {
		const { agentDir, dataDir } = fixture({ store: { anthropic: { models: [{ id: "claude-test", contextWindow: 1_000_000 }] } } });
		expect(resolveContextWindow({ provider: "anthropic-2", modelId: "claude-test", agentDir, dataDir }))
			.toEqual({ contextWindow: 1_000_000, source: "models-store.json overlay (anthropic)" });
	});

	it("applies a models.json modelOverrides entry for the exact provider last", () => {
		const { agentDir, dataDir } = fixture({
			store: { anthropic: { models: [{ id: "claude-test", contextWindow: 1_000_000 }] } },
			modelsJson: { providers: { "anthropic-2": { modelOverrides: { "claude-test": { contextWindow: 400_000 } } } } },
		});
		expect(resolveContextWindow({ provider: "anthropic-2", modelId: "claude-test", agentDir, dataDir }))
			.toEqual({ contextWindow: 400_000, source: "models.json modelOverrides (anthropic-2)" });
	});

	it("reads a custom model declared in models.json", () => {
		const { agentDir, dataDir } = fixture({
			modelsJson: { providers: { local: { models: [{ id: "tiny", contextWindow: 32_000 }] } } },
		});
		expect(resolveContextWindow({ provider: "local", modelId: "tiny", agentDir, dataDir }))
			.toEqual({ contextWindow: 32_000, source: "models.json models (local)" });
	});

	it("returns undefined for an unknown model", () => {
		const { agentDir, dataDir } = fixture();
		expect(resolveContextWindow({ provider: "anthropic-2", modelId: "nope", agentDir, dataDir })).toBeUndefined();
	});
});

describe("bin/om-context-window", () => {
	it("prints the context window and the derived OM values from settings.json", () => {
		const { agentDir, dataDir, cwd } = fixture({
			settings: { "observational-memory": { compactAfterTokens: 50_000, compactionSummaryMaxTokens: 9_000 } },
		});
		const result = spawnSync(process.execPath, [BIN, "anthropic-2/claude-test"], {
			cwd,
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: cwd, PI_CODING_AGENT_DIR: agentDir, PI_AI_DATA_DIR: dataDir },
		});
		expect(result.stderr).toBe("");
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("model: anthropic-2/claude-test");
		expect(result.stdout).toContain("contextWindow: 200000");
		expect(result.stdout).toContain("compactAfterTokens: 50000");
		expect(result.stdout).toContain("compactionMaxRetainedTokens: 100000");
		expect(result.stdout).toContain("compactionSummaryMaxTokens: 9000");
	});

	it("defaults to PI_PROVIDER/PI_MODEL and exits 1 for an unknown model", () => {
		const { agentDir, dataDir, cwd } = fixture();
		const result = spawnSync(process.execPath, [BIN], {
			cwd,
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: cwd, PI_CODING_AGENT_DIR: agentDir, PI_AI_DATA_DIR: dataDir, PI_PROVIDER: "anthropic-2", PI_MODEL: "nope" },
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("anthropic-2/nope");
	});
});
