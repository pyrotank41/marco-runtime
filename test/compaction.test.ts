import { describe, it, expect } from "vitest";
import type { ModelProvider, Message } from "marco-agent";
import { isCompactionSummary, DEFAULT_SUMMARY_PROMPT } from "../src/index";
import { createAgent } from "../src/agent";
import type { AgentDefinition, RuntimeContext } from "../src/types";
import { InMemoryAgentImage, InMemoryWorkspace, STUB_HANDLE } from "./helpers/in-memory-workspace";

const def: AgentDefinition = {
  id: "t",
  displayName: "T",
  workspaceInstructionsFilename: "CLAUDE.md",
  workspaceInstructionsSeed: "",
  workspaceStarterFiles: [],
  defaultModelId: "m",
  budget: { maxModelCallsPerTurn: 50, maxCostUsdPerTurn: 10 },
  publishedSystemPromptFragment: "stable fragment",
};

const context: RuntimeContext = {
  agentId: "t",
  userId: "u",
  workspaceId: "w",
  conversationId: null,
  modelId: "turn-model",
  source: "test",
};

function sandbox() {
  const parts: object[] = [new InMemoryWorkspace(), new InMemoryAgentImage()];
  const own = { ensure: async () => STUB_HANDLE, stop: async () => {} } as Record<string, unknown>;
  return new Proxy(own, {
    get(target, prop) {
      if (prop in target) return target[prop as string];
      for (const p of parts) {
        const v = (p as Record<string | symbol, unknown>)[prop];
        if (typeof v === "function") return v.bind(p);
      }
      return undefined;
    },
  });
}

type Seen = { model: string; tools: number; messages: Message[] };

// Main calls: `toolCalls` list_dir calls then a final answer. Calls with no
// tools are summary requests and return a fixed summary.
function provider(seen: Seen[], toolCalls: number, inputTokens: (n: number) => number): ModelProvider {
  let n = 0;
  return {
    async *stream(messages, tools, config) {
      seen.push({ model: config.model, tools: tools.length, messages: structuredClone(messages) });
      if (tools.length === 0) {
        yield { type: "message_end", message: { role: "assistant", text: "THE SUMMARY", toolCalls: [], stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 40 } } };
        return;
      }
      n += 1;
      const usage = { inputTokens: inputTokens(n), outputTokens: 5 };
      if (n <= toolCalls) {
        yield { type: "message_end", message: { role: "assistant", toolCalls: [{ id: `c${n}`, name: "list_dir", input: { path: "" } }], stopReason: "tool_use", usage } };
      } else {
        yield { type: "message_end", message: { role: "assistant", text: "done", toolCalls: [], stopReason: "end_turn", usage } };
      }
    },
  };
}

function bigHistory(): Message[] {
  const h: Message[] = [];
  for (let i = 0; i < 8; i++) {
    h.push({ role: "user", text: `question ${i} ` + "x".repeat(20_000) });
    h.push({ role: "assistant", text: `answer ${i}`, toolCalls: [], stopReason: "end_turn", usage: { inputTokens: i === 7 ? 90_000 : 10, outputTokens: 5 } });
  }
  return h;
}

async function make(seen: Seen[], opts: Parameters<typeof createAgent>[0]["compaction"], toolCalls: number, input: (n: number) => number) {
  return createAgent({
    agent: def,
    context,
    sandbox: sandbox() as never,
    modelProvider: provider(seen, toolCalls, input),
    model: "turn-model",
    compaction: opts,
  });
}

describe("createAgent compaction", () => {
  it("does nothing without a compaction option", async () => {
    const seen: Seen[] = [];
    const { agent } = await make(seen, undefined, 0, () => 10);
    const r = await agent.ask("hi", bigHistory());
    expect(r.compactions).toBeUndefined();
    expect(seen).toHaveLength(1);
  });

  it("compacts with the turn model as summary model and forwards the options", async () => {
    const seen: Seen[] = [];
    const { agent } = await make(seen, { triggerAtInputTokens: 50_000, summaryPrompt: "CUSTOM PROMPT" }, 0, () => 1_000);
    const r = await agent.ask("hi", bigHistory());

    expect(r.compactions).toHaveLength(1);
    expect(r.compactions![0].beforeTurnMessageIndex).toBe(0);
    expect(r.compactions![0].summaryText).toBe("THE SUMMARY");
    const summaryCall = seen.find((s) => s.tools === 0)!;
    expect(summaryCall.model).toBe("turn-model");
    expect((summaryCall.messages[0] as { text: string }).text.startsWith("CUSTOM PROMPT")).toBe(true);
    expect(r.messages.some(isCompactionSummary)).toBe(true);
    expect(r.turnMessages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(r.usage.compactionInputTokens).toBe(900);
    expect(r.usage.modelCalls).toBe(2);
  });

  it("derives the trigger from contextWindow and compacts mid-turn", async () => {
    // window 100k -> trigger 80k; the 3rd call reports 85k input
    const seen: Seen[] = [];
    const { agent } = await make(seen, { contextWindow: 100_000 }, 5, (n) => (n === 3 ? 85_000 : 1_000));
    const r2 = await agent.ask("start the long task", bigHistory().slice(0, 14));
    expect(r2.text).toBe("done");
    expect(r2.compactions!.length).toBeGreaterThanOrEqual(1);
    expect(r2.compactions![0].beforeTurnMessageIndex).toBeGreaterThan(0);
    expect(r2.turnMessages.some(isCompactionSummary)).toBe(false);
    expect(r2.turnMessages.length).toBe(1 + 5 * 2 + 1);
  });

  it("forwards transformKept: the live history holds the condensed kept messages, turnMessages the originals", async () => {
    const seen: Seen[] = [];
    const calls: number[] = [];
    const { agent } = await make(
      seen,
      {
        triggerAtInputTokens: 50_000,
        transformKept: async (kept) => {
          calls.push(kept.length);
          return kept.map((m) => (m.role === "user" ? { ...m, text: "CONDENSED" } : m));
        },
      },
      0,
      () => 1_000,
    );
    const r = await agent.ask("hi", bigHistory());
    expect(calls).toHaveLength(1);
    expect(r.messages.some((m) => m.role === "user" && (m as { text: string }).text === "CONDENSED")).toBe(true);
    expect(r.turnMessages.some((m) => m.role === "user" && (m as { text: string }).text === "CONDENSED")).toBe(false);
  });

  it("exports the default summary prompt", () => {
    expect(DEFAULT_SUMMARY_PROMPT).toContain("Decisions");
  });
});
