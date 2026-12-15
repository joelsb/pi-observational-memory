import { describe, expect, it } from "vitest";

import { runDropper } from "../src/agents/dropper/agent.js";
import { runObserver } from "../src/agents/observer/agent.js";
import { runReflector } from "../src/agents/reflector/agent.js";
import { createUsageAccumulator } from "../src/agents/worker-usage.js";
import { observation, reflection } from "./fixtures/session.js";

const turnOne = {
	input: 100,
	output: 20,
	cacheRead: 1000,
	cacheWrite: 0,
	totalTokens: 1120,
	cost: { input: 0.001, output: 0.002, cacheRead: 0.0003, cacheWrite: 0, total: 0.0033 },
};
const turnTwo = {
	input: 50,
	output: 10,
	cacheRead: 2000,
	cacheWrite: 300,
	totalTokens: 2360,
	cost: { input: 0.0005, output: 0.001, cacheRead: 0.0006, cacheWrite: 0.001, total: 0.0031 },
};

function loopEmitting(events: any[]): any {
	return (() => ({
		async *[Symbol.asyncIterator]() {
			for (const event of events) yield event;
		},
		result: async () => ({}),
	})) as any;
}

const usageEvents = [
	{ type: "message_start", message: { role: "assistant", usage: turnOne } },
	{ type: "message_end", message: { role: "assistant", stopReason: "toolUse", usage: turnOne } },
	{ type: "turn_end", message: { role: "assistant", usage: turnOne }, toolResults: [] },
	{ type: "message_end", message: { role: "toolResult" } },
	{ type: "message_end", message: { role: "assistant", stopReason: "stop", usage: turnTwo } },
];

const expectedTotal = { input: 150, output: 30, cacheRead: 3000, cacheWrite: 300, totalTokens: 3480, cost: 0.0064 };

describe("worker usage accumulator", () => {
	it("sums assistant usage over turns", () => {
		const usage = createUsageAccumulator();
		usage.add(turnOne);
		usage.add(turnTwo);
		const total = usage.total();
		expect(total).toMatchObject({ input: 150, output: 30, cacheRead: 3000, cacheWrite: 300, totalTokens: 3480 });
		expect(total?.cost).toBeCloseTo(0.0064, 10);
	});

	it("omits fields no turn reported and returns undefined when nothing was reported", () => {
		const usage = createUsageAccumulator();
		expect(usage.total()).toBeUndefined();
		usage.add({ input: 7, output: 3 });
		usage.add(undefined);
		expect(usage.total()).toEqual({ input: 7, output: 3 });
	});
});

describe("workers report usage from assistant message_end events only", () => {
	it("observer", async () => {
		const usage = createUsageAccumulator();
		await runObserver({
			model: {} as any,
			priorReflections: [],
			priorObservations: [],
			chunk: "[Source entry id: entry-a]\nhello",
			allowedSourceEntryIds: ["entry-a"],
			agentLoop: loopEmitting(usageEvents),
			onUsage: usage.add,
		});
		expect(usage.total()).toMatchObject({ input: 150, output: 30, cacheRead: 3000, cacheWrite: 300, totalTokens: 3480 });
		expect(usage.total()?.cost).toBeCloseTo(expectedTotal.cost, 10);
	});

	it("reflector", async () => {
		const usage = createUsageAccumulator();
		await runReflector({
			model: {} as any,
			reflections: [],
			observations: [observation("aaaaaaaaaaaa")],
			agentLoop: loopEmitting(usageEvents),
			onUsage: usage.add,
		});
		expect(usage.total()).toMatchObject({ input: 150, output: 30, totalTokens: 3480 });
	});

	it("dropper", async () => {
		const usage = createUsageAccumulator();
		await runDropper({
			model: {} as any,
			reflections: [reflection("eeeeeeeeeeee", ["aaaaaaaaaaaa"])],
			observations: [
				observation("aaaaaaaaaaaa", { relevance: "medium", tokenCount: 50 }),
				observation("bbbbbbbbbbbb", { relevance: "low", tokenCount: 50 }),
			],
			targetTokens: 20,
			agentLoop: loopEmitting(usageEvents),
			onUsage: usage.add,
		});
		expect(usage.total()).toMatchObject({ input: 150, output: 30, totalTokens: 3480 });
	});
});
