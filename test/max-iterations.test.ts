import { describe, expect, it } from "vitest";
import type { ModelProvider } from "marco-agent";
import { createAgent } from "../src/agent";
import { InMemoryAgentImage, InMemoryWorkspace, STUB_HANDLE } from "./helpers/in-memory-workspace";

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

/** Runs `toolRounds` list_dir rounds, then an answer, and reports how the run ended. */
async function run(opts: { toolRounds: number; budgetCalls: number; maxIterations?: number }) {
  let calls = 0;
  const modelProvider: ModelProvider = {
    async *stream() {
      calls += 1;
      const usage = { inputTokens: 1, outputTokens: 1 };
      if (calls <= opts.toolRounds) {
        yield { type: "message_end", message: { role: "assistant", toolCalls: [{ id: `c${calls}`, name: "list_dir", input: { path: "" } }], stopReason: "tool_use", usage } };
      } else {
        yield { type: "message_end", message: { role: "assistant", text: "done", toolCalls: [], stopReason: "end_turn", usage } };
      }
    },
  };
  const { agent } = await createAgent({
    agent: {
      id: "t", displayName: "T", workspaceInstructionsFilename: "CLAUDE.md", workspaceInstructionsSeed: "",
      workspaceStarterFiles: [], defaultModelId: "m", publishedSystemPromptFragment: "x",
      budget: { maxModelCallsPerTurn: opts.budgetCalls, maxCostUsdPerTurn: 100 },
    },
    context: { agentId: "t", userId: "u", workspaceId: "w", conversationId: null, modelId: "m", source: "test" },
    sandbox: sandbox() as never,
    modelProvider,
    model: "m",
    ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
  });
  const types: string[] = [];
  for await (const event of agent.stream("hi")) types.push(event.type);
  return { calls, end: types.at(-1), overBudget: types.includes("budget_exceeded") };
}

describe("createAgent maxIterations", () => {
  it("keeps the engine's 25-call stop when omitted", async () => {
    expect(await run({ toolRounds: 30, budgetCalls: 100 })).toEqual({ calls: 25, end: "aborted", overBudget: false });
  });

  it("lets a run go past 25 calls and finish", async () => {
    expect(await run({ toolRounds: 30, budgetCalls: 100, maxIterations: 102 })).toEqual({ calls: 31, end: "done", overBudget: false });
  });

  it("lets the call budget stop the run, and say so", async () => {
    expect(await run({ toolRounds: 200, budgetCalls: 40, maxIterations: 42 })).toEqual({ calls: 41, end: "aborted", overBudget: true });
  });
});
