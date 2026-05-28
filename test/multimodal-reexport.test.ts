// Verifies marco-runtime's public surface re-exports the multimodal
// types/helpers that consumers (service/) need so they don't have to
// reach into marco-agent or marco-harness directly. Also smoke-tests
// that a content-part prompt is accepted end-to-end by an agent built
// via createAgent's underlying provider chain.

import { describe, it, expect } from "vitest";
import * as runtime from "../src/index.js";
import type {
  ChunkEvent,
  Message,
  ModelConfig,
  ModelProvider,
  StreamOptions,
  ToolSpec,
} from "marco-harness";
import { MarcoAgent } from "marco-agent";

describe("marco-runtime public surface — multimodal types", () => {
  it("re-exports the multimodal type names from marco-agent", () => {
    // Compile-time check: pull each re-exported type and helper in.
    // If any are missing the file won't typecheck.
    const _agentPrompt: runtime.AgentPrompt = "hello";
    const _imagePart: runtime.UserMessageContentPart = {
      type: "image",
      source: { kind: "url", url: "https://x.test/y.png" },
    };
    const _docPart: runtime.UserMessageContentPart = {
      type: "document",
      source: { kind: "base64", mediaType: "application/pdf", data: "AA" },
    };
    // Use the values so eslint and tsc-noUnusedLocals don't complain.
    expect(_agentPrompt).toBe("hello");
    expect(_imagePart.type).toBe("image");
    expect(_docPart.type).toBe("document");
  });

  it("re-exports normalizePrompt as a callable helper", () => {
    expect(typeof runtime.normalizePrompt).toBe("function");
    const out = runtime.normalizePrompt([
      { type: "text", text: "what's this" },
      { type: "image", source: { kind: "url", url: "https://x/y.png" } },
    ]);
    expect(out.text).toBe("what's this\n[Image]");
    expect(out.content).toHaveLength(2);
  });
});

describe("marco-runtime multimodal pipeline — content parts reach the provider", () => {
  it("forwards UserMessageContentPart[] through MarcoAgent.stream() onto UserMessage.content", async () => {
    // Spin up a capturing provider — same harness/agent stack createAgent
    // sets up internally, just without the sandbox/skill machinery
    // (those don't influence prompt threading).
    let captured: Message[] | null = null;
    const provider: ModelProvider = {
      async *stream(
        messages: Message[],
        _tools: ToolSpec[],
        _config: ModelConfig,
        _opts?: StreamOptions
      ): AsyncIterable<ChunkEvent> {
        captured = messages;
        yield { type: "text_delta", text: "ok" };
        yield {
          type: "message_end",
          message: {
            role: "assistant",
            text: "ok",
            toolCalls: [],
            stopReason: "end_turn",
            usage: { inputTokens: 0, outputTokens: 0 },
          },
        };
      },
    };
    const agent = new MarcoAgent({ provider, tools: [] });

    const parts: runtime.UserMessageContentPart[] = [
      { type: "text", text: "describe" },
      { type: "image", source: { kind: "url", url: "https://x.test/i.png" } },
    ];
    // Drain the stream to completion.
    for await (const _ of agent.stream(parts)) { /* swallow */ }

    expect(captured).not.toBeNull();
    const user = captured!.find((m) => m.role === "user");
    expect(user?.role).toBe("user");
    if (user?.role === "user") {
      expect(user.content).toEqual(parts);
      // Fallback text mirrors normalizePrompt
      expect(user.text).toBe("describe\n[Image]");
    }
  });
});
