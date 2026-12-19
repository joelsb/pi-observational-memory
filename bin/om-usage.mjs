// Sum the `worker` records observational-memory writes on its ledger entries
// (om.observations.recorded, om.reflections.recorded, om.observations.dropped)
// per stage and model, and count om.worker.failed entries per stage, provider
// and error class. An entry counts when its own timestamp is inside the window
// (file mtime when it has none); file mtime only pre-filters which files are read.
// Prints counts and model names only, never session text.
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
const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite"];
const FIELDS = [...TOKEN_FIELDS, "cost"];

const WORKER_FAILED = "om.worker.failed";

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
				const { mtimeMs } = statSync(path);
				if (mtimeMs >= sinceMs) files.push({ path, mtimeMs });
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

function stageOrder(a, b) {
	return STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage);
}

/**
 * Totals per stage and `provider/model`, entries with no `worker` record per
 * stage, runs and cost per UTC day, stage and model (`byDay`), and failed
 * attempts per stage, provider and error class (`failures`).
 */
export async function summarizeUsage({ sessionsDir, days, now = Date.now() }) {
	const sinceMs = now - days * 86_400_000;
	const files = jsonlFilesSince(sessionsDir, sinceMs);
	const rows = new Map();
	const dayRows = new Map();
	const failureRows = new Map();
	const unrecorded = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
	for (const file of files) {
		const lines = createInterface({ input: createReadStream(file.path, "utf8"), crlfDelay: Infinity });
		for await (const line of lines) {
			if (!line.includes('"customType":"om.')) continue;
			let entry;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (entry?.type !== "custom") continue;
			const parsed = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
			const atMs = Number.isFinite(parsed) ? parsed : file.mtimeMs;
			if (atMs < sinceMs) continue;
			if (entry.customType === WORKER_FAILED) {
				const data = entry.data ?? {};
				const failure = {
					stage: typeof data.stage === "string" ? data.stage : "unknown",
					provider: typeof data.provider === "string" ? data.provider : "unknown",
					errorClass: typeof data.errorClass === "string" ? data.errorClass : "other",
				};
				const key = `${failure.stage}\u0000${failure.provider}\u0000${failure.errorClass}`;
				const row = failureRows.get(key) ?? { ...failure, count: 0 };
				row.count++;
				failureRows.set(key, row);
				continue;
			}
			const stage = STAGE_BY_TYPE[entry.customType];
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
			const day = new Date(atMs).toISOString().slice(0, 10);
			const dayKey = `${day}\u0000${key}`;
			const dayRow = dayRows.get(dayKey) ?? { day, stage, model, runs: 0, cost: 0 };
			dayRow.runs++;
			dayRow.cost += number(worker.usage?.cost);
			dayRows.set(dayKey, dayRow);
		}
	}
	const sorted = [...rows.values()].sort((a, b) => stageOrder(a, b) || a.model.localeCompare(b.model));
	const byDay = [...dayRows.values()].sort((a, b) => a.day.localeCompare(b.day) || stageOrder(a, b) || a.model.localeCompare(b.model));
	const failures = [...failureRows.values()].sort((a, b) => stageOrder(a, b) || a.provider.localeCompare(b.provider) || a.errorClass.localeCompare(b.errorClass));
	return { files: files.length, rows: sorted, unrecorded, byDay, failures };
}

async function printWindow({ sessionsDir, from, to }) {
	const start = Date.parse(from), end = Date.parse(to);
	const rows = new Map();
	const seen = new Set();
	for (const file of jsonlFilesSince(sessionsDir, -Infinity)) {
		const lines = createInterface({ input: createReadStream(file.path, "utf8"), crlfDelay: Infinity });
		for await (const line of lines) {
			let entry;
			try { entry = JSON.parse(line); } catch { continue; }
			const at = Date.parse(entry?.timestamp);
			if (!(start <= at && at < end)) continue;
			const chat = entry.type === "message" && entry.message?.role === "assistant";
			if (!chat && !(entry.type === "custom" && Object.hasOwn(STAGE_BY_TYPE, entry.customType))) continue;
			const source = chat ? entry.message : entry.data?.worker;
			const kind = chat ? "chat" : "memory";
			const account = typeof source?.provider === "string" ? source.provider : "unknown";
			if (typeof entry.id === "string" && entry.id) {
				const identity = JSON.stringify([kind, at, entry.id]);
				if (seen.has(identity)) continue;
				seen.add(identity);
			}
			const key = JSON.stringify([kind, account]);
			const row = rows.get(key) ?? { kind, account, runs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, zero: 0, missing: 0 };
			row.runs++;
			for (const field of TOKEN_FIELDS) row[field] += number(source?.usage?.[field]);
			const cost = chat ? source.usage?.cost?.total : source?.usage?.cost;
			if (Number.isFinite(cost)) {
				row.cost += cost;
				if (cost === 0) row.zero++;
			} else row.missing++;
			rows.set(key, row);
		}
	}
	console.log(`om-usage: [${from}, ${to}) - recorded estimates only, not a bill or provider balance`);
	const ordered = [...rows.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.account.localeCompare(b.account));
	console.log(ordered.length ? table(
		["source", "account", "runs", "input", "output", "cacheRead", "cacheWrite", "estimate", "zero", "missing"],
		ordered.map(r => [r.kind, r.account, ...[r.runs, r.input, r.output, r.cacheRead, r.cacheWrite].map(String),
			r.runs === r.missing ? "-" : `$${r.cost.toFixed(4)}`, String(r.zero), String(r.missing)]),
	) : "no matching entries");
}

function parseArgs(argv) {
	const args = { days: 3, sessionsDir: join(homedir(), ".pi", "agent", "sessions"), byDay: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--days") args.days = Number(argv[++i]);
		else if (argv[i] === "--from" || argv[i] === "--to") args[argv[i].slice(2)] = argv[++i];
		else if (argv[i] === "--by-day") args.byDay = true;
		else if (argv[i] === "--dir") args.sessionsDir = argv[++i];
		else return { error: `unknown argument: ${argv[i]}` };
	}
	if ("from" in args || "to" in args) {
		const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
		const valid = value => utc.test(value) && Number.isFinite(Date.parse(value)) &&
			new Date(value).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"));
		if (!valid(args.from) || !valid(args.to) || Date.parse(args.from) >= Date.parse(args.to) || argv.includes("--days") || args.byDay)
			return { error: "use --from and --to with increasing UTC timestamps, without --days or --by-day" };
	}
	if (!Number.isFinite(args.days) || args.days <= 0) return { error: "--days must be a positive number" };
	return args;
}

/** Columns before `leftColumns` are left-aligned text, the rest right-aligned numbers. */
function table(header, rows, leftColumns = 2) {
	const widths = header.map((cell, i) => Math.max(cell.length, ...rows.map((row) => row[i].length)));
	return [header, ...rows].map((row) => row.map((cell, i) => (i < leftColumns ? cell.padEnd(widths[i]) : cell.padStart(widths[i]))).join("  ")).join("\n");
}

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	if (args.error) {
		console.error(`om-usage: ${args.error}\nusage: om-usage [--dir <sessions dir>] [--days N [--by-day] | --from UTC --to UTC]`);
		return 2;
	}
	if (args.from || args.to) {
		await printWindow(args);
		return 0;
	}
	const summary = await summarizeUsage(args);
	const int = (n) => Math.round(n).toLocaleString("en-US");
	const rows = summary.rows.map((row) => [row.stage, row.model, int(row.runs), int(row.input), int(row.output), int(row.cacheRead), int(row.cacheWrite), `$${row.cost.toFixed(4)}`]);
	for (const stage of STAGES) {
		if (summary.unrecorded[stage] > 0) rows.push([stage, "unrecorded", int(summary.unrecorded[stage]), "-", "-", "-", "-", "-"]);
	}
	console.log(`om-usage: entries from the last ${args.days} day(s) in ${summary.files} session file(s) under ${args.sessionsDir}`);
	console.log(rows.length > 0 ? table(["stage", "model", "runs", "input", "output", "cacheRead", "cacheWrite", "cost"], rows) : "no memory-worker entries found");
	if (args.byDay && summary.byDay.length > 0) {
		console.log("\nper UTC day");
		console.log(table(["day", "stage", "model", "runs", "cost"], summary.byDay.map((row) => [row.day, row.stage, row.model, int(row.runs), `$${row.cost.toFixed(4)}`]), 3));
	}
	console.log("\nfailed attempts (om.worker.failed)");
	console.log(summary.failures.length > 0
		? table(["stage", "provider", "errorClass", "count"], summary.failures.map((row) => [row.stage, row.provider, row.errorClass, int(row.count)]), 3)
		: "none recorded");
	return 0;
}
