import { describe, it, expect } from "vitest";
import type { ModelProvider, Message, Hooks } from "marco-agent";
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
  modelId: "m",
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

type Call = { tools: number; messages: Message[] };

/** `toolCalls` list_dir rounds then an answer. Calls with no tools are compaction summaries. */
function provider(calls: Call[], toolCalls: number, inputTokens: (n: number) => number = () => 1): ModelProvider {
  let n = 0;
  return {
    async *stream(messages, tools) {
      calls.push({ tools: tools.length, messages: structuredClone(messages) });
      if (tools.length === 0) {
        yield { type: "message_end", message: { role: "assistant", text: "THE SUMMARY", toolCalls: [], stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 40 } } };
        return;
      }
      n += 1;
      const usage = { inputTokens: inputTokens(n), outputTokens: 1 };
      if (n <= toolCalls) {
        yield { type: "message_end", message: { role: "assistant", toolCalls: [{ id: `c${n}`, name: "list_dir", input: { path: "" } }], stopReason: "tool_use", usage } };
      } else {
        yield { type: "message_end", message: { role: "assistant", text: "done", toolCalls: [], stopReason: "end_turn", usage } };
      }
    },
  };
}

function make(opts: { calls: Call[]; toolCalls?: number; hooks?: Hooks; extra?: Partial<Parameters<typeof createAgent>[0]>; inputTokens?: (n: number) => number; ctx?: Partial<RuntimeContext> }) {
  return createAgent({
    agent: def,
    context: { ...context, ...opts.ctx },
    sandbox: sandbox() as never,
    modelProvider: provider(opts.calls, opts.toolCalls ?? 0, opts.inputTokens),
    model: "m",
    hooks: opts.hooks,
    ...opts.extra,
  });
}

describe("createAgent hooks", () => {
  it("passes engine hooks through (beforeModelCall can rewrite what the model sees)", async () => {
    const calls: Call[] = [];
    const seenIterations: number[] = [];
    const { agent } = await make({
      calls,
      toolCalls: 1,
      hooks: {
        beforeModelCall: async (input) => {
          seenIterations.push(input.iteration);
          if (input.iteration !== 0) return { messages: input.messages };
          return { messages: input.messages.slice(0, -1) }; // drop the re-sent prompt
        },
      },
    });
    const history: Message[] = [{ role: "user", text: "the prompt" }];
    const r = await agent.ask("the prompt", history);
    expect(seenIterations).toEqual([0, 1]);
    expect(calls[0].messages.map((m) => m.role)).toEqual(["user"]); // history's prompt only; the re-sent copy is gone
    expect(r.text).toBe("done");
  });

  it("runs the other hooks too", async () => {
    const calls: Call[] = [];
    const events: string[] = [];
    const { agent } = await make({
      calls,
      toolCalls: 1,
      hooks: {
        onRunStart: async (i) => {
          events.push("start");
          return { allowed: true, messages: i.messages };
        },
        beforeToolCall: async (i) => {
          events.push(`before:${i.toolCall.name}`);
          return { decision: "execute" };
        },
        onRunEnd: async () => {
          events.push("end");
        },
      },
    });
    await agent.ask("hi");
    expect(events).toEqual(["start", "before:list_dir", "end"]);
  });

  it("leaves behavior unchanged when omitted", async () => {
    const withHooks: Call[] = [];
    const without: Call[] = [];
    await (await make({ calls: without, toolCalls: 1 })).agent.ask("hi");
    await (await make({ calls: withHooks, toolCalls: 1, hooks: {} })).agent.ask("hi");
    expect(JSON.stringify(withHooks)).toBe(JSON.stringify(without));
  });

  it("composes with compaction: the hook sees the compacted history, compaction still reports", async () => {
    const calls: Call[] = [];
    const hookSaw: Message[][] = [];
    const big: Message[] = [];
    for (let i = 0; i < 8; i++) {
      big.push({ role: "user", text: `question ${i} ` + "x".repeat(20_000) });
      big.push({ role: "assistant", text: `answer ${i}`, toolCalls: [], stopReason: "end_turn", usage: { inputTokens: i === 7 ? 90_000 : 10, outputTokens: 5 } });
    }
    const { agent } = await make({
      calls,
      extra: { compaction: { triggerAtInputTokens: 50_000 } },
      hooks: {
        beforeModelCall: async (input) => {
          hookSaw.push(input.messages);
          return { messages: input.messages };
        },
      },
    });
    const r = await agent.ask("hi", big);
    expect(r.compactions).toHaveLength(1);
    expect(hookSaw).toHaveLength(1);
    expect(hookSaw[0].length).toBeLessThan(big.length); // post-compaction list, not the original
    expect(JSON.stringify(hookSaw[0])).toContain("THE SUMMARY");
  });

  it("composes with turnContext: the note lands after the hook's rewrite, never persisted", async () => {
    const calls: Call[] = [];
    const NOTE = "Current time: now.";
    const { agent } = await make({
      calls,
      ctx: { turnContext: NOTE },
      hooks: {
        beforeModelCall: async (input) => ({ messages: [...input.messages, { role: "user", text: "from hook" }] }),
      },
    });
    const r = await agent.ask("hi");
    expect(calls[0].messages.map((m) => (m as { text?: string }).text)).toEqual(["hi", "from hook", `<turn-context>\n${NOTE}\n</turn-context>`]);
    expect(JSON.stringify(r.messages)).not.toContain("turn-context");
  });

  it("a hook can abort the turn before the model is called", async () => {
    const calls: Call[] = [];
    const { agent } = await make({ calls, hooks: { beforeModelCall: async (input) => ({ messages: input.messages, abort: true }) } });
    await expect(agent.ask("hi")).rejects.toThrow(/aborted/);
    expect(calls).toHaveLength(0);
  });
});
