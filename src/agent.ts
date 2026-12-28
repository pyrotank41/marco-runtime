// createAgent — the central factory. Builds a fully-configured MarcoAgent
// for a given (agent definition, runtime context) pair, ready to run a turn.
//
// Lifecycle of one call:
//   1. Caller invokes createAgent(...) with an AgentDefinition + RuntimeContext
//      + the adapters (sandbox provider, model provider).
//   2. We materialize the sandbox (eagerly — it's the source of truth for
//      workspace files, so we need it before reading any documents).
//   3. We seed the workspace volume on first boot (idempotent via sentinel).
//   4. We load workspace context documents (CLAUDE.md/AGENTS.md, MEMORY.md,
//      skill names) from the sandbox volume.
//   5. We assemble the system prompt (runtime + domain + workspace layers).
//   6. We build the tool surface: workspace + skills + sandbox + extras
//      (typically MCP), filtered by AgentDefinition.toolFilter if present.
//   7. We hand a configured MarcoAgent back. The caller can ask() or stream()
//      and gets back token / tool-call / done events.
//
// We deliberately do NOT own conversation persistence here — that's the
// caller's job, since persistence shape varies (streaming SSE, saved on
// disconnect, ephemeral one-shot, etc.). createAgent returns the agent +
// the assembled context, and the caller wires whatever loop they need.

import {
  MarcoAgent,
  type ModelProvider,
  type Tool,
  type MarcoAgentOptions,
  type PricingFunction,
  type Hooks,
  type Message,
} from "marco-agent";
import type {
  AgentDefinition,
  RuntimeContext,
  Sandbox,
  AgentImage,
  AgentWorkspace,
  SandboxHandle,
  SearchProvider,
} from "./types.js";
import {
  loadWorkspaceInstructions,
  loadMemoryIndex,
  listSkillNames,
  loadAgentInstructions,
  loadAgentMemoryIndex,
} from "./workspace/documents.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { createWorkspaceTools } from "./tools/workspace.js";
import { createSkillTools } from "./tools/skills.js";
import { createSandboxTools } from "./tools/sandbox.js";
import { createSearchTools } from "./tools/search.js";
import { createTaskTool, listSubagents } from "./tools/task.js";
import { seedWorkspaceIfNeeded } from "./workspace/seed.js";
import { hydrateMarcoDir } from "./workspace/marco.js";
import { withTurnContext } from "./turn-context.js";

export type CreateAgentOptions = {
  /** Agent definition the consumer registered. */
  agent: AgentDefinition;
  /** Per-call runtime context — who, where, which conversation. */
  context: RuntimeContext;

  /** How sandboxes are provisioned. The sandbox volume is the source of
   *  truth for workspace files. The full intersection of the three role
   *  interfaces is required: Sandbox (lifecycle), AgentImage (/.marco/ +
   *  /.secrets/ hydration), and AgentWorkspace (/workspace/ CRUD + exec).
   *  The Fly impl satisfies all three. */
  sandbox: Sandbox & AgentImage & AgentWorkspace;
  /**
   * Optional. Web search provider. When present, the agent gets
   * `web_search` and `fetch_url` tools. When absent (default), the
   * search tools are not in the catalog at all.
   */
  search?: SearchProvider;
  /** The LLM provider. Caller picks Anthropic / OpenAI-compat / etc. */
  modelProvider: ModelProvider;
  /** Model name passed to the provider. */
  model: string;
  /** Optional max tokens override. */
  maxTokens?: number;
  /**
   * Hard stop on model calls in one run, forwarded to MarcoAgent. The engine
   * defaults to 25 when omitted, and stops there without a `budget_exceeded`
   * event. To let `agent.budget.maxModelCallsPerTurn` decide instead, pass at
   * least that number plus 2: the budget trips on the call after its limit and
   * is acted on before the one after that.
   */
  maxIterations?: number;
  /**
   * Hook called when a subagent finishes running, before its result
   * returns to the parent. Lets the consumer persist the subagent's
   * transcript as its own conversation row (with parent_conversation_id
   * pointing at the parent's id), expose it in dashboards, etc.
   * Best-effort; failures are logged and swallowed.
   */
  onSubagentRun?: (info: { name: string; result: { text: string; messages: unknown[]; usage: unknown } }) => Promise<void> | void;
  /**
   * Hook fired before and after each tool handler runs. Lets streaming
   * consumers (e.g. SSE turn routes) emit tool args + results live, since
   * marco-agent's StreamEvent only carries id+name. Best-effort; failures
   * are swallowed so a buggy listener can't break the agent loop.
   */
  onToolCall?: (info: ToolCallInfo) => void;
  /**
   * External AbortSignal for cancelling the run. When fired, the
   * in-flight model call is cancelled mid-stream, in-flight workspace +
   * MCP tool calls are aborted, and the run unwinds with partial state.
   * Threaded through to the underlying MarcoAgent + the Fly sandbox
   * provider's HTTP calls.
   *
   * For an ergonomic alternative, the returned `agent` instance also
   * exposes `agent.abort(reason?)` which uses an internal controller
   * mirrored from this signal.
   */
  stopSignal?: AbortSignal;
  /**
   * Per-model pricing function for usage → costUsd. When omitted, the
   * underlying MarcoAgent falls back to `defaultAnthropicPricing` which
   * only knows current Anthropic rates and returns 0 for everything
   * else. Pass a custom function to extend coverage to OpenRouter
   * models, negotiated rates, etc.
   */
  pricing?: PricingFunction;
  /**
   * Opt-in context compaction. Forwarded to MarcoAgent with the turn's own
   * `model` as the summary model. The context is checked before every model
   * call, so a long tool-heavy turn is compacted mid-turn. The compacted
   * history is `result.messages`; every message appended this turn is
   * `result.turnMessages`; `result.compactions` describes each compaction.
   * Omit to disable compaction.
   */
  compaction?: CompactionOptions;
  /**
   * Engine hooks (`onRunStart`, `beforeModelCall`, `beforeToolCall`,
   * `afterToolResult`, `onRunEnd`), passed straight through to MarcoAgent.
   * Runtime installs no hooks of its own (turn context is a provider wrapper,
   * not a hook), so yours are the only ones. MarcoAgent runs its own
   * compaction first inside `beforeModelCall`, then calls yours with the
   * compacted messages, so a `beforeModelCall` here sees (and may rewrite) the
   * list the model will actually receive; a `turnContext` note is appended
   * after your hook, at the provider. Omit for none.
   */
  hooks?: Hooks;
};

/** Runtime-level compaction settings (the summary model is always the turn model). */
export type CompactionOptions = {
  /** The model's context window in tokens. Trigger = min(200_000, triggerFraction * window). */
  contextWindow?: number;
  /** Explicit trigger in input tokens; overrides the window-derived trigger. */
  triggerAtInputTokens?: number;
  /** Fraction of `contextWindow` that triggers compaction. Default 0.8. */
  triggerFraction?: number;
  /** Override the default (generic) summary prompt. */
  summaryPrompt?: string;
  /**
   * Async hook run once per compaction on the kept messages (hoisted user message plus the
   * verbatim tail), after the summary is written. Return a replacement list, e.g. the same tool
   * results condensed. Same length, same role per index and the same `toolCallId`s, or the
   * original messages are kept; a throw also keeps them. Forwarded to marco-agent.
   */
  transformKept?: (kept: Message[], context: { signal?: AbortSignal }) => Promise<Message[]>;
};

export type ToolCallInfo =
  | { phase: "start"; name: string; input: unknown }
  | { phase: "end"; name: string; result: string };

export type CreatedAgent = {
  /** Configured MarcoAgent ready to ask() or stream(). */
  agent: MarcoAgent;
  /** The assembled system prompt (consumer can log it for debugging). */
  systemPrompt: string;
  /** Tool surface that ended up wired in (post-filter). */
  tools: Tool[];
  /** The sandbox handle resolved at createAgent time. */
  sandboxHandle: SandboxHandle;
};

export async function createAgent(opts: CreateAgentOptions): Promise<CreatedAgent> {
  const { agent: def, context, sandbox, modelProvider, model, maxTokens } = opts;

  // The sandbox is the source of truth for workspace files (instructions,
  // memory, skills, subagents). We must materialize it before loading any
  // documents — eager is the right policy.
  const handle = await sandbox.ensure({
    workspaceId: context.workspaceId,
    agentId: context.agentId,
  });
  const ensureSandbox = async (): Promise<SandboxHandle> => handle;

  // Layer 2 hydration — overwrites /.marco/ from the agent definition
  // every conversation start. /workspace/ is untouched (that's user data).
  await hydrateMarcoDir({ provider: sandbox, handle, agent: def });

  // First-boot seed (idempotent via .marco-seeded sentinel at mount root).
  await seedWorkspaceIfNeeded({
    provider: sandbox,
    handle,
    instructionsFilename: def.workspaceInstructionsFilename,
    instructionsSeed: def.workspaceInstructionsSeed,
    starterFiles: def.workspaceStarterFiles ?? [],
  });

  // Context documents from both layers — agent identity in /.marco/
  // (read-only, versioned with the agent) and workspace state in
  // /workspace/ (mutable, per-conversation). Fail soft, missing is fine.
  const [
    workspaceInstructions,
    memoryIndex,
    skillNames,
    agentInstructions,
    agentMemoryIndex,
  ] = await Promise.all([
    loadWorkspaceInstructions(sandbox, handle, def.workspaceInstructionsFilename),
    loadMemoryIndex(sandbox, handle),
    listSkillNames(sandbox, handle),
    loadAgentInstructions(sandbox, handle),
    loadAgentMemoryIndex(sandbox, handle),
  ]);

  const systemPrompt = buildSystemPrompt({
    displayName: def.displayName,
    publishedSystemPromptFragment: def.publishedSystemPromptFragment,
    runtimePromptOverride: def.runtimePromptOverride ?? null,
    agentInstructions,
    agentMemoryIndex,
    workspaceInstructions,
    workspaceInstructionsFilename: def.workspaceInstructionsFilename,
    memoryIndex,
    skillNames,
    connectedMcpServers: def.connectedMcpServers,
  });

  // Tool assembly — runtime-provided + consumer extras. The Task tool
  // only appears when subagents are present in the workspace; otherwise
  // it'd be a dead button.
  const baseTools: Tool[] = [
    ...createWorkspaceTools({ provider: sandbox, ensure: ensureSandbox }),
    ...createSkillTools({ provider: sandbox, ensure: ensureSandbox }),
    ...createSandboxTools({ provider: sandbox, ensure: ensureSandbox }),
    ...(opts.search ? createSearchTools({ provider: opts.search }) : []),
    ...(def.extraTools ?? []),
  ];

  const subagents = await listSubagents(sandbox, handle);
  let allTools: Tool[];
  if (subagents.length > 0) {
    const taskTool = createTaskTool({
      provider: sandbox,
      ensure: ensureSandbox,
      inheritedTools: baseTools,
      modelProvider,
      defaultModelId: model,
      onSubagentRun: opts.onSubagentRun,
      stopSignal: opts.stopSignal,
    });
    allTools = [...baseTools, taskTool];
  } else {
    allTools = baseTools;
  }

  // Apply tool filter if present. Single-purpose agents (one-shot capture,
  // single-tool research) use this to restrict the surface.
  const filtered = def.toolFilter
    ? allTools.filter((t) => def.toolFilter!.includes(t.name))
    : allTools;

  // Wrap tools to fire the onToolCall hook. marco-agent's StreamEvent
  // doesn't include input/result, so without this wrapper the consumer
  // has no way to surface them until the turn finishes.
  const tools: Tool[] = opts.onToolCall
    ? filtered.map((t) => wrapToolForHook(t, opts.onToolCall!))
    : filtered;

  const agentOptions: MarcoAgentOptions = {
    provider: context.turnContext ? withTurnContext(modelProvider, context.turnContext) : modelProvider,
    model,
    maxTokens: maxTokens ?? 4096,
    ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
    systemPrompt,
    tools,
    budget: {
      maxModelCallsPerTurn: def.budget.maxModelCallsPerTurn,
      maxCostUsdPerTurn: def.budget.maxCostUsdPerTurn,
      maxInputTokensPerTurn: def.budget.maxInputTokensPerTurn,
      onExceeded: "abort",
    },
    signal: opts.stopSignal,
    pricing: opts.pricing,
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    ...(opts.compaction ? { compaction: { ...opts.compaction, summaryModel: model } } : {}),
  };

  return {
    agent: new MarcoAgent(agentOptions),
    systemPrompt,
    tools,
    sandboxHandle: handle,
  };
}

function wrapToolForHook(tool: Tool, hook: (info: ToolCallInfo) => void): Tool {
  const original = tool.handler.bind(tool);
  return {
    ...tool,
    handler: (async (input: unknown, ctx: unknown) => {
      try {
        hook({ phase: "start", name: tool.name, input });
      } catch {
        // swallow listener failures
      }
      const result = await (original as (i: unknown, c: unknown) => Promise<string>)(input, ctx);
      try {
        hook({ phase: "end", name: tool.name, result });
      } catch {
        // swallow listener failures
      }
      return result;
    }) as Tool["handler"],
  };
}
