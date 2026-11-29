---
"marco-runtime": minor
---

Add opt-in context compaction. `createAgent` accepts `compaction?: { contextWindow?, triggerAtInputTokens?, triggerFraction?, summaryPrompt? }` and forwards it to MarcoAgent with the turn model as the summary model. The context is checked before every model call (mid-turn), `result.messages` is the compacted live history, `result.turnMessages` holds every message appended during the turn, and `result.compactions` describes each compaction. Re-exports the compaction types, `DEFAULT_SUMMARY_PROMPT` and `isCompactionSummary`. Requires marco-agent ^0.4.0.
