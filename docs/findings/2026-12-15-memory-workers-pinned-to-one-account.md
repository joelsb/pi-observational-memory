# Memory workers pinned to one account fail on its spend limit

## Symptom
Every observer run warned: `observer failed: observer stream ended with stopReason "error": 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's monthly spend limit. Please try again later."}}`

## Wrong diagnosis it invites
A short-lived rate limit that clears on retry, or a broken extension. The main session keeps working, so it looks like a memory-only bug.

## Mechanism
Stage models were configured as a fixed `{provider, id}` (`anthropic-2`). `Runtime.resolveModel` (`src/runtime.ts`) always returned that account. pi-multi-pass rotates accounts only for the session's own turns, never for extension worker calls, so a monthly spend limit on one account stopped every worker run.

## Fix
`d6bee7a`: stage keys accept `{tier, thinking}`. `src/account-pool.ts` builds candidates from `~/.pi/agent/multi-pass.json` (chain, pools, tiers, disabledProviders), and a quota, spend or auth error rotates to the next account with a 1 hour skip.

## Proof
- Failing: Joel's screenshot of a live session, 2026-12-15, observer 429 on `anthropic-2` three runs in a row. `tests/account-pool.test.ts` before the fix: `expected "vi.fn()" to be called 2 times, but got 1 times`.
- Passing: `npm test` printed `Tests  429 passed (429)`. The resolver against the real Mac config printed `anthropic/claude-sonnet-5-5 > anthropic-2/claude-sonnet-5-5 > anthropic-3/claude-sonnet-5-5 > openai-codex-2/gpt-6.2-sol`.

## Status
proven working: the JSB-65 measurement agent read `worker.rotations` on 2026-12-18 and found 3 rotated runs on 2026-12-17 on each of Mac, ssh-joel and OMEN, each ending with recorded output on `anthropic-3` or `openai-codex-2`.

## Do not undo
Do not set stage keys back to a fixed `{provider, id}` on a machine with pi-multi-pass pools.
