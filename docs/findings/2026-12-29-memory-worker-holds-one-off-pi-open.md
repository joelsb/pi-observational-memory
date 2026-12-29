# A memory worker keeps a one-off `pi -p` open after its answer

## Symptom

There is no error string. `pi -p` prints its answer in about 4 s but exits after 18 to 58 s, and sometimes not within 200 s (`timeout` gives exit 124).

## Wrong diagnosis it invites

"That machine is slow" or "agents-sync is slow". The same waits happen on the Mac and on OMEN with `AGENTS_SYNC_OFF=1`. The sync only adds up to 15 s before the answer.

## Mechanism

- `stageDue` (`src/hooks/consolidation-trigger.ts`) uses `realTokensSinceAnchor` (`src/session-ledger/progress.ts`). With no coverage marker yet it returns the whole context, system prompt and tools included: about 72,000 tokens against `observeAfterTokens` of 10,000.
- So the observer is due at the first `turn_end`, even after a one-word exchange.
- `session_shutdown` closes the worker connections but does not abort the run. pi-ai then retries over HTTP, and Node cannot exit while that socket is open.
- The session is already over, so the observations are not saved.

## Fix

None yet. Candidate: abort the run at `session_shutdown` when nothing can be saved any more. Until then, set `PI_OBSERVATIONAL_MEMORY_PASSIVE=true` for a one-off command.

## Proof

Prompt: `Reply with the single word ready. Use no tools.`, all extensions, `AGENTS_SYNC_OFF=1`.

- Failing case, `timeout 45 pi -p --no-session`: OMEN 36.6, 20.8, 18.2 and 38.0 s; Mac 37.1 s, two over 45 s, 41.5 s.
- Passing case, the same with `PI_OBSERVATIONAL_MEMORY_PASSIVE=true`: OMEN 4.9, 4.2, 4.2 and 4.2 s; Mac 4.4, 3.2, 3.3 and 3.1 s.
- A trace of `fetch` on OMEN showed calls to `chatgpt.com/backend-api/codex/responses` starting after `session_shutdown`, and one open TCP socket until exit.
- A saved session on the Mac, killed after 200 s, held no `om.*` entry.

## Status

Cause proven: seen by the agent session that ran the commands, 2026-12-29. Not fixed.
