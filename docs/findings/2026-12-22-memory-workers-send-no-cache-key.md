# Memory workers send Codex no prompt cache key

## Symptom

There is no error string. Memory workers on `openai-codex-2/gpt-6.3-astra` read almost nothing from the prompt cache.
Observer share, `cacheRead / (input + cacheRead + cacheWrite)`, measured 2026-12-22 with the key not sent:

| Machine | Observer runs | Share read from cache |
|---|---|---|
| Mac | 364 | 4.1% |
| ssh-joel | 245 | 2.9% |
| OMEN | 164 | 4.4% |

Chat on the same account read 96% from cache.

## Wrong diagnosis it invites

"Astra is simply expensive", or "worker prompts have nothing reusable". Sonnet workers read about 56% of their input from cache.

## Mechanism

- `runObserver`, `runReflector` and `runDropper` (`src/agents/<stage>/agent.ts`) built their agent loop config without a `sessionId`.
- pi-ai's `openai-codex-responses.js` sets `prompt_cache_key` from `options.sessionId`, so the worker requests carried no key. Chat passes its session id, so it has one.

## Fix

- d257178: each stage sends its own stable key, `om-<stage>-<session id>`, on `openai-codex-responses` only (`src/agents/worker-cache.ts`). pi-ai keeps a Codex connection open per session id, so `session_shutdown` closes the workers' connections.
- 6ea91e7: the key is behind the setting `workerPromptCacheKey`, off by default, because package commits reach every machine. On 2026-12-22 it is on only on the Mac.

## Proof

This proves the key is sent, not that it raises cache reads.

- Failing case, `src` at d257178^ with the test file from d257178: `npx vitest run tests/worker-cache.test.ts` printed `AssertionError: expected undefined to be 'om-observer-01a29d44-cc5b-75d1-b369-6…'` and `Tests  4 failed | 3 passed (7)`.
- Passing case, at 6ea91e7: the same command printed `Tests  7 passed (7)`.
- Real pi run, observed by the agent session that made the fix on 2026-12-22: with the setting on, the Codex websocket carried session id `om-observer-<session>`; with it off, it did not.

## Status

unverified: the effect on cache reads is not measured, because the account is at its weekly limit until 2026-12-26 21:53 UTC. A check is scheduled for 2026-12-27.

## Do not undo

- Keep one key per stage, never the chat's own session id: each stage has its own prompt, and the chat's id belongs to the chat's cache and connection.
- Keep the `session_shutdown` cleanup: pi closes only the chat's own connection, so the workers' would stay open until pi-ai's idle timeout.
