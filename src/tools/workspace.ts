// Workspace file tools — the agent's basic CRUD on its persistent file
// surface. Bound to a single sandbox at construction time so the model
// never sees workspace identifiers and can't reach outside its own
// volume.
//
// Source of truth: the sandbox volume (Fly Machine root with persist_rootfs).
// `read_file`, `write_file`, `list_dir`, and `delete_file` route through
// AgentWorkspace primitives; `exec` runs in the same volume.
// One filesystem, no sync layer to drift.

import { toolFromZod, z } from "marco-agent";
import type { Tool } from "marco-agent";
import type { SandboxHandle, AgentWorkspace } from "../types.js";

const MAX_READ_BYTES = 256 * 1024;
const MAX_WRITE_BYTES = 256 * 1024;

// Path sanitization: workspace-relative, no leading slash, no `..` traversal,
// no absolute paths. We're conservative because the model controls the value.
//
// Load-bearing for /.marco/ protection: rejecting leading slashes is what
// keeps the agent out of /.marco/ (which is a sibling of /workspace/ at
// the sandbox FS root). The provider's writeWorkspaceFile prefixes every
// path with WORKSPACE_MOUNT, so even without the sanitize check the agent
// couldn't escape — but defense in depth.
function sanitize(path: string): string | null {
  if (typeof path !== "string" || path.length === 0) return null;
  if (path.startsWith("/")) return null;
  if (path.includes("..")) return null;
  const cleaned = path.replace(/^\.\/+/, "");
  if (cleaned.length === 0) return null;
  return cleaned;
}

export function createWorkspaceTools(opts: {
  provider: AgentWorkspace;
  ensure: () => Promise<SandboxHandle>;
}): Tool[] {
  const { provider, ensure } = opts;

  const readFile = toolFromZod({
    name: "read_file",
    description:
      "Read a UTF-8 text file from the workspace. Path is workspace-relative (e.g. 'AGENTS.md', 'drafts/post.md', 'memory/user-profile.md'). Returns the content or an error if the file doesn't exist. Files larger than 256KB are truncated; for binary files use exec with `cat | base64`.",
    schema: z.object({
      path: z.string().describe("Workspace-relative file path."),
    }),
    handler: async ({ path }, ctx) => {
      const safe = sanitize(path);
      if (!safe) return JSON.stringify({ ok: false, message: "invalid path" });
      const handle = await ensure();
      const bytes = await provider.readWorkspaceFile(handle, safe, { signal: ctx.abortSignal });
      if (bytes === null) return JSON.stringify({ ok: false, message: `not found: ${safe}` });
      const full = Buffer.from(bytes).toString("utf8");
      const truncated = full.length > MAX_READ_BYTES;
      return JSON.stringify({
        ok: true,
        path: safe,
        content: truncated ? full.slice(0, MAX_READ_BYTES) : full,
        truncated,
      });
    },
  });

  const writeFile = toolFromZod({
    name: "write_file",
    description:
      "Write a UTF-8 text file to the workspace. Path is workspace-relative. Overwrites any existing file at that path. Use for AGENTS.md, memory entries, drafts, plans, skill bodies — anything text. For larger or binary files, write a script and run it via exec.",
    schema: z.object({
      path: z.string().describe("Workspace-relative file path."),
      content: z.string().describe("File content (UTF-8 text)."),
    }),
    handler: async ({ path, content }, ctx) => {
      const safe = sanitize(path);
      if (!safe) return JSON.stringify({ ok: false, message: "invalid path" });
      if (content.length > MAX_WRITE_BYTES) {
        return JSON.stringify({
          ok: false,
          message: `content too large (${content.length} bytes > ${MAX_WRITE_BYTES} byte cap)`,
        });
      }
      const handle = await ensure();
      await provider.writeWorkspaceFile(handle, safe, Buffer.from(content, "utf8"), { signal: ctx.abortSignal });
      return JSON.stringify({ ok: true, path: safe, bytes: content.length });
    },
  });

  const listDir = toolFromZod({
    name: "list_dir",
    description:
      "List immediate entries (files + folders) under a workspace path. Path is workspace-relative; pass an empty string or '.' to list the workspace root. Returns an array of { name, kind: 'file' | 'dir', size, modified }.",
    schema: z.object({
      path: z.string().default("").describe("Workspace-relative directory path. Empty for root."),
    }),
    handler: async ({ path }, ctx) => {
      const safe = path === "" || path === "." ? "" : sanitize(path);
      if (safe === null) return JSON.stringify({ ok: false, message: "invalid path" });
      const handle = await ensure();
      const entries = await provider.listWorkspaceFiles(handle, { prefix: safe, depth: "immediate", signal: ctx.abortSignal });
      return JSON.stringify({
        ok: true,
        path: safe,
        entries: entries.map((e) => ({
          name: e.path.split("/").pop() ?? e.path,
          kind: e.kind,
          size: e.size,
          modified: e.updatedAt,
        })),
      });
    },
  });

  const deleteFile = toolFromZod({
    name: "delete_file",
    description:
      "Delete a workspace file by path. Idempotent — succeeds even if the file doesn't exist. There is no undo; only delete files you wrote during this turn or files the user explicitly asked you to remove.",
    schema: z.object({
      path: z.string().describe("Workspace-relative file path."),
    }),
    handler: async ({ path }, ctx) => {
      const safe = sanitize(path);
      if (!safe) return JSON.stringify({ ok: false, message: "invalid path" });
      const handle = await ensure();
      await provider.deleteWorkspaceFile(handle, safe, { signal: ctx.abortSignal });
      return JSON.stringify({ ok: true, path: safe });
    },
  });

  return [readFile, writeFile, listDir, deleteFile];
}
