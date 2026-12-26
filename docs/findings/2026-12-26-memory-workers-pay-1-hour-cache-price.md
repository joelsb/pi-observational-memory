# Memory workers pay Anthropic's 1-hour cache price

## Symptom

There is no error string. On `claude-sonnet-5-5`, each worker's recorded cost works out at $4.00 per million cache-write tokens, not the $2.50 of a 5-minute write.
From 2026-12-22 01:00 to 2026-12-26 09:00 UTC this held for all 5,077 runs with cache writes on one account, and writes were $871 of $958 list price.

## Wrong diagnosis it invites

"Memory runs too often" or "Sonnet is too expensive". Both affect cost, but this part is only the price paid for each write.

## Mechanism

- An extension outside this repo sets `PI_CACHE_RETENTION=long` in `process.env` for interactive sessions, so the chat keeps its cache for an hour.
- Workers run in the same process and passed no `cacheRetention`. pi-ai's `anthropic-messages.js` then reads the variable and sends `cache_control` with `ttl: "1h"`.
- A worker rereads its prompt only within its own run, so the longer lifetime buys almost nothing.

## Fix

The commit that adds this file: `workerCacheOptions` (`src/agents/worker-cache.ts`) returns `cacheRetention: "short"` on `anthropic-messages`. Other providers are unchanged.

## Proof

- Failing case, tests without the fix: `npx vitest run tests/worker-cache` printed `AssertionError: expected undefined to be 'short'` and `Tests  3 failed | 10 passed (13)`.
- Passing case: `npm test` printed `Tests  473 passed (473)`.
- Real observer runs on `anthropic-2` with `PI_CACHE_RETENTION=long`: before the fix, 16,830 tokens written at $4.00 per million; after it, 11,528 at $2.50.

## Status

proven working for the observer: seen by the agent session that made the fix, 2026-12-26. The reflector and dropper use the same function and are covered by the tests only.

## Do not undo

Do not remove the option because "the environment already decides": that value is chosen for the chat.
