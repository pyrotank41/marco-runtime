// Sandbox `exec` tool.
//
// Wraps an AgentWorkspace — typically backed by Fly Machines, but the tool
// itself doesn't know. The provider handles spawn/attach lifecycle; this
// tool just translates the model's command into a provider call and returns
// stdout/stderr/exitCode.
//
// Sandbox is keyed per (userId, agentId), not per-conversation, so installs
// done in one conversation persist for the next. State the agent builds up
// — npm modules, pip packages, downloaded binaries — sticks around.

import { toolFromZod, z } from "marco-agent";
import type { Tool } from "marco-agent";
import type { AgentWorkspace, SandboxHandle } from "../types.js";

const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_BYTES = 64 * 1024;

export function createSandboxTools(opts: {
  provider: AgentWorkspace;
  /** Resolver for the sandbox handle. The runtime materializes the handle
   *  eagerly at createAgent time; this thunk just returns it. */
  ensure: () => Promise<SandboxHandle>;
}): Tool[] {
  const { provider, ensure } = opts;

  const execTool = toolFromZod({
    name: "exec",
    description:
      "Run a shell command in the agent's persistent Linux sandbox. The workspace is mounted (cwd defaults there). Filesystem state — npm/pip installs, downloaded binaries, scripts you write — persists across turns and across conversations within the same agent. Default timeout 90s (max 600s). Output is capped at 64KB; pipe to a file and read it in chunks if you need more. Use for: running scripts, installing packages, parsing data, network fetches.",
    schema: z.object({
      command: z.string().describe("Shell command (single string, executed as `sh -c`)."),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`Timeout in ms. Defaults to ${DEFAULT_TIMEOUT_MS}; max ${MAX_TIMEOUT_MS}.`),
    }),
    handler: async ({ command, timeoutMs }, ctx) => {
      const handle = await ensure();
      const result = await provider.exec(handle, command, {
        cwd: handle.workspaceMountPath,
        timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        signal: ctx.abortSignal,
      });
      return JSON.stringify(result);
    },
  });

  return [execTool];
}
