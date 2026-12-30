# ADR 0001: Keep injected skill and rule text out of observer input

**Status:** Accepted (JSB-199, decisions 27 and 28).

## Decision

The observer should remember what happened in a session, not internal instructions copied into it.
Omit system entries from the observer prompt.
Replace injected skill blocks, the repo skill catalog, and successful reads or unambiguous shell prints of skill and rule files with short notes naming the skill or path.
Keep surrounding user text and the full output of failed reads, mixed commands, and ambiguous tool results.

Use the same projection for observation and reflection scheduling: omitted text contributes only the cost of its replacement note, and system entries count zero.
Use provider growth only when it does not span an omission, and take the first valid assistant reply as the provider baseline when there is no coverage or compaction.
Keep raw session entries, existing memories, recall, and compaction token accounting unchanged.

## Evidence

In the original December 29 measurement, one system entry contributed an estimated 33,778 tokens against a 10,000-token observer threshold.
With no coverage or compaction, the provider clock reported the full initial context of 72,106 tokens.
Either number alone could make the observer due after the first short reply.
The session census also found 8.2 million characters of skill or rule reads among 145.5 million tool-result characters, and 1.3 million characters of skill blocks among 3.5 million user-message characters.

The Round 1 replay of 472 Mac sessions reduced serialized source-block characters from 203,219,058 to 193,067,363, a difference of 10,151,695.
The replay measures source blocks, not actual requests, provider tokens, or billing.
The implementation and regressions are in JSB-199 commits `7eac77f`, `3a3e1e0`, and `85ef9d3`, and the Round 2 parallel-call regression.

## Costs and rejected alternatives

A rule that was only read can be remembered as read, but its contents are not available to the memory writer from that read.
Words typed inside a complete pasted block that matches Pi's exact envelope can be omitted with the skill body, because the transcript cannot distinguish the two.
The original remains available through the session and normal recall.
Ambiguous results and blocks are retained even if that means sending some injected text.

- Do not strip every `<skill` match. Literal tags, incomplete blocks, and quoted examples can contain the user's own instructions.
- Do not omit the whole output of a mixed shell command. A command can print rules and also report real work.
- Do not filter or rewrite existing memories. Change future observer input without altering previously stored records.

## Revisit when

Revisit the shape check if Pi exposes reliable origin metadata for injected skill blocks, or changes the shape it writes.
Revisit the filtering policy if normal sessions repeatedly lose important context that was available only in the omitted material.
