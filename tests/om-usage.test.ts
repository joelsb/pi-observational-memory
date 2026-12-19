import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// @ts-expect-error plain ESM script without type declarations
import { summarizeUsage } from "../bin/om-usage.mjs";

const BIN = join(__dirname, "..", "bin", "om-usage");
const dirs: string[] = [];
const SECRET_TEXT = "SESSION-TEXT-MUST-NOT-PRINT";

function entry(customType: string, worker?: unknown): string {
	return JSON.stringify({
		type: "custom",
		id: Math.random().toString(16).slice(2),
		customType,
		data: { observations: [{ content: SECRET_TEXT }], coversUpToId: "x", ...(worker ? { worker } : {}) },
	});
}

function stamped(timestamp: string, line: string): string {
	return JSON.stringify({ ...JSON.parse(line), timestamp });
}

function sonnet(stage: string, usage?: Record<string, number>) {
	return { stage, provider: "anthropic-2", model: "claude-sonnet-5-5", thinking: "high", ...(usage ? { usage } : {}) };
}

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "om-usage-"));
	dirs.push(root);
	const project = join(root, "--project--");
	mkdirSync(project);
	writeFileSync(join(project, "recent.jsonl"), [
		JSON.stringify({ type: "message", message: { role: "user", content: SECRET_TEXT } }),
		entry("om.observations.recorded", sonnet("observer", { input: 100, output: 20, cacheRead: 1000, cacheWrite: 50, totalTokens: 1170, cost: 0.5 })),
		entry("om.observations.recorded", sonnet("observer", { input: 10, output: 2, cost: 0.25 })),
		entry("om.observations.recorded"),
		entry("om.reflections.recorded", sonnet("reflector", { input: 7, output: 3 })),
		entry("om.observations.dropped"),
		entry("om.folded"),
		"not json",
	].join("\n"));
	const old = join(project, "old.jsonl");
	writeFileSync(old, entry("om.observations.recorded", sonnet("observer", { input: 999 })));
	const tenDaysAgo = (Date.now() - 10 * 86_400_000) / 1000;
	utimesSync(old, tenDaysAgo, tenDaysAgo);
	return root;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const from = "2026-12-19T10:00:00Z";
const to = "2026-12-19T10:05:00Z";
const chat = (cost?: number, provider = "anthropic-1") => JSON.stringify({ type: "message", message: {
	role: "assistant", content: SECRET_TEXT, provider, usage: { input: 20, cost: { total: cost } },
} });

function windowReport(lines: string[], args = ["--from", from, "--to", to]) {
	const root = mkdtempSync(join(tmpdir(), "om-usage-"));
	dirs.push(root);
	writeFileSync(join(root, "events.jsonl"), lines.join("\n"));
	return spawnSync(BIN, ["--dir", root, ...args], { encoding: "utf8" });
}

describe("om-usage", () => {
	it("compares chat and memory recorded estimates by account in the same half-open window", () => {
		const result = windowReport([
			stamped(from, chat(4.13)), stamped(to, chat(99)),
			stamped(from, entry("om.observations.recorded", sonnet("observer", { input: 11, cost: 0.48 }))),
			stamped("2026-12-19T09:59:59Z", entry("om.reflections.recorded", sonnet("reflector", { cost: 98 }))),
		]);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/chat\s+anthropic-1\s+1\s+20\s+0\s+0\s+0\s+\$4\.1300/);
		expect(result.stdout).toMatch(/memory\s+anthropic-2\s+1\s+11\s+0\s+0\s+0\s+\$0\.4800/);
		expect(result.stdout + result.stderr).not.toContain(SECRET_TEXT);
	});
	it("rejects incomplete, ambiguous or conflicting explicit windows", () => {
		for (const args of [["--from"], ["--to", to], ["--from", to, "--to", from], ["--from", "2026-12-19", "--to", to],
			["--from", from, "--to", to, "--days", "1"], ["--from", from, "--to", to, "--by-day"]]) {
			const result = windowReport([], args);
			expect(result.status, args.join(" ")).toBe(2);
			expect(result.stderr).toContain("--from");
		}
	});

	it("counts copied entries once without merging distinct calls at the same time", () => {
		const line = (id: string) => JSON.stringify({ ...JSON.parse(chat(0)), timestamp: from, id });
		const worker = stamped(from, entry("om.reflections.recorded", sonnet("reflector", { cost: 0.25 })));
		const result = windowReport([line("a"), line("a"), line("b"), worker, worker]);
		expect(result.stdout).toMatch(/chat\s+anthropic-1\s+2\s+40\s+0\s+0\s+0\s+\$0\.0000\s+2\s+0/);
		expect(result.stdout).toMatch(/memory\s+anthropic-2\s+1\s+0\s+0\s+0\s+0\s+\$0\.2500/);
	});

	it("separates zero and missing costs without implying a provider balance", () => {
		const result = windowReport([chat(0), chat(), chat(1), chat(undefined, "other"), entry("om.observations.recorded")].map(line => stamped(from, line)));
		expect(result.stdout).toMatch(/estimate\s+zero\s+missing/);
		expect(result.stdout).toMatch(/chat\s+anthropic-1\s+3\s+60\s+0\s+0\s+0\s+\$1\.0000\s+1\s+1/);
		expect(result.stdout).toMatch(/chat\s+other\s+1\s+20\s+0\s+0\s+0\s+-\s+0\s+1/);
		expect(result.stdout).toMatch(/memory\s+unknown\s+1\s+0\s+0\s+0\s+0\s+-\s+0\s+1/);
		expect(result.stdout).toContain("not a bill or provider balance");
	});

	it("totals runs and usage per stage and model, counting entries without worker as unrecorded", async () => {
		const root = fixture();
		const summary = await summarizeUsage({ sessionsDir: root, days: 3 });
		expect(summary.files).toBe(1);
		expect(summary.rows).toEqual([
			{ stage: "observer", model: "anthropic-2/claude-sonnet-5-5", runs: 2, input: 110, output: 22, cacheRead: 1000, cacheWrite: 50, cost: 0.75 },
			{ stage: "reflector", model: "anthropic-2/claude-sonnet-5-5", runs: 1, input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0 },
		]);
		expect(summary.unrecorded).toEqual({ observer: 1, reflector: 0, dropper: 1 });
	});

	it("counts only entries whose own timestamp is inside the window, even in a recently modified file", async () => {
		const root = mkdtempSync(join(tmpdir(), "om-usage-"));
		dirs.push(root);
		const now = Date.parse("2026-12-18T12:00:00.000Z");
		writeFileSync(join(root, "long-running.jsonl"), [
			stamped("2026-12-01T09:00:00.000Z", entry("om.observations.recorded", sonnet("observer", { input: 999, cost: 9 }))),
			stamped("2026-12-17T09:00:00.000Z", entry("om.observations.recorded", sonnet("observer", { input: 5, cost: 0.5 }))),
			stamped("2026-12-01T09:00:00.000Z", entry("om.observations.recorded")),
		].join("\n"));

		const summary = await summarizeUsage({ sessionsDir: root, days: 3, now });

		expect(summary.rows).toEqual([
			{ stage: "observer", model: "anthropic-2/claude-sonnet-5-5", runs: 1, input: 5, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5 },
		]);
		expect(summary.unrecorded).toEqual({ observer: 0, reflector: 0, dropper: 0 });
	});

	it("totals runs and cost per UTC day, stage and model", async () => {
		const root = mkdtempSync(join(tmpdir(), "om-usage-"));
		dirs.push(root);
		const now = Date.parse("2026-12-18T12:00:00.000Z");
		writeFileSync(join(root, "s.jsonl"), [
			stamped("2026-12-16T23:59:00.000Z", entry("om.observations.recorded", sonnet("observer", { cost: 0.25 }))),
			stamped("2026-12-17T00:01:00.000Z", entry("om.observations.recorded", sonnet("observer", { cost: 0.5 }))),
			stamped("2026-12-17T08:00:00.000Z", entry("om.observations.recorded", sonnet("observer", { cost: 0.25 }))),
			stamped("2026-12-17T09:00:00.000Z", entry("om.reflections.recorded", { ...sonnet("reflector", { cost: 1 }), provider: "openai-codex-2", model: "gpt-5.5" })),
		].join("\n"));

		const summary = await summarizeUsage({ sessionsDir: root, days: 3, now });

		expect(summary.byDay).toEqual([
			{ day: "2026-12-16", stage: "observer", model: "anthropic-2/claude-sonnet-5-5", runs: 1, cost: 0.25 },
			{ day: "2026-12-17", stage: "observer", model: "anthropic-2/claude-sonnet-5-5", runs: 2, cost: 0.75 },
			{ day: "2026-12-17", stage: "reflector", model: "openai-codex-2/gpt-5.5", runs: 1, cost: 1 },
		]);
	});

	it("counts om.worker.failed entries per stage, provider and error class inside the window", async () => {
		const root = mkdtempSync(join(tmpdir(), "om-usage-"));
		dirs.push(root);
		const now = Date.parse("2026-12-18T12:00:00.000Z");
		const failure = (timestamp: string, data: Record<string, unknown>) =>
			JSON.stringify({ type: "custom", id: Math.random().toString(16).slice(2), timestamp, customType: "om.worker.failed", data });
		writeFileSync(join(root, "s.jsonl"), [
			failure("2026-12-17T09:00:00.000Z", { stage: "observer", provider: "anthropic-3", model: "claude-sonnet-5-5", errorClass: "429", message: "429", rotatedTo: "anthropic-2" }),
			failure("2026-12-17T10:00:00.000Z", { stage: "observer", provider: "anthropic-3", model: "claude-sonnet-5-5", errorClass: "429", message: "429" }),
			failure("2026-12-17T11:00:00.000Z", { stage: "dropper", provider: "openai-codex-2", model: "gpt-5.5", errorClass: "auth", message: "401" }),
			failure("2026-12-01T11:00:00.000Z", { stage: "dropper", provider: "openai-codex-2", model: "gpt-5.5", errorClass: "auth", message: "401" }),
		].join("\n"));

		const summary = await summarizeUsage({ sessionsDir: root, days: 3, now });

		expect(summary.failures).toEqual([
			{ stage: "observer", provider: "anthropic-3", errorClass: "429", count: 2 },
			{ stage: "dropper", provider: "openai-codex-2", errorClass: "auth", count: 1 },
		]);
	});

	it("prints the --by-day table and the failure counts", () => {
		const root = fixture();
		writeFileSync(join(root, "--project--", "failed.jsonl"), JSON.stringify({
			type: "custom", id: "f1", timestamp: new Date().toISOString(), customType: "om.worker.failed",
			data: { stage: "reflector", provider: "anthropic-3", model: "claude-sonnet-5-5", errorClass: "429", message: "429" },
		}));
		const today = new Date().toISOString().slice(0, 10);

		const result = spawnSync(BIN, ["--days", "3", "--dir", root, "--by-day"], { encoding: "utf8" });

		expect(result.status).toBe(0);
		expect(result.stdout).toMatch(new RegExp(`${today}\\s+observer\\s+anthropic-2/claude-sonnet-5-5\\s+2\\s+\\$0\\.7500`));
		expect(result.stdout).toMatch(/reflector\s+anthropic-3\s+429\s+1/);
		expect(result.stdout + result.stderr).not.toContain(SECRET_TEXT);
	});

	it("prints counts only, never session text", () => {
		const root = fixture();
		const result = spawnSync(BIN, ["--days", "3", "--dir", root], { encoding: "utf8" });
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("observer");
		expect(result.stdout).toContain("anthropic-2/claude-sonnet-5-5");
		expect(result.stdout).toMatch(/unrecorded/);
		expect(result.stdout + result.stderr).not.toContain(SECRET_TEXT);
	});
});
