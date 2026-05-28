// Task tool — spawn a subagent within the same workspace.
//
// Subagents are workspace files (Claude Code convention). Each lives at
// `agents/<name>/AGENT.md` (preferred — can ship supporting files) or
// `agents/<name>.md` (flat). The AGENT.md body IS the subagent's system
// prompt and replaces the parent's domain prompt for the subagent's run.
// Optional frontmatter declares description, default_model, tool_filter.
//
// The Task tool semantically delegates: parent agent reasons about which
// subagent matches the task description, then calls Task({agent_name,
// prompt}). Marco loads the subagent definition at spawn time, runs an
// isolated agent loop in the SAME workspace (shared filesystem, MCP,
// skills) but with a SEPARATE context window, then returns the
// subagent's final text as the tool result.
//
// What this file owns:
//   - Loading subagent definitions from workspace storage
//   - Parsing frontmatter
//   - The Task tool that invokes the subagent
//
// What this file does NOT own:
//   - Subagent persistence as a separate conversation row — that's
//     orchestrated by the consuming service. We pass the subagent's
//     return value back to the parent and let the service decide
//     whether to archive (currently: yes, with parent_conversation_id
//     pointing at the parent's id).

import { toolFromZod, z, MarcoAgent, type Tool, type ModelProvider } from "marco-agent";
import type { SandboxHandle, AgentWorkspace } from "../types.js";

export type SubagentDefinition = {
  /** Subagent name = directory or file basename (no extension). */
  name: string;
  /** Workspace-relative path where the AGENT.md or .md lives. */
  path: string;
  /** SKILL/AGENT-md style frontmatter parsed from the file. */
  frontmatter: SubagentFrontmatter;
  /** Body of the AGENT.md (with frontmatter stripped) — IS the system prompt. */
  systemPrompt: string;
};

export type SubagentFrontmatter = {
  description?: string;
  /** Override default model for this subagent. */
  model?: string;
  /** Allow-list of tool names. Null/missing = inherit parent's surface. */
  tools?: string[];
};

const AGENTS_DIR = "agents";

/**
 * List every subagent in the workspace. Used at turn start to advertise
 * available subagents in the parent's system prompt context (so the
 * parent can semantically pick one) AND to validate at spawn time.
 */
async function readUtf8(
  provider: AgentWorkspace,
  handle: SandboxHandle,
  path: string,
): Promise<string | null> {
  const bytes = await provider.readWorkspaceFile(handle, path);
  if (bytes === null) return null;
  return Buffer.from(bytes).toString("utf8");
}

export async function listSubagents(
  provider: AgentWorkspace,
  handle: SandboxHandle,
): Promise<SubagentDefinition[]> {
  const entries = await provider.listWorkspaceFiles(handle, {
    prefix: AGENTS_DIR,
    depth: "immediate",
  });
  const out: SubagentDefinition[] = [];
  for (const e of entries) {
    if (e.kind === "dir") {
      const name = e.path.split("/").pop()!;
      const path = `${AGENTS_DIR}/${name}/AGENT.md`;
      const body = await readUtf8(provider, handle, path);
      if (body !== null) out.push(parseSubagent(name, path, body));
    } else if (e.path.endsWith(".md") && !e.path.endsWith("/AGENT.md")) {
      const fname = e.path.split("/").pop()!.replace(/\.md$/, "");
      if (fname === "AGENT") continue;
      const path = `${AGENTS_DIR}/${fname}.md`;
      const body = await readUtf8(provider, handle, path);
      if (body !== null) out.push(parseSubagent(fname, path, body));
    }
  }
  return out;
}

/**
 * Load a single subagent by name. Same lookup strategy as load_skill —
 * directory form first, flat form fallback.
 */
export async function loadSubagent(
  provider: AgentWorkspace,
  handle: SandboxHandle,
  name: string,
): Promise<SubagentDefinition | null> {
  if (!/^[\w.-]+$/.test(name) || name.includes("..")) return null;

  const dirPath = `${AGENTS_DIR}/${name}/AGENT.md`;
  const dirBody = await readUtf8(provider, handle, dirPath);
  if (dirBody !== null) return parseSubagent(name, dirPath, dirBody);

  const flatPath = `${AGENTS_DIR}/${name}.md`;
  const flatBody = await readUtf8(provider, handle, flatPath);
  if (flatBody !== null) return parseSubagent(name, flatPath, flatBody);

  return null;
}

/**
 * Parse a subagent file. Frontmatter is YAML-ish: a `---` opening line,
 * key:value pairs, a `---` closing line. We use a tiny parser rather
 * than pulling in a YAML dep — the surface is small and well-defined.
 */
function parseSubagent(name: string, path: string, raw: string): SubagentDefinition {
  const lines = raw.split("\n");
  const fm: SubagentFrontmatter = {};
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "---") {
        bodyStart = i + 1;
        break;
      }
      const m = line.match(/^([a-zA-Z_]+):\s*(.+)$/);
      if (!m) continue;
      const [, key, valRaw] = m;
      const val = valRaw.trim();
      if (key === "description") fm.description = stripQuotes(val);
      else if (key === "model") fm.model = stripQuotes(val);
      else if (key === "tools") {
        // YAML-ish list: [a, b, c] or comma-separated bare.
        const inner = val.replace(/^\[|\]$/g, "").trim();
        fm.tools = inner.length === 0 ? [] : inner.split(",").map((s) => stripQuotes(s.trim())).filter(Boolean);
      }
    }
  }
  const systemPrompt = lines.slice(bodyStart).join("\n").trim();
  return { name, path, frontmatter: fm, systemPrompt };
}

function stripQuotes(s: string): string {
  return s.replace(/^['"]|['"]$/g, "");
}

// ─────────────────────────────────────────────────────────────────────────
// The Task tool — exposed to the parent agent.

export type CreateTaskToolOptions = {
  provider: AgentWorkspace;
  ensure: () => Promise<SandboxHandle>;
  /** Tools the subagent inherits from the parent (workspace tools, MCP,
   *  sandbox exec, skills, etc.). Frontmatter `tools:` filters this. */
  inheritedTools: Tool[];
  /** Provider to use for the subagent's LLM calls (default: parent's). */
  modelProvider: ModelProvider;
  /** Default model id when subagent's frontmatter doesn't override. */
  defaultModelId: string;
  /** Per-subagent budget. Smaller than parent's by default. */
  budget?: { maxModelCallsPerTurn?: number; maxCostUsdPerTurn?: number };
  /** Hook called when a subagent runs. Lets the consumer persist the
   *  subagent transcript as its own conversation row, etc. Best-effort. */
  onSubagentRun?: (info: { name: string; result: { text: string; messages: unknown[]; usage: unknown } }) => Promise<void> | void;
  /** Parent's abort signal — forwarded to the subagent's MarcoAgent so
   *  cancelling the parent run also halts in-flight subagent calls. */
  stopSignal?: AbortSignal;
};

export function createTaskTool(opts: CreateTaskToolOptions): Tool {
  const { provider, ensure, inheritedTools, modelProvider, defaultModelId } = opts;

  return toolFromZod({
    name: "Task",
    description:
      "Delegate a focused task to a subagent. Subagents are defined as workspace files at agents/<name>/AGENT.md (or agents/<name>.md). Each has its own system prompt and runs in this workspace's filesystem and tool surface, but with an isolated context window — useful for verbose side-tasks that shouldn't pollute your main context. Use list_dir('agents') to see what's available, then call Task with the matching agent_name. The subagent returns its final text as the tool result; its full transcript is persisted separately for inspection.",
    schema: z.object({
      agent_name: z.string().describe("Subagent name. Must match a definition in agents/<name>/AGENT.md or agents/<name>.md."),
      prompt: z.string().describe("The task description / instructions for the subagent."),
    }),
    handler: async ({ agent_name, prompt }) => {
      const handle = await ensure();
      const subagent = await loadSubagent(provider, handle, agent_name);
      if (!subagent) {
        return JSON.stringify({
          ok: false,
          message: `subagent '${agent_name}' not found. Use list_dir('agents') to see available subagents.`,
        });
      }

      // Filter the parent's tool surface if the subagent declares an allow-list.
      let tools = inheritedTools;
      if (subagent.frontmatter.tools && subagent.frontmatter.tools.length > 0) {
        const allow = new Set(subagent.frontmatter.tools);
        tools = inheritedTools.filter((t) => allow.has(t.name));
      }
      // No nested spawning (Claude Code convention — prevents infinite loops).
      tools = tools.filter((t) => t.name !== "Task");

      const subagentInstance = new MarcoAgent({
        provider: modelProvider,
        model: subagent.frontmatter.model ?? defaultModelId,
        systemPrompt: subagent.systemPrompt,
        tools,
        maxTokens: 4096,
        budget: {
          maxModelCallsPerTurn: opts.budget?.maxModelCallsPerTurn ?? 10,
          maxCostUsdPerTurn: opts.budget?.maxCostUsdPerTurn ?? 0.25,
          onExceeded: "abort",
        },
        signal: opts.stopSignal,
      });

      let result;
      try {
        result = await subagentInstance.ask(prompt);
      } catch (err) {
        return JSON.stringify({
          ok: false,
          message: `subagent '${agent_name}' failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      // Best-effort persistence hook. If the consumer wired one, let it
      // archive the subagent transcript as its own conversation row.
      if (opts.onSubagentRun) {
        try {
          await opts.onSubagentRun({
            name: agent_name,
            result: { text: result.text, messages: result.messages, usage: result.usage },
          });
        } catch (err) {
          console.warn(`[task] onSubagentRun failed for ${agent_name}:`, err);
        }
      }

      // Return only the final text to the parent — its context window
      // doesn't see the subagent's tool calls. That's the whole point.
      return JSON.stringify({
        ok: true,
        agent_name,
        result: result.text,
        usage: result.usage,
      });
    },
  });
}
