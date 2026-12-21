import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Account rotation for memory workers, driven by pi-multi-pass's own config.
 *
 * pi-multi-pass rotates the session's turns across accounts (pools) and
 * providers (chains); its rotation never reaches these workers, which call
 * pi-ai directly. This module reads the same files READ-ONLY and turns a tier
 * name into an ordered candidate list. Nothing here writes multi-pass files.
 */

export interface MultiPassPool {
	name: string;
	baseProvider: string;
	members: string[];
	enabled: boolean;
	cooldownMs?: number;
}

export interface MultiPassChain {
	name: string;
	enabled: boolean;
	entries: { pool: string; enabled: boolean }[];
}

export interface MultiPassTier {
	name: string;
	models: Record<string, string>;
}

export interface MultiPassConfig {
	pools: MultiPassPool[];
	chains: MultiPassChain[];
	tiers: MultiPassTier[];
	disabledProviders: string[];
}

export interface PoolCandidate {
	provider: string;
	id: string;
	pool: string;
}

export interface PoolSkip {
	provider: string;
	reason: "disabled" | "exhausted" | "cooling down";
}

export interface StagePool {
	tier: string;
	chain: string | undefined;
	candidates: PoolCandidate[];
	skipped: PoolSkip[];
}

/** pi-multi-pass's own default pool cooldown when a pool sets none. */
export const MULTI_PASS_DEFAULT_COOLDOWN_MS = 5 * 60 * 1000;

/** How long a worker that failed on an account skips it in later runs (this process only). */
export const ACCOUNT_COOLDOWN_MS = 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function strings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return undefined;
	}
}

/** `<agentDir>/multi-pass.json`, or undefined when absent or unreadable (old behaviour). */
export function readMultiPass(agentDir: string): MultiPassConfig | undefined {
	const raw = readJson(join(agentDir, "multi-pass.json"));
	if (!isRecord(raw)) return undefined;
	const pools: MultiPassPool[] = [];
	for (const pool of Array.isArray(raw.pools) ? raw.pools : []) {
		if (!isRecord(pool) || typeof pool.name !== "string" || typeof pool.baseProvider !== "string") continue;
		pools.push({
			name: pool.name,
			baseProvider: pool.baseProvider,
			members: strings(pool.members),
			enabled: pool.enabled !== false,
			...(typeof pool.cooldownMs === "number" && pool.cooldownMs >= 0 ? { cooldownMs: pool.cooldownMs } : {}),
		});
	}
	const chains: MultiPassChain[] = [];
	for (const chain of Array.isArray(raw.chains) ? raw.chains : []) {
		if (!isRecord(chain) || typeof chain.name !== "string") continue;
		const entries = (Array.isArray(chain.entries) ? chain.entries : [])
			.filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.pool === "string")
			.map((entry) => ({ pool: entry.pool as string, enabled: entry.enabled !== false }));
		chains.push({ name: chain.name, enabled: chain.enabled !== false, entries });
	}
	const tiers: MultiPassTier[] = [];
	for (const tier of Array.isArray(raw.tiers) ? raw.tiers : []) {
		if (!isRecord(tier) || typeof tier.name !== "string" || !isRecord(tier.models)) continue;
		const models: Record<string, string> = {};
		for (const [provider, id] of Object.entries(tier.models)) if (typeof id === "string" && id) models[provider] = id;
		tiers.push({ name: tier.name, models });
	}
	return { pools, chains, tiers, disabledProviders: strings(raw.disabledProviders) };
}

/** `<agentDir>/multi-pass-exhausted.json`: `{ provider: firstFailureMs }` written by pi-multi-pass. */
export function readExhaustedLedger(agentDir: string): Record<string, number> {
	const raw = readJson(join(agentDir, "multi-pass-exhausted.json"));
	const data: Record<string, number> = {};
	if (!isRecord(raw)) return data;
	for (const [provider, at] of Object.entries(raw)) if (typeof at === "number" && Number.isFinite(at)) data[provider] = at;
	return data;
}

/**
 * Ordered accounts for one tier: each enabled entry of the chain in order, that
 * pool's members in order, minus disabled providers, members pi-multi-pass's
 * ledger marks exhausted (within that pool's cooldown, as pi-multi-pass reads
 * it) and members this process saw fail within {@link ACCOUNT_COOLDOWN_MS}.
 * The model is the tier's entry for the pool's base provider; a pool the tier
 * does not map is skipped. `chain` defaults to the first enabled chain.
 */
export function poolCandidates(args: {
	multiPass: MultiPassConfig;
	tier: string;
	chain?: string;
	ledger?: Record<string, number>;
	failedAt?: ReadonlyMap<string, number>;
	now: number;
}): StagePool {
	const { multiPass, tier, now } = args;
	const chain = args.chain
		? multiPass.chains.find((candidate) => candidate.name === args.chain && candidate.enabled)
		: multiPass.chains.find((candidate) => candidate.enabled);
	const result: StagePool = { tier, chain: chain?.name, candidates: [], skipped: [] };
	const models = multiPass.tiers.find((candidate) => candidate.name === tier)?.models;
	if (!chain || !models) return result;
	const seen = new Set<string>();
	for (const entry of chain.entries) {
		if (!entry.enabled) continue;
		const pool = multiPass.pools.find((candidate) => candidate.name === entry.pool && candidate.enabled);
		const id = pool ? models[pool.baseProvider] : undefined;
		if (!pool || !id) continue;
		const poolCooldown = pool.cooldownMs ?? MULTI_PASS_DEFAULT_COOLDOWN_MS;
		for (const provider of pool.members) {
			if (seen.has(provider)) continue;
			seen.add(provider);
			if (multiPass.disabledProviders.includes(provider)) {
				result.skipped.push({ provider, reason: "disabled" });
				continue;
			}
			const exhaustedAt = args.ledger?.[provider];
			if (exhaustedAt !== undefined && now - exhaustedAt < poolCooldown) {
				result.skipped.push({ provider, reason: "exhausted" });
				continue;
			}
			const failedAt = args.failedAt?.get(provider);
			if (failedAt !== undefined && now - failedAt < ACCOUNT_COOLDOWN_MS) {
				result.skipped.push({ provider, reason: "cooling down" });
				continue;
			}
			result.candidates.push({ provider, id, pool: pool.name });
		}
	}
	return result;
}

// Mirrors pi-multi-pass's RATE_LIMIT_PATTERNS (extensions/multi-sub.ts): every
// one is a reason to hand the call to another account, including credit
// exhaustion that providers phrase as a 400.
const RATE_LIMIT_PATTERNS = [
	/usage.?limit/i,
	/rate.?limit/i,
	/spend.?limit/i,
	/limit.*reached/i,
	/too many requests/i,
	/overloaded/i,
	/capacity/i,
	/\b429\b/,
	/quota/i,
	/out of (extra )?usage/i,
	/credit balance is too low/i,
	/insufficient[_ ]credit/i,
];

// The account cannot authenticate: another account may.
const AUTH_PATTERNS = [
	/\b401\b/,
	/authentication[_ ]error/i,
	/authentication failed/i,
	/unauthori[sz]ed/i,
	/invalid.{0,12}api.?key/i,
	/no API key/i,
	/OAuth/,
	/refresh token/i,
	/token has expired/i,
];

/** True when a worker error means "this account cannot serve the call, try another one". */
export function isRotatableError(message: string): boolean {
	return RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(message)) || AUTH_PATTERNS.some((pattern) => pattern.test(message));
}

const TIMEOUT_PATTERNS = [/timed?.?out/i, /ETIMEDOUT/, /deadline exceeded/i];

/** Error class recorded on `om.worker.failed`: "429" covers every rate-limit, quota and credit pattern above. */
export type WorkerErrorClass = "429" | "auth" | "timeout" | "other";

export function classifyWorkerError(message: string): WorkerErrorClass {
	if (RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(message))) return "429";
	if (AUTH_PATTERNS.some((pattern) => pattern.test(message))) return "auth";
	if (TIMEOUT_PATTERNS.some((pattern) => pattern.test(message))) return "timeout";
	return "other";
}
