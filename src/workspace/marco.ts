// Per-conversation hydration of /.marco/ — the published-artifact
// directory on the sandbox FS, sibling of /workspace/.
//
// Writes:
//   - agent.md           : the Layer 2 system_prompt_fragment (legacy
//                          location; kept for backward-compat with any
//                          consumer that read_files it directly)
//   - <path>             : each entry in agent.marcoFiles, where path
//                          is relative to /.marco/ (e.g. CLAUDE.md,
//                          memory/MEMORY.md, memory/<slug>.md)
//
// Idempotent + overwrite. Called on every conversation start. Crucially
// does NOT touch /workspace/ — that's user data, never rotated by
// publishing.
//
// Bulk hydration (#147): the per-file writeMarcoFile loop is collapsed into
// a single agentImage.hydrateAgentFiles() call. The loop now lives inside
// the provider (fly.ts), where it can be replaced by a more efficient bulk
// write if the Fly API ever supports one. Behavior is identical: each file
// is written with path safety checks and the FS result is the same.

import type { AgentDefinition, SandboxHandle } from "../types.js";
import type { AgentImage } from "../types/sandbox.js";

export async function hydrateMarcoDir(opts: {
  provider: AgentImage;
  handle: SandboxHandle;
  agent: AgentDefinition;
}): Promise<void> {
  const { provider, handle, agent } = opts;

  // Collect all files to hydrate into a single batch.
  const files: Array<{ path: string; content: Buffer }> = [];

  // Always include the legacy agent.md so older consumers keep working.
  files.push({
    path: "agent.md",
    content: Buffer.from(agent.publishedSystemPromptFragment, "utf8"),
  });

  for (const file of agent.marcoFiles ?? []) {
    // Path safety: reject leading slashes, .. segments, empty strings.
    // The provider's hydrateAgentFiles does its own safeMarcoPath check
    // per file, but defense in depth is cheap.
    const path = file.path;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.startsWith("/") ||
      path.includes("..")
    ) {
      // Skip silently — bad data in the marco_files payload shouldn't
      // break the conversation. The publish path is responsible for
      // validating shape before persisting.
      continue;
    }
    files.push({ path, content: Buffer.from(file.content, "utf8") });
  }

  // Single bulk call — the loop now lives in fly.ts.
  await provider.hydrateAgentFiles(handle, files);

  // NOTE (#141 / ADR-0002): skills used to be mirrored from /.marco/skills/
  // into /workspace/skills/ here so workspace-based discovery could find
  // them. That bled versioned files into the per-user workspace — an
  // orthogonality violation. The mirror is gone: skill discovery
  // (listSkillNames / loadSkill) now reads /.marco/skills/ directly via the
  // listMarcoFiles primitive. Surfacing user-owned /workspace/skills/
  // additively was considered and deferred (see listSkillNames).
}
