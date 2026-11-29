---
"marco-runtime": patch
---

`createAgent` accepts a public, typed `hooks?: Hooks` option (`onRunStart`, `beforeModelCall`, `beforeToolCall`, `afterToolResult`, `onRunEnd`) and passes it to MarcoAgent. A `beforeModelCall` hook runs after MarcoAgent's own compaction, so it sees the compacted history the model will receive; `turnContext` is appended after it at the provider. Re-exports the `Hooks` type. Consumers no longer need to reach into the engine's private `options.hooks`.
