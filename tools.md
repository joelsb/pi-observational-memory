# Repo tools

Scripts that serve this repo live in `bin/`, one row each here.

| Name | Command | Prints | Location |
|---|---|---|---|
| om-context-window | `bin/om-context-window [provider/modelId]` (default `$PI_PROVIDER/$PI_MODEL`) | context window pi resolves for the model and its source layer (pi-ai built-in catalog of the base provider, so `anthropic-2` reads `anthropic`, then `~/.pi/agent/models-store.json` overlay, then `~/.pi/agent/models.json` `models` and `modelOverrides`), plus the derived `compactAfterTokens`, `compactionMaxRetainedTokens` and `compactionSummaryMaxTokens` from the `observational-memory` settings of the cwd. Exit 1 when the model is unknown. `PI_AI_DATA_DIR` overrides where pi-ai model data is read. | `bin/om-context-window`, logic in `bin/om-context-window.mjs`, test `tests/om-context-window.test.ts` |
