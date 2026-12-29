# Findings

| Date | Finding | Status |
|---|---|---|
| 2026-12-15 | [Memory workers pinned to one account fail on its spend limit](2026-12-15-memory-workers-pinned-to-one-account.md) | proven working |
| 2026-12-18 | [Memory worker failure warnings are not in session files](2026-12-18-worker-failure-warnings-not-in-session-files.md) | proven working |
| 2026-12-21 | [Expired OAuth token skips account rotation and lands on a spent fallback](2026-12-21-expired-token-skips-rotation.md) | unverified |
| 2026-12-22 | [Memory workers send Codex no prompt cache key](2026-12-22-memory-workers-send-no-cache-key.md) | proven working |
| 2026-12-22 | [Compaction in the middle of a turn drops the user's current request](2026-12-22-compaction-drops-current-request.md) | unverified |
| 2026-12-26 | [Memory workers pay Anthropic's 1-hour cache price](2026-12-26-memory-workers-pay-1-hour-cache-price.md) | proven working |
| 2026-12-29 | [A memory worker keeps a one-off `pi -p` open after its answer](2026-12-29-memory-worker-holds-one-off-pi-open.md) | cause proven, not fixed |
