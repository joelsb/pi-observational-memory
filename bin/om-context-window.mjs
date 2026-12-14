// Resolve the context window pi uses for a provider/model and the observational-memory
// budgets derived from it. Node built-ins only; run through bin/om-context-window.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function contextWindowOf(model) {
	return model && typeof model.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : undefined;
}

/** Built-in catalog provider for `provider`: itself, or the multi-pass base (`anthropic-2` -> `anthropic`). */
function catalogProvider(provider, dataDir) {
	if (existsSync(join(dataDir, `${provider}.json`))) return provider;
	const match = provider.match(/^(.+)-(\d+)$/);
	return match ? match[1] : provider;
}

function builtinModels(dataDir, provider) {
	const raw = readJson(join(dataDir, `${provider}.json`));
	if (!raw || typeof raw !== "object") return [];
	return Object.values(raw).flatMap((models) => (Array.isArray(models) ? models : []));
}

/**
 * Layers, lowest first, mirroring pi's provider composer and pi-multi-pass:
 * built-in pi-ai catalog of the base provider, the models-store.json remote
 * overlay of that base provider, models.json custom `models` of the exact
 * provider, then models.json `modelOverrides` of the exact provider.
 */
export function resolveContextWindow({ provider, modelId, agentDir, dataDir }) {
	const base = catalogProvider(provider, dataDir);
	const modelsJson = readJson(join(agentDir, "models.json"))?.providers?.[provider];
	const layers = [
		[`built-in catalog (${base})`, builtinModels(dataDir, base).find((m) => m?.id === modelId)],
		[`models-store.json overlay (${base})`, readJson(join(agentDir, "models-store.json"))?.[base]?.models?.find?.((m) => m?.id === modelId)],
		[`models.json models (${provider})`, modelsJson?.models?.find?.((m) => m?.id === modelId)],
		[`models.json modelOverrides (${provider})`, modelsJson?.modelOverrides?.[modelId]],
	];
	let result;
	for (const [source, model] of layers) {
		const contextWindow = contextWindowOf(model);
		if (contextWindow !== undefined) result = { contextWindow, source };
	}
	return result;
}

/** Agent dir the way pi resolves it (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`). */
export function agentDirFromEnv(env = process.env) {
	const dir = env.PI_CODING_AGENT_DIR;
	if (!dir) return join(homedir(), ".pi", "agent");
	return dir === "~" ? homedir() : dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
}

/** pi-ai's built-in model data next to the `pi` on PATH, else this repo's dev dependency. */
export function findDataDir(env = process.env) {
	if (env.PI_AI_DATA_DIR) return env.PI_AI_DATA_DIR;
	const tail = join("dist", "providers", "data");
	const candidates = [];
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		const bin = join(dir, "pi");
		if (!dir || !existsSync(bin)) continue;
		let current = dirname(realpathSync(bin));
		while (current !== dirname(current)) {
			if (readJson(join(current, "package.json"))?.name === "@earendil-works/pi-coding-agent") {
				candidates.push(join(current, "node_modules", "@earendil-works", "pi-ai", tail), join(dirname(current), "pi-ai", tail));
				break;
			}
			current = dirname(current);
		}
		break;
	}
	candidates.push(fileURLToPath(new URL("../node_modules/@earendil-works/pi-ai/dist/providers/data", import.meta.url)));
	return candidates.find((dir) => existsSync(dir));
}

/**
 * Load the package's own config module. `src/config.ts` imports only
 * `getAgentDir` from pi at runtime; an installed checkout has no pi in its
 * node_modules, so that import is answered by a shim with pi's semantics.
 */
async function loadOmConfigModule(env) {
	const { registerHooks } = await import("node:module");
	const shim = `export function getAgentDir() { return ${JSON.stringify(agentDirFromEnv(env))}; }`;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "@earendil-works/pi-coding-agent") {
				return { url: `data:text/javascript,${encodeURIComponent(shim)}`, shortCircuit: true };
			}
			return nextResolve(specifier, context);
		},
	});
	return import(new URL("../src/config.ts", import.meta.url).href);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
	const arg = argv[0] ?? (env.PI_PROVIDER && env.PI_MODEL ? `${env.PI_PROVIDER}/${env.PI_MODEL}` : undefined);
	const slash = arg?.indexOf("/") ?? -1;
	if (!arg || slash <= 0) {
		process.stderr.write("usage: om-context-window [provider/modelId]   (default: $PI_PROVIDER/$PI_MODEL)\n");
		return 2;
	}
	const provider = arg.slice(0, slash);
	const modelId = arg.slice(slash + 1);
	const dataDir = findDataDir(env);
	if (!dataDir) {
		process.stderr.write("om-context-window: pi-ai model data not found; set PI_AI_DATA_DIR\n");
		return 1;
	}
	const resolved = resolveContextWindow({ provider, modelId, agentDir: agentDirFromEnv(env), dataDir });
	if (!resolved) {
		process.stderr.write(`om-context-window: no context window found for ${provider}/${modelId}\n`);
		return 1;
	}
	const config = await loadOmConfigModule(env);
	const om = config.loadConfig(process.cwd(), env);
	const { contextWindow } = resolved;
	const lines = [
		`model: ${provider}/${modelId}`,
		`contextWindow: ${contextWindow}`,
		`source: ${resolved.source}`,
		`compactAfterTokensMode: ${om.compactAfterTokensMode}`,
		`compactAfterTokens: ${config.resolveCompactAfterTokens(om, contextWindow)}`,
		`compactionMaxRetainedTokens: ${config.resolveCompactionMaxRetainedTokens(om, contextWindow)}`,
		`compactionSummaryMaxTokens: ${config.resolveCompactionSummaryMaxTokens(om, contextWindow)}`,
	];
	process.stdout.write(`${lines.join("\n")}\n`);
	return 0;
}
