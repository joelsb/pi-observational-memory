# Memory worker failure warnings are not in session files

## Symptom
Counting `observer failed` / `reflector failed` / `dropper failed` warnings with `429` in `~/.pi/agent/sessions` since 2026-12-16 returned 0 on Mac, ssh-joel, ssh-joelpv and OMEN, while `worker.rotations` showed 9 rotations on 2026-12-17.

## Wrong diagnosis it invites
Zero failures, so account rotation is healthy. Every match the search found was source code quoted in a tool result, not a warning.

## Mechanism
Worker failures are shown with `ctx.ui.notify(..., "warning")` (`src/runtime.ts`, `src/hooks/consolidation-trigger.ts`, `src/hooks/compaction-catch-up.ts`). pi renders notify in the TUI and does not append it to the session `.jsonl`. `debugLog` writes `~/.pi/agent/observational-memory/debug.ndjson` only when debug logging is enabled, and no machine has that file.

## Fix
None in code. Measure worker health from what is persisted: `worker.rotations` and `worker.provider` on `om.*` ledger entries. A run that fails on every account leaves no entry and stays invisible.

## Proof
- Failing method: session-file search printed only quoted source lines, for example `Observational memory: ${phase} failed: ${message}` in a `toolResult`, and 0 real warnings on all four machines.
- Working method: ledger read printed `rotations 2026-12-17 dropper anthropic-3 2` and `rotations 2026-12-17 observer openai-codex-2 1` on the Mac, the same pattern on ssh-joel and OMEN.

## Status
unverified: no session was watched showing a notify warning while its file was read.

## Do not undo
Do not report a session-file warning count as worker health.
