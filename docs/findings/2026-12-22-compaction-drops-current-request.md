# Compaction in the middle of a turn drops the user's current request

## Symptom

There is no error string. After a compaction in the middle of a long turn, the agent no longer knows what it was asked and digs through the raw session file to find out.

## Wrong diagnosis it invites

"The observer had not reached the message." It had: coverage was past the cut, so the hook accepted Pi's cut and dropped the source entry as designed.

## Mechanism

- Pi's cut can fall inside a turn, after the user message that started it.
- `handleCompaction` (`src/hooks/compaction-hook.ts`) rendered only observations and reflections, which paraphrase. Nothing carried the message's own words.

## Fix

The commit that adds this file: `renderCutOffUserRequest` (`src/hooks/current-user-request.ts`) quotes the latest user message at the end of the summary when it sits before the first kept entry.

## Proof

- Failing case, before the fix: `npx vitest run tests/compaction-current-request.test.ts` printed `AssertionError: expected 'These are condensed memories from ear…' to contain 'Count the red kites.\nThen list the b…'`.
- Passing case: the same command printed `Tests  7 passed (7)`.
- Replay of the affected session's entries through the hook, run by the agent that made the fix: the stored summary did not contain the request, the new one did, with the same first kept entry.

## Status

unverified: not yet observed in a live compaction.

## Do not undo

- Compare against the resolved cut, not Pi's proposed one: the hook can move the cut back and keep the message.
- Subtract the quoted request from the records' budget, or a large paste pushes the summary over `compactionSummaryMaxTokens`.
- A message sent by an extension through `pi.sendUserMessage` is stored exactly like a typed one, so it is quoted too. Only `custom_message` entries can be told apart.
