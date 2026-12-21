# Expired OAuth token skips account rotation and lands on a spent fallback

## Symptom

Every observer run in a session warned, in pairs:

- `observer failed (observer stream ended with stopReason "error": Your authentication token has expired. Please try refreshing it.); retrying with fallback model`
- `observer failed: observer stream ended with stopReason "error": 429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's monthly spend limit. Please try again later."}`

The session's own turns on another Anthropic account kept working.

## Wrong diagnosis it invites

"Anthropic is down" or "the memory chain is broken", because the chat on Anthropic works while memory fails on Anthropic.

## Mechanism

- The primary pooled account (`openai-codex-2`) had its token invalidated by the provider, while `auth.json` still showed a future `expires`, so pi never refreshed it.
- `AUTH_PATTERNS` in `src/account-pool.ts` had no pattern for `token has expired`, so `classifyWorkerError` returned `other` and `isRotatableError` returned false: no rotation to the other pool accounts (`om.worker.failed` showed `errorClass: "other"`, `rotations: 0`).
- The run then went to `fallbackModel`, a fixed provider (`anthropic`) that was at its monthly spend limit. A fixed fallback never rotates.

## Fix

- `token has expired` is an auth error: the worker rotates to the next pool account.
- `fallbackModel` accepts `{ tier, thinking }`: it walks the `chain`'s pools like a tier stage, skips the account and model that just failed, and rotates on a rate-limit, quota or auth error (`Runtime.fallbackPool`, `rotateAccount(..., fallback, exclude)`, `runRotating` in `src/hooks/consolidation-trigger.ts`).
- Commit: the commit that adds this file.

## Proof

- Failing case, before the fix: `npx vitest run tests/account-pool.test.ts` printed `Tests  2 failed | 13 passed (15)` (`expected false to be true` for the expired-token message; the tier fallback stopped at `[ 'openai-codex-2/gpt-6.3-astra/high' ]`).
- Passing case, after the fix: `npx vitest run` printed `Tests  441 passed (441)`.

## Status

unverified: tests pass; the live rotation on a real expired token is not yet observed.

## Do not undo

- Do not narrow `AUTH_PATTERNS` back to 401 only: providers phrase an invalidated OAuth token without a status code.
- Do not make a tier fallback retry the account and model that just failed: that repeats the failure instead of adding a second chance.
