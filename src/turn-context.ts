// Per-turn volatile context — a string the host wants the model to see on
// every model call of ONE turn (e.g. the current time) without it ever
// becoming part of the cacheable prefix or the conversation history.
//
// Why a provider wrapper: marco-harness providers hoist every
// `role: "system"` message into the single system prompt at the front of the
// request, so a trailing system message would land at the START of the
// prompt and defeat prefix caching. Harness hooks (beforeModelCall) can
// rewrite messages, but their output replaces the run's message list and
// would leak into the persisted transcript. A ModelProvider wrapper sees the
// final message list immediately before each send and cannot mutate it, so
// the note is send-time only by construction.
//
// Placement: one extra `user` message appended after the last message
// (history, the current prompt, and any tool results of this turn).
//   - Anthropic: consecutive user turns are merged by the API; the
//     tool_result blocks stay first, the note follows as a text block.
//   - OpenAI-compatible (OpenAI, OpenRouter, DeepSeek, ...): a trailing
//     `user` message after a `tool` message is valid.
// The message is flagged `volatile: true` (marco-harness >= the prompt-caching
// release). Providers that place prompt-cache breakpoints put them on the last
// NON-volatile message, so the cached prefix ends right before this note and a
// note that changes every minute can never invalidate it. Older harness
// versions ignore the unknown field.
// The text is wrapped in <turn-context> tags so the model can tell it is
// host-supplied metadata rather than something the user typed.

import type { ModelProvider } from "marco-agent";

type Messages = Parameters<ModelProvider["stream"]>[0];

export const TURN_CONTEXT_OPEN = "<turn-context>";
export const TURN_CONTEXT_CLOSE = "</turn-context>";

export function formatTurnContext(turnContext: string): string {
  return `${TURN_CONTEXT_OPEN}\n${turnContext}\n${TURN_CONTEXT_CLOSE}`;
}

/**
 * Wrap a provider so every `stream()` call gets the turn context appended as
 * a final user message. The input message array is never mutated, so the
 * harness's own message list (and anything persisted from it) is unchanged.
 */
export function withTurnContext(provider: ModelProvider, turnContext: string): ModelProvider {
  // Computed once so the bytes are identical for every call in the turn.
  const note = formatTurnContext(turnContext);
  return {
    stream(messages: Messages, tools, config, options) {
      return provider.stream(
        // `volatile` is typed only in newer marco-harness releases; the cast keeps
        // this compiling against the older one this package may still resolve.
        [...messages, { role: "user", text: note, volatile: true } as Messages[number]],
        tools,
        config,
        options,
      );
    },
  };
}
