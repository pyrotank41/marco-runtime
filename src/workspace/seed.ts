// First-boot workspace seeding.
//
// On the very first turn for a (userId, agentId), the sandbox volume is
// empty. We need to plant the agent definition's instructions seed plus
// any starter files (skills, subagents, memory entries) the tenant ships
// with the agent. This runs idempotently — a sentinel file `.marco-seeded`
// at the mount root tells us we've already done it.
//
// Why a sentinel rather than checking individual files? End-users (and the
// agent) edit, rename, and delete files freely. Re-seeding on every boot
// would clobber their work. The sentinel lets us seed exactly once.

import type {
  SandboxHandle,
  AgentWorkspace,
  WorkspaceInstructionsFilename,
  WorkspaceStarterFile,
} from "../types.js";

const SEED_SENTINEL = ".marco-seeded";

export async function seedWorkspaceIfNeeded(opts: {
  provider: AgentWorkspace;
  handle: SandboxHandle;
  instructionsFilename: WorkspaceInstructionsFilename;
  instructionsSeed: string;
  starterFiles: WorkspaceStarterFile[];
}): Promise<void> {
  const { provider, handle, instructionsFilename, instructionsSeed, starterFiles } = opts;

  const sentinel = await provider.readWorkspaceFile(handle, SEED_SENTINEL);
  if (sentinel !== null) return;

  const seededAt = new Date().toISOString();

  if (instructionsSeed.length > 0) {
    await provider.writeWorkspaceFile(
      handle,
      instructionsFilename,
      Buffer.from(instructionsSeed, "utf8"),
    );
  }

  for (const f of starterFiles) {
    if (typeof f.path !== "string" || f.path.length === 0) continue;
    if (f.path.startsWith("/") || f.path.includes("..")) continue;
    await provider.writeWorkspaceFile(
      handle,
      f.path,
      Buffer.from(f.content ?? "", "utf8"),
    );
  }

  await provider.writeWorkspaceFile(
    handle,
    SEED_SENTINEL,
    Buffer.from(`seeded_at=${seededAt}\n`, "utf8"),
  );
}
