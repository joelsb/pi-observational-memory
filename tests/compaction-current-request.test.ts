import { describe, expect, it, vi } from "vitest";

import { registerCompactionHook } from "../src/hooks/compaction-hook.js";
import { observation, observationsRecordedEntry, rawMessage, textCustomMessage, type TestEntry } from "./fixtures/session.js";

const HEADING = "## Current user request";

function user(id: string, content: unknown): TestEntry {
	return rawMessage(id, "", { message: { role: "user", content } });
}

function assistant(id: string): TestEntry {
	return rawMessage(id, "", {
		message: { role: "assistant", content: [{ type: "text", text: `step ${id}` }], stopReason: "toolUse" },
	});
}

function covered(id: string): TestEntry {
	return observationsRecordedEntry(`om-${id}`, {
		observations: [observation("aaaaaaaaaaaa", { sourceEntryIds: [id], tokenCount: 10 })],
		coversUpToId: id,
	});
}

async function compact(entries: TestEntry[], firstKeptEntryId: string, compactionSummaryMaxTokens?: number): Promise<string> {
	let handler: ((event: unknown, ctx: unknown) => Promise<any>) | undefined;
	const pi = { on: vi.fn((_name: string, cb: typeof handler) => { handler = cb; }), appendEntry: vi.fn() };
	const runtime = {
		config: { observationsPoolMaxTokens: 20_000, compactionSummaryMaxTokens },
		compactHookInFlight: false,
		ensureConfig: vi.fn(),
	};
	registerCompactionHook(pi as any, runtime as any);
	const result = await handler!(
		{ preparation: { firstKeptEntryId, tokensBefore: 123 }, branchEntries: entries, reason: "threshold" },
		{ cwd: "/tmp/project", hasUI: false, sessionManager: { getBranch: () => entries } },
	);
	return result.compaction.summary;
}

describe("current user request in the compaction summary", () => {
	it("quotes the latest user message when a mid-turn compaction cuts it off", async () => {
		const summary = await compact([
			user("u1", "Paint the fence green."),
			assistant("a1"),
			user("u2", "Count the red kites.\nThen list the blue ones."),
			assistant("a2"),
			covered("a2"),
			assistant("a3"),
		], "a3");

		expect(summary).toContain("Count the red kites.\nThen list the blue ones.");
		expect(summary.split(HEADING)).toHaveLength(2);
		expect(summary).not.toContain("Paint the fence green.");
	});

	it("adds nothing when the latest user message is still kept", async () => {
		const summary = await compact([
			user("u1", "Paint the fence green."),
			assistant("a1"),
			covered("a1"),
			user("u2", "Count the red kites."),
			assistant("a2"),
		], "u2");

		expect(summary).not.toContain(HEADING);
		expect(summary).not.toContain("Paint the fence green.");
		expect(summary).not.toContain("Count the red kites.");
	});

	it("does not take an extension message for the user's request", async () => {
		const summary = await compact([
			user("u1", "Count the red kites."),
			textCustomMessage("c1", "Background worker finished."),
			assistant("a1"),
			covered("a1"),
			textCustomMessage("c2", "Another worker finished."),
		], "c2");

		expect(summary).toContain("Count the red kites.");
		expect(summary).not.toContain("worker finished");
	});

	it("reads string content", async () => {
		const summary = await compact([user("u1", "Count the red kites."), assistant("a1"), covered("a1"), assistant("a2")], "a2");

		expect(summary.endsWith("\n\nCount the red kites.")).toBe(true);
	});

	it("names an image with a placeholder and never its data", async () => {
		const summary = await compact([
			user("u1", [{ type: "text", text: "What bird is this?" }, { type: "image", data: "QUJDRA==", mimeType: "image/png" }]),
			assistant("a1"),
			covered("a1"),
			assistant("a2"),
		], "a2");

		expect(summary.endsWith("\n\nWhat bird is this?\n[image]")).toBe(true);
		expect(summary).not.toContain("QUJDRA==");
	});

	it("keeps the start and end of an oversized message and marks the cut", async () => {
		const content = `START${"x".repeat(50_000)}END`;
		const summary = await compact([user("u1", content), assistant("a1"), covered("a1"), assistant("a2")], "a2", 25_000);

		const quoted = summary.slice(summary.indexOf("START"));
		expect(quoted).toMatch(/^STARTx+\n\n\[\.\.\. 40008 characters cut from the middle of this message \.\.\.\]\n\nx+END$/);
		expect(quoted.length).toBeLessThan(10_100);
	});

	it("keeps the whole summary inside its token budget", async () => {
		const observations = Array.from({ length: 200 }, (_, i) =>
			observation(i.toString(16).padStart(12, "0"), { content: "y".repeat(100), sourceEntryIds: ["a1"] }));
		const summary = await compact([
			user("u1", "x".repeat(50_000)),
			assistant("a1"),
			observationsRecordedEntry("om-a1", { observations, coversUpToId: "a1" }),
			assistant("a2"),
		], "a2", 2_000);

		expect(summary).toContain(HEADING);
		expect(summary).toContain("[0000000000c7]");
		expect(summary.length).toBeLessThanOrEqual(8_000);
	});
});
