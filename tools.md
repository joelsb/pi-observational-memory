# Repo tools

Scripts that serve this repo live in `bin/`, one row each here.

| Name | Command | Prints | Location |
|---|---|---|---|
| om-context-window | `bin/om-context-window [provider/modelId]` (default `$PI_PROVIDER/$PI_MODEL`) | context window pi resolves for the model and its source layer (pi-ai built-in catalog of the base provider, so `anthropic-2` reads `anthropic`, then `~/.pi/agent/models-store.json` overlay, then `~/.pi/agent/models.json` `models` and `modelOverrides`), plus the derived `compactAfterTokens`, `compactionMaxRetainedTokens` and `compactionSummaryMaxTokens` from the `observational-memory` settings of the cwd. Exit 1 when the model is unknown. `PI_AI_DATA_DIR` overrides where pi-ai model data is read. | `bin/om-context-window`, logic in `bin/om-context-window.mjs`, test `tests/om-context-window.test.ts` |
| om-usage | `bin/om-usage [--days N] [--dir <sessions dir>]` (defaults `3`, `~/.pi/agent/sessions`) | memory-worker runs, input, output, cacheRead, cacheWrite and cost per stage and `provider/model`, summed from the `worker` record on `om.observations.recorded`, `om.reflections.recorded` and `om.observations.dropped` entries in session files modified in the last N days; entries without `worker` (written before usage recording) are counted as `unrecorded` per stage. Counts and model names only, never session text. | `bin/om-usage`, logic in `bin/om-usage.mjs`, test `tests/om-usage.test.ts` |
