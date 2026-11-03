# Compare observational-memory models

Tracking: JSB-65
https://linear.app/joelsb/issue/JSB-65/pi-observational-memory-baseline-strong-models-for-one-week-compare

## Intent

Run observational memory with each Pi session's main model for roughly one week, then compare cheaper, reliable models against that baseline before choosing a separate memory-worker model.
Joel approved recording this task, not changing models, running paid replays, or scheduling automatic work.

## Current baseline

- Installed globally on Mac and `ssh-joel` from Joel's fork.
- Initial installed revision: `a94a98df103b6d8d297b5676152678fc56b76e25`.
- No explicit memory-worker model or fallback configured at installation.
- Workers inherit each session's active model. Global default checked during setup: `openai-codex/gpt-6.1-sol`.
- Baseline is not necessarily one model: record actual model/provider used by each selected session.
- Extension registration verified on both machines. Actual observation, reflection, recall, and compaction quality still require evidence.

Fork:
https://github.com/joelsb/pi-observational-memory

## Outcome

Choose cheaper memory-worker model only if it preserves task-relevant meaning and source-backed recall with no material quality loss against strong-model baseline.
Exact wording need not match.

## Comparison

1. Keep current configuration for approximately seven days of normal use. Confirm workers actually produce observations and reflections before treating elapsed time as baseline evidence.
2. Select representative sessions with decisions, constraints, rejected approaches, corrections, and compaction. Keep transcripts local and record actual models, extension revision, configuration, and available usage metrics.
3. Establish expected facts from original transcripts, not only strong model's summaries. Include critical constraints, decisions, negations, and source references.
4. After approval for candidate providers and replay usage, compare cheaper candidates using identical source inputs, revision, settings, and evaluation criteria. Do not compare different weeks alone.
5. Check missing facts, invented facts, wrong or superseded constraints, lost rationale, recall accuracy, and continuity after compaction. Compare token usage, available cost or quota impact, and latency without inventing unavailable costs.
6. Present evidence and trade-offs to Joel. Switch only after approval. Retain current model if evidence does not support a cheaper choice.

## Proof

- Representative baseline sessions have real observations and reflections, not only registered commands.
- Same-input comparison records each candidate's omissions and errors against transcript-grounded expected facts.
- No lost critical constraints or invented decisions in selected cases.
- Recall and post-compaction continuation preserve evidence needed for next task step.
- Recommendation includes observed usage/cost information, latency, and quality limits.

## Boundaries

- No model switch, benchmark pipeline, automatic capture job, reminder, or paid replay created by this task.
- No upload of secrets, client-identifying content, or personal data to unapproved providers. Anonymize sensitive material before any external replay.
- Stronger fallback handles operational failures, not silently poor memory quality.
- One week is approximate collection window, not automatic switch date.
- Actual cheaper candidates and acceptable noncritical quality trade-offs remain undecided.
