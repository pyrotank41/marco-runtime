// Sandbox interfaces — three role-shaped contracts from a single Fly impl.
//
// The original monolithic SandboxProvider (11 methods) has been split into
// three narrowed interfaces. One Fly implementation satisfies all three;
// consumers receive only the narrowed view their role needs.
//
// ┌─────────────────────────────────────────────────────────────────────┐
// │  Sandbox         — lifecycle: ensure + stop + destroy               │
// │  AgentImage      — /.marco/ + /.secrets/ hydration (bulk)          │
// │  AgentWorkspace  — /workspace/ CRUD + exec                         │
// └─────────────────────────────────────────────────────────────────────┘
//
// See ADR-0002: /.marco/ and /workspace/ are orthogonal.
//
// NOTE: WorkspaceEntry and ListWorkspaceOptions are defined here (not in
// types.ts) to avoid a circular import — types.ts re-exports them from here.

// ─────────────────────────────────────────────────────────────────────────
// WorkspaceEntry — sandbox-backed workspace file listing.

export type WorkspaceEntry = {
  /** workspace-relative path */
  path: string;
  /** file or directory */
  kind: "file" | "dir";
  /** byte size (file only) */
  size: number | null;
  /** ISO-8601 mtime, if known */
  updatedAt: string | null;
};

export type ListWorkspaceOptions = {
  /** Workspace-relative directory to list. Empty/omitted = root. */
  prefix?: string;
  /** 'immediate' (default) = direct children. 'recursive' = full walk. */
  depth?: "immediate" | "recursive";
};

// ─────────────────────────────────────────────────────────────────────────
// Shared primitive types

export type ExecOptions = {
  cwd?: string;
  env?: Record<string, string>;
  /** Timeout in milliseconds. Provider clamps to its own ceiling. */
  timeoutMs?: number;
  /** Truncate stdout to this many bytes. Provider may also clamp. */
  maxOutputBytes?: number;
  /** Cancel the in-flight HTTP call to the sandbox provider. The
   *  command on the machine itself may keep running (Fly's exec API has
   *  no mid-execution cancel) — this just stops the HTTP wait. */
  signal?: AbortSignal;
};

export type ExecResult = {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** True if the provider truncated stdout/stderr. */
  truncated?: boolean;
  /** True if the timeout fired. */
  timedOut?: boolean;
};

export interface SandboxHandle {
  /** Provider-specific identifier (machine id, container id, etc.). Opaque to callers. */
  readonly id: string;
  /** Where the user's workspace is mounted inside the sandbox. */
  readonly workspaceMountPath: string;
}

// ─────────────────────────────────────────────────────────────────────────
// Sandbox — lifecycle only

export interface Sandbox {
  /**
   * Get-or-create a sandbox for this workspace. Idempotent: returns the same
   * sandbox for repeated calls. The provider is responsible for starting it
   * if it was auto-stopped. The machine/container name is derived from
   * `workspaceId` (immutable), so the name is stable and re-derivable from
   * the persisted Workspace row — never from mutable caller identity.
   * `agentId` is reserved for per-agent sizing/labelling, not for naming: the
   * Fly provider uses it for VM sizing + the MARCO_RUNTIME_AGENT_ID env; the
   * Docker provider ignores it.
   */
  ensure(opts: { workspaceId: string; agentId: string }): Promise<SandboxHandle>;

  /** Force-stop. Rootfs persists (persist_rootfs). Provider may auto-stop on idle separately. */
  stop(handle: SandboxHandle): Promise<void>;

  /**
   * Permanently destroy the sandbox (machine/container removed; rootfs gone).
   * Used to reap `studio` (scratch) workspaces on idle. Idempotent: a no-op
   * if the sandbox no longer exists.
   */
  destroy(handle: SandboxHandle): Promise<void>;
}

// ─────────────────────────────────────────────────────────────────────────
// AgentImage — /.marco/ published artifacts + /.secrets/ hydration
//
// Bulk hydration is the key behavioral difference from the old SandboxProvider:
//   - hydrateAgentFiles collapses the per-file writeMarcoFile loop into one call.
//   - hydrateSecrets collapses the wipeSecretsDir + per-secret writeSecretFile
//     loop into one call.
// Behavior is identical from the FS perspective; the loop is now inside
// the provider rather than in the caller.

export interface AgentImage {
  /**
   * Bulk-write files into `/.marco/` (the published-artifact directory).
   * Replaces the per-file `writeMarcoFile` loop in hydrateMarcoDir.
   * Each `path` is relative to `/.marco/`; leading slashes and `..`
   * segments are rejected. Parent directories are created as needed.
   * Overwrites existing files.
   */
  hydrateAgentFiles(
    handle: SandboxHandle,
    files: Array<{ path: string; content: Buffer }>,
  ): Promise<void>;

  /**
   * Wipe `/.secrets/` then write each secret as `/.secrets/<NAME>`.
   * Replaces the `wipeSecretsDir` + per-secret `writeSecretFile` loop in
   * hydrateSecretsDir. Names must match `^[A-Z][A-Z0-9_]{0,62}$`.
   * A call with an empty `secrets` array still wipes the directory.
   */
  hydrateSecrets(
    handle: SandboxHandle,
    secrets: Array<{ name: string; value: Buffer }>,
  ): Promise<void>;

  /**
   * Read a file from `/.marco/`. Returns null if the file doesn't exist.
   * Path is relative to `/.marco/`.
   */
  readMarcoFile(handle: SandboxHandle, path: string): Promise<Buffer | null>;

  /**
   * List files inside `/.marco/` — the published-artifact directory.
   * Same shape as {@link AgentWorkspace.listWorkspaceFiles} but rooted at
   * `/.marco/` instead of `/workspace/`. Paths in returned entries are
   * relative to `/.marco/`.
   */
  listMarcoFiles(
    handle: SandboxHandle,
    opts?: { prefix?: string; depth?: "immediate" | "recursive" },
  ): Promise<WorkspaceEntry[]>;
}

// ─────────────────────────────────────────────────────────────────────────
// AgentWorkspace — /workspace/ CRUD + exec

export interface AgentWorkspace {
  /** Read a single workspace file. Returns null if not found. */
  readWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null>;

  /** Write a single workspace file (overwrites; creates parent dirs). */
  writeWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    content: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<void>;

  /** List workspace files. Defaults to immediate children of root. */
  listWorkspaceFiles(
    handle: SandboxHandle,
    opts?: ListWorkspaceOptions & { signal?: AbortSignal },
  ): Promise<WorkspaceEntry[]>;

  /** Delete a workspace file. No-op if not found. */
  deleteWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<void>;

  /** Run a shell command in the sandbox. */
  exec(handle: SandboxHandle, command: string, opts?: ExecOptions): Promise<ExecResult>;
}

// SandboxProvider was the combined interface (Fly impl satisfies all three).
// It has been removed from the public API — callers now use the intersection
// Sandbox & AgentImage & AgentWorkspace directly (AC7 / issue #147).
// The legacy per-file methods (writeMarcoFile, writeSecretFile, wipeSecretsDir)
// remain as internal implementation details inside fly.ts; they are not part
// of any exported interface.
