// Workspace context document loaders.
//
// These read the well-known files we layer into the system prompt at
// conversation start: the workspace instructions file (CLAUDE.md by
// default, AGENTS.md as the vendor-neutral alternative — whichever the
// agent definition picks), memory/MEMORY.md (memory index), and the
// skills catalog (names of available skills).
//
// Source of truth is the sandbox volume — same place exec writes — so
// what the agent sees in its prompt is what's on disk in the sandbox.
// All three are optional; empty workspaces produce an empty layer.

import type { SandboxHandle, AgentWorkspace, AgentImage, WorkspaceInstructionsFilename } from "../types.js";

/** Filenames the runtime knows how to auto-load. */
export const WORKSPACE_INSTRUCTIONS_FILENAMES: readonly WorkspaceInstructionsFilename[] = [
  "AGENTS.md",
  "CLAUDE.md",
] as const;

export const MEMORY_INDEX = "memory/MEMORY.md";
export const SKILLS_DIR = "skills";

// Filenames the runtime reads from /.marco/ for Layer-3-agent context.
// The provider's readMarcoFile() takes paths relative to /.marco/.
const MARCO_INSTRUCTIONS = "AGENTS.md";
const MARCO_MEMORY_INDEX = "memory/MEMORY.md";

async function readUtf8(
  provider: AgentWorkspace,
  handle: SandboxHandle,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const bytes = await provider.readWorkspaceFile(handle, path, signal ? { signal } : undefined);
  if (bytes === null) return null;
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Read the workspace's instructions file (CLAUDE.md or AGENTS.md, whichever
 * the agent definition specified). Returns null if absent.
 */
export async function loadWorkspaceInstructions(
  provider: AgentWorkspace,
  handle: SandboxHandle,
  filename: WorkspaceInstructionsFilename,
  signal?: AbortSignal,
): Promise<string | null> {
  return readUtf8(provider, handle, filename, signal);
}

/** Read memory/MEMORY.md (the index of memory entries). Returns null if absent. */
export async function loadMemoryIndex(
  provider: AgentWorkspace,
  handle: SandboxHandle,
  signal?: AbortSignal,
): Promise<string | null> {
  return readUtf8(provider, handle, MEMORY_INDEX, signal);
}

// ─────────────── /.marco/ readers — agent-identity layer ───────────────
//
// The `/.marco/` directory is hydrated each turn from the
// agent_version's published artifacts. Its content is the agent's
// versioned identity: instructions, durable memory, and (eventually)
// skills. Read-only from the agent's perspective — see workspace
// tools, which reject writes to this prefix.

async function readMarcoUtf8(
  provider: AgentImage,
  handle: SandboxHandle,
  path: string,
): Promise<string | null> {
  const bytes = await provider.readMarcoFile(handle, path);
  if (bytes === null) return null;
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Read /.marco/AGENTS.md — the agent's published instructions. Same
 * role as /workspace/AGENTS.md but versioned with the agent rather
 * than mutable per-conversation. AGENTS.md is the canonical filename
 * (CLAUDE.md is a legacy alias only; see ADR-0002 and migration 0019,
 * which moved all Layer-2 instruction content into AGENTS.md). Returns
 * null if not published.
 */
export async function loadAgentInstructions(
  provider: AgentImage,
  handle: SandboxHandle,
): Promise<string | null> {
  return readMarcoUtf8(provider, handle, MARCO_INSTRUCTIONS);
}

/**
 * Read /.marco/memory/MEMORY.md — the agent's durable memory index,
 * versioned with the agent. Separate from /workspace/memory/MEMORY.md
 * which captures per-conversation state.
 */
export async function loadAgentMemoryIndex(
  provider: AgentImage,
  handle: SandboxHandle,
): Promise<string | null> {
  return readMarcoUtf8(provider, handle, MARCO_MEMORY_INDEX);
}

/**
 * List skills under /.marco/skills/. A skill is a directory with SKILL.md
 * inside (Claude Code convention — directories can ship supporting files like
 * reference.md, scripts/, assets/) OR a flat <name>.md file (simple subset).
 *
 * Reads from /.marco/ (versioned with the agent) via listMarcoFiles — NOT
 * /workspace/ — so agent-shipped skills are discovered where they're
 * hydrated, without bleeding into the per-user workspace (ADR-0002).
 *
 * Decision (issue #141): we read ONLY /.marco/skills/. Additively surfacing
 * user-owned /workspace/skills/ (agent-shipped first, then non-overlapping
 * user skills) was considered and DEFERRED — not needed yet.
 *
 * Returns just the skill names, sorted. Empty if skills/ is missing or empty.
 * `signal` is accepted for call-site compatibility; listMarcoFiles does not
 * thread an abort signal (the /.marco/ listing is a sub-second exec).
 */
export async function listSkillNames(
  provider: AgentImage,
  handle: SandboxHandle,
  signal?: AbortSignal,
): Promise<string[]> {
  void signal;
  const entries = await provider.listMarcoFiles(handle, {
    prefix: SKILLS_DIR,
    depth: "immediate",
  });
  const names = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "dir") {
      names.add(entry.path.split("/").pop()!);
    } else if (entry.path.endsWith(".md") && !entry.path.endsWith("/SKILL.md")) {
      const name = entry.path.split("/").pop()!.replace(/\.md$/, "");
      if (name !== "SKILL") names.add(name);
    }
  }
  return Array.from(names).sort();
}

export type LoadedSkill = {
  /** SKILL.md body. */
  body: string;
  /** Workspace-relative directory the skill lives in (e.g. `skills/<name>`).
   *  Null for flat-form skills — there's nothing else alongside. */
  dir: string | null;
};

/**
 * Load a skill by name. Tries directory form first (skills/<name>/SKILL.md),
 * falls back to flat form (skills/<name>.md). Returns null if not found.
 *
 * Reads from /.marco/skills/ (versioned with the agent) via readMarcoFile —
 * the same source listSkillNames discovers from — so skill bodies load from
 * where they're hydrated, never the per-user /workspace/ (ADR-0002). The
 * returned `dir` is /.marco/-relative; supporting files (reference.md,
 * scripts/) live alongside under /.marco/.
 *
 * Sanitizes the name to bare characters — no path traversal allowed. `signal`
 * is accepted for call-site compatibility; readMarcoFile does not thread one.
 */
export async function loadSkill(
  provider: AgentImage,
  handle: SandboxHandle,
  name: string,
  signal?: AbortSignal,
): Promise<LoadedSkill | null> {
  void signal;
  if (!/^[\w.-]+$/.test(name) || name.includes("..")) return null;

  const dirPath = `${SKILLS_DIR}/${name}/SKILL.md`;
  const dirBody = await readMarcoUtf8(provider, handle, dirPath);
  if (dirBody !== null) return { body: dirBody, dir: `${SKILLS_DIR}/${name}` };

  const flatPath = `${SKILLS_DIR}/${name}.md`;
  const flatBody = await readMarcoUtf8(provider, handle, flatPath);
  if (flatBody !== null) return { body: flatBody, dir: null };

  return null;
}
