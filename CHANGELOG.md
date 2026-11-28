# marco-runtime

## 0.2.0

### Minor Changes

- 66615c9: Add `RuntimeContext.turnContext`: an optional, non-persisted per-turn string appended as a trailing `<turn-context>` user message on every model call of the turn, so volatile data like the current time no longer has to live in the cacheable system prompt.
