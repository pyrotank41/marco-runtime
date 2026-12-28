# marco-runtime

## 0.6.0

### Minor Changes

- `createAgent` accepts `maxIterations`, forwarded to MarcoAgent. Before this the engine's default of 25 model calls always applied, so a larger `budget.maxModelCallsPerTurn` was never reached and the run stopped without a `budget_exceeded` event. The default is unchanged.

## 0.5.1

### Patch Changes

- Bound memory for verbose Docker sandbox commands: keep the decoded prefix, drain the rest. Report a failed Docker spawn instead of crashing, and never signal the caller's process group when a wait was already cancelled. With Docker missing, `stop()` and `destroy()` now fail visibly. Requires marco-agent ^0.6.1, which stops model streams nobody is reading.

## 0.5.0

### Minor Changes

- a829188: `createAgent({ compaction: { transformKept } })`: an async hook run once per compaction on the kept messages, forwarded to marco-agent. Requires marco-agent ^0.6.0.

## 0.4.0

### Minor Changes

- efccc6c: `createAgent` accepts a public, typed `hooks?: Hooks` option (`onRunStart`, `beforeModelCall`, `beforeToolCall`, `afterToolResult`, `onRunEnd`) and passes it to MarcoAgent. A `beforeModelCall` hook runs after MarcoAgent's own compaction, so it sees the compacted history the model will receive; `turnContext` is appended after it at the provider. Re-exports the `Hooks` type. Consumers no longer need to reach into the engine's private `options.hooks`.

### Patch Changes

- 2710820: Flag the trailing `<turn-context>` message as `volatile: true` so marco-harness providers that place prompt-cache breakpoints keep them on the last stable message instead of the per-turn note.

  Requires marco-agent ^0.5.0 and marco-harness ^0.5.0 (prompt-cache breakpoints and cached-token usage); both ranges are bumped.

## 0.3.0

### Minor Changes

- 00bad38: Add opt-in context compaction. `createAgent` accepts `compaction?: { contextWindow?, triggerAtInputTokens?, triggerFraction?, summaryPrompt? }` and forwards it to MarcoAgent with the turn model as the summary model. The context is checked before every model call (mid-turn), `result.messages` is the compacted live history, `result.turnMessages` holds every message appended during the turn, and `result.compactions` describes each compaction. Re-exports the compaction types, `DEFAULT_SUMMARY_PROMPT` and `isCompactionSummary`. Requires marco-agent ^0.4.0.

## 0.2.0

### Minor Changes

- 66615c9: Add `RuntimeContext.turnContext`: an optional, non-persisted per-turn string appended as a trailing `<turn-context>` user message on every model call of the turn, so volatile data like the current time no longer has to live in the cacheable system prompt.
