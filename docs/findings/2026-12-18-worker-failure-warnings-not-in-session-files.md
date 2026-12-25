# Memory worker failure warnings are not in session files

## Symptom
Counting `observer failed` / `reflector failed` / `dropper failed` warnings with `429` in `~/.pi/agent/sessions` since 2026-12-16 returned 0 on Mac, ssh-joel, ssh-joelpv and OMEN, while `worker.rotations` showed 9 rotations on 2026-12-17.

## Wrong diagnosis it invites
Zero failures, so account rotation is healthy. Every match the search found was source code quoted in a tool result, not a warning.

## Mechanism
Worker failures are shown with `ctx.ui.notify(..., "warning")` (`src/runtime.ts`, `src/hooks/consolidation-trigger.ts`, `src/hooks/compaction-catch-up.ts`). pi renders notify in the TUI and does not append it to the session `.jsonl`. `debugLog` writes `~/.pi/agent/observational-memory/debug.ndjson` only when debug logging is enabled, and no machine has that file.

## Fix
Commit f55bcaf: every failed worker attempt (consolidation observer, reflector, dropper, and the compaction catch-up observer), including one that rotates to another account or retries on `fallbackModel`, appends a custom entry `om.worker.failed` with `{ stage, provider, model, thinking, errorClass, message }` and `rotatedTo` or `fallbackUsed`.
`errorClass` is `429`, `auth`, `timeout` or `other`; `message` is cut to 200 characters.
Count failures with `bin/om-usage --days N`, which reads those entries by their own timestamp, never `ui.notify` text.

## Proof
- Failing method: session-file search printed only quoted source lines, for example `Observational memory: ${phase} failed: ${message}` in a `toolResult`, and 0 real warnings on all four machines.
- Working method: ledger read printed `rotations 2026-12-17 dropper anthropic-3 2` and `rotations 2026-12-17 observer openai-codex-2 1` on the Mac, the same pattern on ssh-joel and OMEN.

- Fix, passing case: on 2026-12-25 `bin/om-usage --days 8 --by-day` (9a9f71a) printed `observer   openai-codex-2  429           262` on the Mac, 309 on OMEN and 146 on ssh-joel, from `om.worker.failed` entries of 2026-12-19 to 2026-12-25.

## Status
proven working: the JSB-65 measurement session read these entries on the Mac, ssh-joel and OMEN on 2026-12-25. ssh-joelpv had no sessions in the window. Sessions not reloaded since 2026-12-18 write no entries, so a 0 there still means not recorded.

## Do not undo
Do not report a session-file warning count as worker health: count `om.worker.failed` entries.
Do not drop the `om.worker.failed` append from the rotation or fallback paths: those attempts end in a successful run and leave no other trace.
