// In-memory AgentWorkspace adapter for unit-testing tool factories.
//
// Implements AgentWorkspace without any real sandbox — files are stored
// in a plain Map so tests can inspect what was read/written without
// spinning up Docker or Fly. Proves the two-adapter seam: tool factories
// that accept AgentWorkspace can be tested with this stub while
// production code uses the Fly impl.
//
// Usage:
//   const ws = new InMemoryWorkspace();
//   ws.seed("AGENTS.md", "# hello");
//   const tools = createWorkspaceTools({ provider: ws, ensure: async () => ws.handle });
//   const result = await tools[0].handler({ path: "AGENTS.md" }, ctx);

import type { AgentWorkspace, AgentImage, Sandbox, SandboxHandle, ExecOptions, ExecResult, WorkspaceEntry, ListWorkspaceOptions } from "marco-runtime";

export const STUB_HANDLE: SandboxHandle = {
  id: "in-memory",
  workspaceMountPath: "/workspace",
};

export class InMemoryWorkspace implements AgentWorkspace {
  readonly handle: SandboxHandle = STUB_HANDLE;

  /** File store: path → bytes. */
  private readonly files = new Map<string, Uint8Array>();

  /** Seed a file before the test runs. Accepts string or Uint8Array. */
  seed(path: string, content: string | Uint8Array): void {
    this.files.set(
      path,
      typeof content === "string" ? Buffer.from(content, "utf8") : content,
    );
  }

  /** Inspect written file content as a UTF-8 string (convenience). */
  read(path: string): string | null {
    const bytes = this.files.get(path);
    return bytes !== undefined ? Buffer.from(bytes).toString("utf8") : null;
  }

  /** All paths currently in the store. */
  paths(): string[] {
    return Array.from(this.files.keys());
  }

  // ─── AgentWorkspace impl ───────────────────────────────────────────

  async readWorkspaceFile(
    _handle: SandboxHandle,
    path: string,
    _options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    return this.files.get(path) ?? null;
  }

  async writeWorkspaceFile(
    _handle: SandboxHandle,
    path: string,
    content: Uint8Array,
    _options?: { signal?: AbortSignal },
  ): Promise<void> {
    this.files.set(path, content);
  }

  async listWorkspaceFiles(
    _handle: SandboxHandle,
    opts?: ListWorkspaceOptions & { signal?: AbortSignal },
  ): Promise<WorkspaceEntry[]> {
    const prefix = opts?.prefix ?? "";
    const depth = opts?.depth ?? "immediate";
    const out: WorkspaceEntry[] = [];
    for (const p of this.files.keys()) {
      const rel = prefix.length > 0 ? (p.startsWith(prefix + "/") ? p.slice(prefix.length + 1) : null) : p;
      if (rel === null) continue;
      if (depth === "immediate" && rel.includes("/")) continue;
      const fullPath = prefix.length > 0 ? `${prefix}/${rel}` : rel;
      out.push({ path: fullPath, kind: "file", size: this.files.get(p)?.length ?? 0, updatedAt: null });
    }
    return out;
  }

  async deleteWorkspaceFile(
    _handle: SandboxHandle,
    path: string,
    _options?: { signal?: AbortSignal },
  ): Promise<void> {
    this.files.delete(path);
  }

  async exec(
    _handle: SandboxHandle,
    command: string,
    _opts?: ExecOptions,
  ): Promise<ExecResult> {
    // In-memory stub: return a canned "not supported" result.
    // Tests that need real exec should use the Fly provider.
    return {
      ok: false,
      exitCode: 127,
      stdout: "",
      stderr: `exec not supported in InMemoryWorkspace (command: ${command})`,
      durationMs: 0,
    };
  }
}

// ─── InMemoryAgentImage ────────────────────────────────────────────────
// Stub AgentImage for testing hydrateMarcoDir and hydrateSecretsDir
// without a real sandbox.

export class InMemoryAgentImage implements AgentImage {
  /** /.marco/ file store: path → bytes. */
  private readonly marcoFiles = new Map<string, Buffer>();
  /** /.secrets/ file store: name → value. */
  private readonly secrets = new Map<string, Buffer>();

  marcoFilePaths(): string[] {
    return Array.from(this.marcoFiles.keys());
  }

  readMarcoRaw(path: string): Buffer | null {
    return this.marcoFiles.get(path) ?? null;
  }

  readMarcoText(path: string): string | null {
    const buf = this.marcoFiles.get(path);
    return buf !== undefined ? buf.toString("utf8") : null;
  }

  secretNames(): string[] {
    return Array.from(this.secrets.keys());
  }

  readSecretText(name: string): string | null {
    const buf = this.secrets.get(name);
    return buf !== undefined ? buf.toString("utf8") : null;
  }

  // ─── AgentImage impl ──────────────────────────────────────────────

  async hydrateAgentFiles(
    _handle: SandboxHandle,
    files: Array<{ path: string; content: Buffer }>,
  ): Promise<void> {
    for (const { path, content } of files) {
      this.marcoFiles.set(path, content);
    }
  }

  async hydrateSecrets(
    _handle: SandboxHandle,
    secrets: Array<{ name: string; value: Buffer }>,
  ): Promise<void> {
    // Wipe first (matches the Fly impl's semantics).
    this.secrets.clear();
    for (const { name, value } of secrets) {
      this.secrets.set(name, value);
    }
  }

  async readMarcoFile(_handle: SandboxHandle, path: string): Promise<Buffer | null> {
    return this.marcoFiles.get(path) ?? null;
  }

  async listMarcoFiles(
    _handle: SandboxHandle,
    opts?: { prefix?: string; depth?: "immediate" | "recursive" },
  ): Promise<WorkspaceEntry[]> {
    const prefix = opts?.prefix ?? "";
    const depth = opts?.depth ?? "immediate";
    const out: WorkspaceEntry[] = [];
    for (const p of this.marcoFiles.keys()) {
      const rel = prefix.length > 0 ? (p.startsWith(prefix + "/") ? p.slice(prefix.length + 1) : null) : p;
      if (rel === null) continue;
      if (depth === "immediate" && rel.includes("/")) continue;
      const fullPath = prefix.length > 0 ? `${prefix}/${rel}` : rel;
      out.push({ path: fullPath, kind: "file", size: this.marcoFiles.get(p)?.length ?? 0, updatedAt: null });
    }
    return out;
  }
}

// ─── InMemorySandbox ──────────────────────────────────────────────────
// Minimal Sandbox (ensure + stop) for tests that need to wire a handle.

export class InMemorySandbox implements Sandbox {
  readonly handle: SandboxHandle = STUB_HANDLE;

  async ensure(_opts: { userId: string; agentId: string }): Promise<SandboxHandle> {
    return this.handle;
  }

  async stop(_handle: SandboxHandle): Promise<void> {
    // no-op
  }
}
