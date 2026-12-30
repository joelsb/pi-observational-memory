# A memory worker keeps a one-off `pi -p` open after its answer

## Symptom

There is no error string. `pi -p` prints its answer in about 4 s but exits after 18 to 58 s, and sometimes not within 200 s (`timeout` gives exit 124).

## Wrong diagnosis it invites

"That machine is slow" or "agents-sync is slow". The same waits happen on the Mac and on OMEN with `AGENTS_SYNC_OFF=1`. The sync only adds up to 15 s before the answer.

## Mechanism

- Before the token accounting fix, `stageDue` (`src/hooks/consolidation-trigger.ts`) used the whole provider context before any coverage or compaction, including system prompt and tools: about 72,000 tokens against `observeAfterTokens` of 10,000.
- The local estimate also counted the system entry, at 33,778 tokens. Both estimates exceeded the threshold, so the observer could be due at the first `turn_end`, even after a one-word exchange.
- Before the fix, `session_shutdown` closed worker connections but did not cancel the run. Requests continued over HTTP, and Node waited on the open socket.
- Pi invalidates the outgoing extension instance after its shutdown handlers return. The old instance can no longer append entries after that point. With `--no-session` there is no session file to save to at any point.

## Fix

Abort background consolidation before closing its connections on `session_shutdown`. Only shutdown stops waiting for worker account lookups and suppresses their failure handling. A `consolidateWhenIdle` pause still lets in-flight account lookups finish and handle failures, without restarting a paused stream. Do not cancel Pi's own credential writes or the observer that Pi awaits during compaction.

Worker scheduling now uses projected source estimates: the system entry counts zero and removed skill and rule text counts only as its note. Without coverage or compaction, provider growth starts at the first assistant reply with valid usage. Ignore the provider delta if it spans an omission. Compaction still counts raw source.

## Proof

Prompt: `Reply with the single word ready. Use no tools.`, all extensions, `AGENTS_SYNC_OFF=1`.

- Failing case, `timeout 45 pi -p --no-session`: OMEN 36.6, 20.8, 18.2 and 38.0 s; Mac 37.1 s, two over 45 s, 41.5 s.
- Passing case, the same with `PI_OBSERVATIONAL_MEMORY_PASSIVE=true`: OMEN 4.9, 4.2, 4.2 and 4.2 s; Mac 4.4, 3.2, 3.3 and 3.1 s.
- A trace of `fetch` on OMEN showed calls to `chatgpt.com/backend-api/codex/responses` starting after `session_shutdown`, and one open TCP socket until exit.
- A saved session on the Mac, killed after 200 s, held no `om.*` entry.
- Fix verification on the Mac, `AGENTS_SYNC_OFF=1 timeout 60 pi -p --no-session --no-extensions` with only observational memory and multi-pass loaded: before the fix, `ready` printed at 6.843 s and exit 124 followed at 60.019 s. At `8a6a8b1`, all six runs printed `ready` and exited 0 within 0.1 s of the answer (0.057 to 0.092 s).

## Status

Proven working: the exit implementation session reproduced the delay and verified all six exits at `8a6a8b1` on 2026-12-30. The worker token accounting fix is covered by the observer scheduling tests.
