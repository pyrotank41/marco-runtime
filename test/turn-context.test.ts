import { describe, it, expect } from "vitest";
import type { ModelProvider, Message } from "marco-agent";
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
  budget: { maxModelCallsPerTurn: 10, maxCostUsdPerTurn: 10 },
  publishedSystemPromptFragment: "stable fragment",
};

const baseContext: RuntimeContext = {
  agentId: "t",
  userId: "u",
  workspaceId: "w",
  conversationId: null,
  modelId: "m",
  source: "test",
};

const NOTE = "Current time: Friday, 2026-11-27 09:00 UTC.";

type Call = { messages: Message[]; systemPrompt?: string };

/** Scripted provider: step 1 calls list_dir, step 2 answers. Records each request. */
function scriptedProvider(calls: Call[]): ModelProvider {
  return {
    async *stream(messages, _tools, config) {
      calls.push({ messages: structuredClone(messages), systemPrompt: config.systemPrompt });
      const step = calls.length;
      const usage = { inputTokens: 1, outputTokens: 1 };
      if (step === 1) {
        yield {
          type: "message_end",
          message: {
            role: "assistant",
            toolCalls: [{ id: "c1", name: "list_dir", input: { path: "" } }],
            stopReason: "tool_use",
            usage,
          },
        };
      } else {
        yield {
          type: "message_end",
          message: { role: "assistant", text: "done", toolCalls: [], stopReason: "end_turn", usage },
        };
      }
    },
  };
}

function sandbox() {
  const parts: object[] = [new InMemoryWorkspace(), new InMemoryAgentImage()];
  const own = { ensure: async () => STUB_HANDLE, stop: async () => {} } as Record<string, unknown>;
  // Compose the three sandbox roles into one object, binding methods.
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

async function runTurn(context: RuntimeContext, history: Message[] = []) {
  const calls: Call[] = [];
  const { agent } = await createAgent({
    agent: def,
    context,
    sandbox: sandbox() as never,
    modelProvider: scriptedProvider(calls),
    model: "m",
  });
  const result = await agent.ask("hello", history);
  return { calls, result };
}

describe("RuntimeContext.turnContext", () => {
  it("is appended as the final message of every model call, tool-loop steps included", async () => {
    const { calls } = await runTurn({ ...baseContext, turnContext: NOTE });
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      const last = c.messages[c.messages.length - 1];
      // flagged volatile so provider cache breakpoints stay on the last stable message
      expect(last).toEqual({ role: "user", text: `<turn-context>\n${NOTE}\n</turn-context>`, volatile: true });
      // exactly one copy, never in the system prompt
      expect(c.messages.filter((m) => m.role === "user" && m.text.includes(NOTE))).toHaveLength(1);
      expect(c.systemPrompt).not.toContain(NOTE);
    }
    // step 2 sees the tool result before the trailing note
    expect(calls[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    // byte-identical across steps
    expect(calls[0].messages.at(-1)).toEqual(calls[1].messages.at(-1));
  });

  it("is placed after prior history", async () => {
    const history: Message[] = [
      { role: "user", text: "earlier" },
      { role: "assistant", text: "earlier reply", toolCalls: [], stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
    ];
    const { calls } = await runTurn({ ...baseContext, turnContext: NOTE }, history);
    expect(calls[0].messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
    expect(calls[0].messages[2]).toMatchObject({ text: "hello" });
  });

  it("is never persisted into the returned messages", async () => {
    const { result } = await runTurn({ ...baseContext, turnContext: NOTE });
    expect(JSON.stringify(result.messages)).not.toContain(NOTE);
    expect(JSON.stringify(result.messages)).not.toContain("turn-context");
  });

  it("leaves requests byte-identical when unset or empty", async () => {
    const unset = await runTurn(baseContext);
    const empty = await runTurn({ ...baseContext, turnContext: "" });
    expect(JSON.stringify(unset.calls)).toBe(JSON.stringify(empty.calls));
    expect(unset.calls[0].messages.map((m) => m.role)).toEqual(["user"]);
    expect(JSON.stringify(unset.calls)).not.toContain("turn-context");
    expect(unset.calls[1].messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });
});
