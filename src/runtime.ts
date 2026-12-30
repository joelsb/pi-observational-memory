import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { poolCandidates, readExhaustedLedger, readMultiPass, type StagePool } from "./account-pool.js";
import { type Config, type ConfiguredModel, DEFAULTS, isTierModel, type LastGoodSettings, loadConfig, type MemoryStage, stageOverride } from "./config.js";
import { debugLog } from "./debug-log.js";

/** `pool` minus the candidate serving exactly `model` (same account and model id). */
function withoutModel(pool: StagePool, model: { provider?: string; id?: string } | undefined): StagePool {
	if (!model) return pool;
	return { ...pool, candidates: pool.candidates.filter((candidate) => candidate.provider !== model.provider || candidate.id !== model.id) };
}

export type ResolveResult =
	| {
			ok: true;
			model: unknown;
			apiKey?: string;
			headers?: Record<string, string>;
			env?: Record<string, string>;
			baseUrl?: string;
			/** True when this result came from `config.fallbackModel` after the primary failed. */
			fallbackUsed?: boolean;
			/** Primary failure reason recorded when `fallbackUsed` is true. */
			primaryFailure?: string;
			/** True when this model came from the stage's account pool (tier config), so a rate-limit failure may rotate. */
			pooled?: boolean;
	  }
	| { ok: false; reason: string };

/**
 * Mirrors pi's own request-auth acceptance rule (`AgentSession._getRequiredRequestAuth`):
 * resolved auth is usable when it carries an apiKey OR at least one header value.
 * OAuth providers (kimi-coding, xai, openai-codex, anthropic OAuth, …) authenticate via
 * `toAuth()` returning `{ headers: { Authorization: "Bearer …" } }` with no apiKey, and
 * pi-ai providers accept a caller-supplied Authorization header in place of an apiKey.
 *
 * NOTE: a `false` result does NOT mean "unauthenticated" — see `resolveModel`. Providers
 * that authenticate at request time (Amazon Bedrock SigV4 from AWS_PROFILE/SSO, Google
 * Vertex ADC) legitimately expose neither an apiKey nor a header, because pi signs their
 * requests itself.
 */
function hasUsableAuth(auth: { apiKey?: unknown; headers?: unknown }): boolean {
	if (typeof auth.apiKey === "string" && auth.apiKey.length > 0) return true;
	return countUsableHeaders(auth.headers) > 0;
}

/** How many headers the auth payload carries at all (diagnostics only, never values). */
function countHeaders(headers: unknown): number {
	return headers && typeof headers === "object" ? Object.keys(headers as Record<string, unknown>).length : 0;
}

/** How many headers carry a non-empty string value — the ones pi could actually send. */
function countUsableHeaders(headers: unknown): number {
	if (!headers || typeof headers !== "object") return 0;
	return Object.values(headers as Record<string, unknown>).filter(
		(value) => typeof value === "string" && value.length > 0,
	).length;
}

/**
 * Upper bound for the error text shown in a TUI warning.
 *
 * Provider failures can carry an entire response body (a gateway 400 is often a JSON
 * document), and `ui.notify(..., "warning")` is rendered into pi's transcript, not a
 * transient toast: every newline in the message becomes a transcript row. Flatten the
 * text to one bounded line for the UI while the raw message keeps flowing into
 * `lastObserverError` / `debugLog`, where multi-line detail is still useful.
 */
export const MAX_NOTIFY_ERROR_CHARS = 200;

export function formatNotifyError(message: string): string {
	const flattened = message.replace(/\s+/g, " ").trim();
	return flattened.length > MAX_NOTIFY_ERROR_CHARS ? `${flattened.slice(0, MAX_NOTIFY_ERROR_CHARS)}…` : flattened;
}

/**
 * How long to wait for the availability re-check in `recheckProviderCredential`, and how
 * long before the same provider may be re-checked again.
 *
 * The re-check is network-free and measured at ~1ms on a warm Bedrock/SSO host, but
 * `checkAuth` can block on a provider's own credential resolution, so it is bounded. The
 * re-arm interval keeps an unauthenticated host from paying the cost on every
 * consolidation while still recovering within a session when credentials are renewed out
 * of band (`aws sso login` in another terminal, `gcloud auth application-default login`).
 */
const AVAILABILITY_RECHECK_TIMEOUT_MS = 5_000;
const AVAILABILITY_RECHECK_REARM_MS = 60_000;

type NotifyLevel = "warning" | "info" | "error";
type Notify = (message: string, type?: NotifyLevel) => void;
export type ConsolidationPhase = MemoryStage;

/**
 * Whether pi positively reports a working credential source for this model's provider.
 *
 * `ModelRegistry.hasConfiguredAuth(model)` is true when pi's availability check
 * (`ModelRuntime.checkAuth`) resolved *something* for the provider — an API key, a
 * stored credential, or an ambient source such as `AWS_PROFILE` / `AWS_ACCESS_KEY_ID`
 * / gcloud ADC. Combined with `auth.ok === true` and an auth payload that carries
 * nothing, that is the signature of a provider pi signs at request time:
 *
 *   pi has a credential source, and deliberately hands the caller nothing to attach.
 *
 * Measured on a Bedrock/SSO host (pi 0.84.2), with `AWS_PROFILE` exported:
 *   checkAuth("amazon-bedrock") -> { source: "AWS_PROFILE", type: "api_key" }
 *   hasConfiguredAuth(model)    -> true
 *   getApiKeyAndHeaders(model)  -> { ok: true, apiKey: undefined, headers: undefined }
 * `googleVertexProvider`'s ADC branch returns the same empty-auth resolution.
 *
 * The inverse case — `hasConfiguredAuth === false` with an empty auth payload — is a
 * provider pi could not authenticate at all (no key, no ambient source). That must
 * keep failing: it is the ordinary "not logged in" state, not ambient auth.
 *
 * Defensive: older pi versions and partial test doubles may not expose this, and an
 * unknown answer must not be read as "authenticated".
 */
function hasConfiguredProviderCredential(registry: unknown, model: unknown): boolean {
	try {
		return (registry as { hasConfiguredAuth?: (m: unknown) => unknown }).hasConfiguredAuth?.(model) === true;
	} catch {
		return false;
	}
}

export interface ResolveCtx {
	model: unknown;
	modelRegistry: any;
	hasUI: boolean;
	ui?: { notify: Notify };
	signal?: AbortSignal;
}

/** Stop waiting on session-owned auth without interrupting Pi's credential writes. */
async function awaitLookup<T>(lookup: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return lookup();
	signal.throwIfAborted();
	let abort!: () => void;
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
	});
	try {
		return await Promise.race([cancelled, (async () => lookup())()]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

export interface LaunchCtx {
	hasUI: boolean;
	ui?: { notify: Notify };
}

export class Runtime {
	config: Config = { ...DEFAULTS };
	private readonly lastGoodSettings: LastGoodSettings = new Map();
	consolidationInFlight = false;
	consolidationPromise: Promise<void> | null = null;
	consolidationPhase: ConsolidationPhase | undefined;
	/** Aborts the in-flight consolidation run's model calls (see `consolidateWhenIdle`). */
	consolidationAbortController: AbortController | undefined;
	compactInFlight = false;
	compactHookInFlight = false;
	/** Set by the proactive trigger just before `ctx.compact()`; the compaction hook reads and clears it to record `details.trigger`. */
	omCompactRequested = false;
	resolveFailureNotified = false;
	lastObserverError: string | undefined;
	lastReflectorError: string | undefined;
	lastDropperError: string | undefined;
	/** provider -> epoch ms a worker call last failed on it with a rotatable error (see `rotateAccount`). */
	accountFailedAt = new Map<string, number>();
	/** Agent dir holding multi-pass.json; overridable for tests. */
	agentDir: string | undefined;
	/** provider -> epoch ms of the last availability re-check (see `recheckProviderCredential`). */
	availabilityRecheckedAt = new Map<string, number>();
	/** Deliberate-empty backoff (#23): skip observer re-fires over the same span until enough new tokens arrive. */
	observerEmptyBackoff: {
		sessionIdentity: string | undefined;
		coverageId: string | undefined;
		sourceTokensAtEmpty: number;
		providerTokensAtEmpty?: number;
	} | undefined;

	/**
	 * Re-read the settings, so a running session picks up changes. Every hook and
	 * command calls this first. While a consolidation run or a compaction hook is
	 * in flight it does nothing: those read `this.config` across awaits and must
	 * finish on the settings they started with. An unreadable settings file keeps
	 * its last good content.
	 */
	ensureConfig(cwd: string): void {
		if (this.consolidationInFlight || this.compactHookInFlight) return;
		this.config = loadConfig(cwd, process.env, this.lastGoodSettings);
	}

	/**
	 * Resolve the model memory workers should use.
	 *
	 * Order: the stage's own model key (`observerModel`, `reflectorModel`,
	 * `dropperModel`) when `stage` is given, then `config.model`, then the session
	 * model; a configured model absent from Pi's registry is skipped with a
	 * warning. Then `config.fallbackModel` when the primary resolution fails. With
	 * no fallback configured the primary reason is returned unchanged; with a
	 * configured-but-broken fallback both reasons are reported.
	 */
	async resolveModel(ctx: ResolveCtx, stage?: MemoryStage): Promise<ResolveResult> {
		ctx.signal?.throwIfAborted();
		const pool = stage ? this.stagePool(stage) : undefined;
		const primary = pool ? await this.resolvePooled(ctx, pool) : await this.resolvePrimaryModel(ctx, stage);
		ctx.signal?.throwIfAborted();
		if (primary.ok) return primary;
		const fallback = await this.resolveFallbackModel(ctx, stage);
		ctx.signal?.throwIfAborted();
		if (!fallback.ok) {
			return this.config.fallbackModel
				? { ok: false, reason: `${primary.reason}; ${fallback.reason}` }
				: primary;
		}
		const provider = (fallback.model as { provider?: string }).provider ?? "unknown";
		const id = (fallback.model as { id?: string }).id ?? "unknown";
		if (ctx.hasUI && ctx.ui) {
			ctx.ui.notify(
				`Observational memory: primary model unavailable (${primary.reason}); using fallback ${provider}/${id}`,
				"warning",
			);
		}
		debugLog("resolve.fallback_used", { provider, id, primaryFailure: primary.reason });
		return { ...fallback, fallbackUsed: true, primaryFailure: primary.reason };
	}

	/**
	 * The stage's account pool when its config is a tier (`{tier}`) and
	 * pi-multi-pass's multi-pass.json exists; undefined means the stage resolves
	 * exactly as before. Re-read on every call so ledger and config edits apply.
	 */
	stagePool(stage: MemoryStage, now = Date.now(), failedAt: ReadonlyMap<string, number> = this.accountFailedAt): StagePool | undefined {
		const override = stageOverride(this.config, stage);
		return isTierModel(override) ? this.tierPool(override.tier, now, failedAt) : undefined;
	}

	/** The fallback's account pool when `fallbackModel` is a tier, otherwise undefined. */
	fallbackPool(now = Date.now(), failedAt: ReadonlyMap<string, number> = this.accountFailedAt): StagePool | undefined {
		const target = this.config.fallbackModel;
		return isTierModel(target) ? this.tierPool(target.tier, now, failedAt) : undefined;
	}

	private tierPool(tier: string, now: number, failedAt: ReadonlyMap<string, number>): StagePool | undefined {
		const agentDir = this.agentDir ?? getAgentDir();
		const multiPass = readMultiPass(agentDir);
		if (!multiPass) return undefined;
		return poolCandidates({
			multiPass,
			tier,
			chain: this.config.chain,
			ledger: readExhaustedLedger(agentDir),
			failedAt,
			now,
		});
	}

	/** The first pool account that is in Pi's registry and has usable auth. */
	private async resolvePooled(ctx: ResolveCtx, pool: StagePool): Promise<ResolveResult> {
		const reasons: string[] = [];
		for (const candidate of pool.candidates) {
			const model = ctx.modelRegistry.find(candidate.provider, candidate.id);
			if (!model) {
				reasons.push(`${candidate.provider}/${candidate.id} not found`);
				continue;
			}
			const result = await this.resolveCandidate(ctx, model);
			if (result.ok) return { ...result, pooled: true };
			reasons.push(result.reason);
		}
		const skipped = pool.skipped.map((skip) => `${skip.provider} ${skip.reason}`);
		const detail = [...reasons, ...skipped].join(", ") || "no accounts";
		return { ok: false, reason: `no account available for tier ${pool.tier} on chain ${pool.chain ?? "none"} (${detail})` };
	}

	/**
	 * A pooled worker call failed with a rate-limit, quota or auth error: skip
	 * that account for {@link ACCOUNT_COOLDOWN_MS} and resolve the next one.
	 * Writes nothing to disk; pi-multi-pass's files stay read-only.
	 */
	async rotateAccount(
		ctx: ResolveCtx,
		stage: MemoryStage,
		failedProvider: string,
		fallback = false,
		exclude?: { provider?: string; id?: string },
	): Promise<ResolveResult> {
		ctx.signal?.throwIfAborted();
		const now = Date.now();
		// Skip the failed provider for this lookup, but do not commit a cooldown
		// for a rotation cancelled while looking up the replacement account.
		const failedAt = new Map(this.accountFailedAt).set(failedProvider, now);
		try {
			const pool = fallback ? this.fallbackPool(now, failedAt) : this.stagePool(stage, now, failedAt);
			if (!pool) return { ok: false, reason: `${fallback ? "fallback" : stage} has no account pool` };
			const resolved = await this.resolvePooled(ctx, withoutModel(pool, exclude));
			ctx.signal?.throwIfAborted();
			const next: ResolveResult = resolved.ok && fallback ? { ...resolved, fallbackUsed: true } : resolved;
			debugLog("resolve.account_rotated", {
				stage,
				from: failedProvider,
				to: next.ok ? (next.model as { provider?: string }).provider : undefined,
			});
			return next;
		} finally {
			if (!ctx.signal?.aborted) this.accountFailedAt.set(failedProvider, now);
		}
	}

	/**
	 * The effective primary model object for a stage, without auth: the first of
	 * the stage key, `config.model` and the session model that Pi's registry knows.
	 * Pass `notify` to warn about each configured model that is missing.
	 */
	private selectPrimaryModel(ctx: ResolveCtx, stage: MemoryStage | undefined, notify: boolean): unknown {
		const candidates: { label: string; target: ConfiguredModel }[] = [];
		const override = stage ? stageOverride(this.config, stage) : undefined;
		if (stage && override && !isTierModel(override)) candidates.push({ label: `${stage} model`, target: override });
		if (this.config.model) candidates.push({ label: "model", target: this.config.model });
		for (const [index, { label, target }] of candidates.entries()) {
			const found = ctx.modelRegistry.find(target.provider, target.id);
			if (found) return found;
			if (notify && ctx.hasUI && ctx.ui) {
				const next = candidates[index + 1]?.target;
				const using = next ? `${next.provider}/${next.id}` : "session model";
				ctx.ui.notify(
					`Observational memory: configured ${label} ${target.provider}/${target.id} not found, using ${using}`,
					"warning",
				);
			}
		}
		return ctx.model;
	}

	/** The stage's configured model, then `config.model`, when it resolves in Pi's registry, otherwise the session model. */
	private async resolvePrimaryModel(ctx: ResolveCtx, stage?: MemoryStage): Promise<ResolveResult> {
		const model = this.selectPrimaryModel(ctx, stage, true);
		if (!model) return { ok: false, reason: "no model available (session has no model and no observational-memory model configured)" };
		return this.resolveCandidate(ctx, model);
	}

	/**
	 * Resolve `config.fallbackModel` with the same auth rules as the primary path.
	 * Exposed so the consolidation stages can retry a failed model call once.
	 * Returns `ok: false` when unset, identical to the configured primary, absent
	 * from the registry, or carrying no usable credentials.
	 */
	async resolveFallbackModel(
		ctx: ResolveCtx,
		stage?: MemoryStage,
		failed?: { provider?: string; id?: string },
	): Promise<ResolveResult> {
		const target = this.config.fallbackModel;
		if (!target) return { ok: false, reason: "no fallback model configured" };
		if (isTierModel(target)) {
			const pool = this.fallbackPool();
			if (!pool) return { ok: false, reason: `fallback tier ${target.tier} has no account pool` };
			// Retrying the account and model that just failed is not a fallback.
			return this.resolvePooled(ctx, withoutModel(pool, failed));
		}
		// Misconfiguration guard: a fallback identical to the effective primary would
		// re-run the exact failure instead of adding a second chance. The effective
		// primary is chosen exactly as `resolvePrimaryModel` chooses it.
		const effectivePrimary = this.selectPrimaryModel(ctx, stage, false) as { provider?: string; id?: string } | undefined;
		if (effectivePrimary && effectivePrimary.provider === target.provider && effectivePrimary.id === target.id) {
			return { ok: false, reason: `fallback model ${target.provider}/${target.id} is identical to the effective primary model` };
		}
		const model = ctx.modelRegistry.find(target.provider, target.id);
		if (!model) return { ok: false, reason: `fallback model ${target.provider}/${target.id} not found` };
		return this.resolveCandidate(ctx, model);
	}

	/** Apply Pi's request-auth acceptance rule to one already-selected model. */
	private async resolveCandidate(ctx: ResolveCtx, model: unknown): Promise<ResolveResult> {
		const auth = await awaitLookup(async () => ctx.modelRegistry.getApiKeyAndHeaders(model), ctx.signal);
		ctx.signal?.throwIfAborted();
		const provider = (model as { provider?: string }).provider ?? "unknown";
		const isOAuth = ctx.modelRegistry.isUsingOAuth?.(model) === true;
		// `auth.ok === false` is the only unambiguous failure: pi returns it when a
		// provider requires a request auth header and no credential resolved.
		//
		// `auth.ok === true` with neither apiKey nor headers, for a provider pi DOES
		// report a credential source for, is not a failure — it is how pi describes a
		// provider that authenticates at request time: Amazon Bedrock signing SigV4 from
		// ambient AWS credentials (`bedrockAuth.resolve` returns `{ auth: {}, source:
		// "AWS_PROFILE" }`), Google Vertex using ADC (same empty resolution). pi's own
		// native streaming path forwards no apiKey either, and its pre-prompt gate is
		// merely `hasConfiguredAuth(provider) || checkAuth(provider) !== undefined` —
		// om's pre-flight check must not be stricter than pi's own. Treating it as "no
		// auth" aborted consolidation before the model was ever called, disabling
		// observational memory silently — no error, no cost, no latency — on such hosts.
		//
		// Three cases deliberately keep failing: OAuth providers, where an empty
		// resolution means the credentials no longer resolve and the user must log in
		// again; a credential that resolved to an empty *string* key, which is a
		// misconfiguration rather than ambient auth; and a provider pi reports no
		// credential source for at all, which is simply unauthenticated.
		const usable = hasUsableAuth(auth);
		const resolvedEmptyApiKey = typeof auth.apiKey === "string" && auth.apiKey.length === 0;
		let providerCredentialConfigured = hasConfiguredProviderCredential(ctx.modelRegistry, model);
		// pi's gate has TWO halves and never trusts the snapshot alone (agent-session.js):
		//
		//   hasConfiguredAuth(provider) || (await checkAuth(provider)) !== undefined
		//
		// `hasConfiguredAuth` reads `snapshot.configuredProviders`, which is populated by an
		// availability pass — and left untouched when that pass is skipped
		// (`refreshOnCreate: false`), aborted, or FAILS (its catch records `availabilityError`
		// and returns). A provider whose credential could not be checked at startup — an
		// expired SSO token, say — is therefore absent from the snapshot for the rest of the
		// session, even after the user renews it out of band. pi recovers on the next turn
		// because its second half re-checks live; reading only the snapshot half would leave
		// consolidation dead for the whole session, which is the same silent-failure class as
		// the bug this gate was fixed for.
		//
		// The facade exposes no `checkAuth`, but `refresh({ providers })` performs the same
		// live check and then updates the snapshot, so re-reading afterwards is equivalent.
		// Only attempted when everything else already looks like the ambient shape, so an
		// ordinary unauthenticated provider still fails on the first call.
		if (auth.ok === true && !usable && !isOAuth && !resolvedEmptyApiKey && !providerCredentialConfigured) {
			providerCredentialConfigured = await this.recheckProviderCredential(ctx.modelRegistry, model, provider, ctx.signal);
			ctx.signal?.throwIfAborted();
		}
		const signsAtRequestTime =
			auth.ok === true && !isOAuth && !resolvedEmptyApiKey && providerCredentialConfigured;
		if (!auth.ok || (!usable && !signsAtRequestTime)) {
			const reason = isOAuth
				? `authentication failed for provider "${provider}" — OAuth credentials may have expired; run '/login ${provider}' to re-authenticate`
				: `no API key or auth headers for provider "${provider}"`;
			// The reason string alone cannot tell `ok: false` from `ok: true` with nothing to
			// carry, which is what made the ambient-credential outage un-diagnosable from the
			// debug log. Record the decision inputs — booleans and counts only, never values.
			debugLog("resolve.rejected", {
				provider,
				reason,
				authOk: auth.ok === true,
				hasApiKey: typeof auth.apiKey === "string" && auth.apiKey.length > 0,
				resolvedEmptyApiKey,
				headerCount: countHeaders(auth.headers),
				usableHeaderCount: countUsableHeaders(auth.headers),
				isOAuth,
				providerCredentialConfigured,
				signsAtRequestTime,
			});
			return { ok: false, reason };
		}
		if (!usable) {
			debugLog("resolve.request_time_signing", { provider, providerCredentialConfigured });
		}
		// Match pi's request model: OAuth may route to an account-specific endpoint
		// (e.g. Copilot Business). Do not mutate the shared session/registry model.
		const requestModel = auth.baseUrl ? { ...(model as object), baseUrl: auth.baseUrl } : model;
		return {
			ok: true,
			model: requestModel,
			apiKey: auth.apiKey as string | undefined,
			headers: auth.headers as Record<string, string> | undefined,
			env: auth.env as Record<string, string> | undefined,
			baseUrl: auth.baseUrl as string | undefined,
		};
	}

	/**
	 * Re-check one provider's credential live, then re-read pi's snapshot.
	 *
	 * Implements the second half of pi's own auth gate for the only case that needs it: an
	 * otherwise-ambient-looking resolution whose provider is missing from a stale or never
	 * populated availability snapshot. Bounded and rate-limited; only throws on run cancellation.
	 */
	private async recheckProviderCredential(registry: unknown, model: unknown, provider: string, runSignal?: AbortSignal): Promise<boolean> {
		const last = this.availabilityRecheckedAt.get(provider);
		const now = Date.now();
		if (last !== undefined && now - last < AVAILABILITY_RECHECK_REARM_MS) return false;
		this.availabilityRecheckedAt.set(provider, now);

		const refresh = (registry as { refresh?: (options?: unknown) => Promise<unknown> }).refresh;
		if (typeof refresh !== "function") {
			debugLog("resolve.availability_recheck", { provider, refreshed: false, reason: "registry exposes no refresh()" });
			return false;
		}

		const controller = new AbortController();
		const signal = runSignal ? AbortSignal.any([controller.signal, runSignal]) : controller.signal;
		let refreshError: string | undefined;
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, AVAILABILITY_RECHECK_TIMEOUT_MS);
		try {
			// allowNetwork:false — a credential re-check must not wait on a model-catalog fetch.
			// providers:[provider] — scope the work, and the snapshot writes, to the one provider.
			//
			// Both are honoured from pi 0.84; on pi 0.81 the facade is `refresh()` with no
			// parameters, delegating to `runtime.reloadConfig()`, which reloads models.json and
			// then runs a FULL, network-permitted availability pass. Passing the options is
			// harmless there, but the work is wider and slower — hence the race below rather
			// than relying on the abort signal, which that version never sees.
			await awaitLookup(() => refresh.call(registry, { allowNetwork: false, providers: [provider], signal }), signal);
		} catch (error) {
			runSignal?.throwIfAborted();
			if (!timedOut) refreshError = error instanceof Error ? error.message : String(error);
		} finally {
			clearTimeout(timer);
		}

		// Re-read even when the refresh reported an error or timed out: a scoped pass can
		// update the snapshot for this provider and still fail elsewhere.
		const recovered = hasConfiguredProviderCredential(registry, model);
		debugLog("resolve.availability_recheck", {
			provider,
			refreshed: refreshError === undefined && !timedOut,
			recovered,
			elapsedMs: Date.now() - now,
			timedOut,
			...(refreshError === undefined ? {} : { refreshError }),
		});
		return recovered;
	}

	launchConsolidationTask(ctx: LaunchCtx, work: () => Promise<void>): Promise<void> {
		this.consolidationInFlight = true;
		this.consolidationPhase = undefined;
		this.lastObserverError = undefined;
		this.lastReflectorError = undefined;
		this.lastDropperError = undefined;
		const controller = new AbortController();
		this.consolidationAbortController = controller;
		const promise = this.launchTrackedTask(ctx, "consolidation", work, () => {
			this.consolidationInFlight = false;
			this.consolidationPhase = undefined;
			if (this.consolidationAbortController === controller) this.consolidationAbortController = undefined;
			if (this.consolidationPromise === promise) this.consolidationPromise = null;
		});
		this.consolidationPromise = promise;
		return promise;
	}

	/** Abort the in-flight consolidation run, if any. Returns true when one was running. */
	abortConsolidation(): boolean {
		const controller = this.consolidationAbortController;
		if (!controller || !this.consolidationInFlight) return false;
		controller.abort();
		return true;
	}

	recordConsolidationStageError(ctx: LaunchCtx, phase: ConsolidationPhase, error: unknown): string {
		const message = error instanceof Error ? error.message : String(error);
		if (phase === "observer") this.lastObserverError = message;
		if (phase === "reflector") this.lastReflectorError = message;
		if (phase === "dropper") this.lastDropperError = message;
		if (ctx.hasUI && ctx.ui)
			ctx.ui.notify(`Observational memory: ${phase} failed: ${formatNotifyError(message)}`, "warning");
		return message;
	}

	private launchTrackedTask(
		ctx: LaunchCtx,
		label: string,
		work: () => Promise<void>,
		onFinally: (error: string | undefined) => void,
	): Promise<void> {
		const hasUI = ctx.hasUI;
		const ui = ctx.ui;
		return (async () => {
			let errorMessage: string | undefined;
			try {
				await work();
			} catch (error) {
				errorMessage = error instanceof Error ? error.message : String(error);
				if (hasUI && ui)
					ui.notify(`Observational memory: ${label} failed: ${formatNotifyError(errorMessage)}`, "warning");
			} finally {
				onFinally(errorMessage);
			}
		})();
	}
}
