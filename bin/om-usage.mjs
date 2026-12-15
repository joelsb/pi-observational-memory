// Sum the `worker` records observational-memory writes on its ledger entries
// (om.observations.recorded, om.reflections.recorded, om.observations.dropped)
// per stage and model. Prints counts and model names only, never session text.
// Node built-ins only; run through bin/om-usage.
import { createReadStream, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const STAGE_BY_TYPE = {
	"om.observations.recorded": "observer",
	"om.reflections.recorded": "reflector",
	"om.observations.dropped": "dropper",
};
const STAGES = ["observer", "reflector", "dropper"];
const FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cost"];

function jsonlFilesSince(dir, sinceMs) {
	const files = [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return files;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...jsonlFilesSince(path, sinceMs));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			try {
				if (statSync(path).mtimeMs >= sinceMs) files.push(path);
			} catch {
				// vanished between readdir and stat
			}
		}
	}
	return files;
}

function number(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Totals per stage and `provider/model`, plus entries with no `worker` record per stage. */
export async function summarizeUsage({ sessionsDir, days, now = Date.now() }) {
	const files = jsonlFilesSince(sessionsDir, now - days * 86_400_000);
	const rows = new Map();
	const unrecorded = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
	for (const file of files) {
		const lines = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
		for await (const line of lines) {
			if (!line.includes('"customType":"om.')) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			const stage = entry?.type === "custom" ? STAGE_BY_TYPE[entry.customType] : undefined;
			if (!stage) continue;
			const worker = entry.data?.worker;
			if (!worker || typeof worker !== "object") {
				unrecorded[stage]++;
				continue;
			}
			const model = [worker.provider, worker.model].filter((part) => typeof part === "string").join("/") || "unknown";
			const key = `${stage}\u0000${model}`;
			const row = rows.get(key) ?? { stage, model, runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			row.runs++;
			for (const field of FIELDS) row[field] += number(worker.usage?.[field]);
			rows.set(key, row);
		}
	}
	const sorted = [...rows.values()].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || a.model.localeCompare(b.model));
	return { files: files.length, rows: sorted, unrecorded };
}

function parseArgs(argv) {
	const args = { days: 3, sessionsDir: join(homedir(), ".pi", "agent", "sessions") };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--days") args.days = Number(argv[++i]);
		else if (argv[i] === "--dir") args.sessionsDir = argv[++i];
		else return { error: `unknown argument: ${argv[i]}` };
	}
	if (!Number.isFinite(args.days) || args.days <= 0) return { error: "--days must be a positive number" };
	return args;
}

function table(header, rows) {
	const widths = header.map((cell, i) => Math.max(cell.length, ...rows.map((row) => row[i].length)));
	return [header, ...rows].map((row) => row.map((cell, i) => (i < 2 ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  ")).join("\n");
}

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.error) {
		console.error(`om-usage: ${args.error}\nusage: om-usage [--days N] [--dir <sessions dir>]`);
		return 2;
	}
	const summary = await summarizeUsage(args);
	const int = (n) => Math.round(n).toLocaleString("en-US");
	const rows = summary.rows.map((row) => [row.stage, row.model, int(row.runs), int(row.input), int(row.output), int(row.cacheRead), int(row.cacheWrite), `$${row.cost.toFixed(4)}`]);
	for (const stage of STAGES) {
		if (summary.unrecorded[stage] > 0) rows.push([stage, "unrecorded", int(summary.unrecorded[stage]), "-", "-", "-", "-", "-"]);
	}
	console.log(`om-usage: ${summary.files} session file(s) modified in the last ${args.days} day(s) under ${args.sessionsDir}`);
	console.log(rows.length > 0 ? table(["stage", "model", "runs", "input", "output", "cacheRead", "cacheWrite", "cost"], rows) : "no memory-worker entries found");
	return 0;
}
