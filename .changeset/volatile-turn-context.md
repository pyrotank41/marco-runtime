---
"marco-runtime": patch
---

Flag the trailing `<turn-context>` message as `volatile: true` so marco-harness providers that place prompt-cache breakpoints keep them on the last stable message instead of the per-turn note.
