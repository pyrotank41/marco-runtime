# marco-runtime

## 0.3.0

### Minor Changes

- 00bad38: Add opt-in context compaction. `createAgent` accepts `compaction?: { contextWindow?, triggerAtInputTokens?, triggerFraction?, summaryPrompt? }` and forwards it to MarcoAgent with the turn model as the summary model. The context is checked before every model call (mid-turn), `result.messages` is the compacted live history, `result.turnMessages` holds every message appended during the turn, and `result.compactions` describes each compaction. Re-exports the compaction types, `DEFAULT_SUMMARY_PROMPT` and `isCompactionSummary`. Requires marco-agent ^0.4.0.

## 0.2.0

### Minor Changes

- 66615c9: Add `RuntimeContext.turnContext`: an optional, non-persisted per-turn string appended as a trailing `<turn-context>` user message on every model call of the turn, so volatile data like the current time no longer has to live in the cacheable system prompt.
