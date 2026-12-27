// Docker reference sandbox provider.
//
// The engine's batteries-included default provider — runs anywhere Docker
// runs, no cloud account. It doubles as the correct local-dev sandbox (the
// laptop stops touching the production Fly app). See ADR-0004.
//
// `persist_rootfs` parity with Fly: each workspace gets a long-lived
// container whose WRITABLE LAYER survives `docker stop` / `docker start` — so
// npm/pip installs and binaries the agent drops anywhere on the rootfs stick
// around across idle cycles, exactly like Fly Machines with
// `persist_rootfs: 'always'`. Workspace files get an extra durability layer: a
// named volume mounted at /workspace, so they survive even a container
// `docker rm` (e.g. an image bump that recreates the container).
//
//   ┌──────────────────────────────────────────────────────────────────────┐
//   │  container  mr-<workspaceId>            (writable layer = rootfs)    │
//   │     /workspace  ← named volume  mr-<workspaceId>-ws                 │
//   │     /.marco/    ← published artifacts (on the rootfs layer)          │
//   │     /.secrets/  ← per-turn cleartext secrets (on the rootfs layer)   │
//   └──────────────────────────────────────────────────────────────────────┘
//
// Lifecycle parity with Fly:
//   - ensure: get-or-create the container, start it if stopped. Idempotent —
//     repeated calls return the same container id.
//   - stop: `docker stop`. The writable layer persists; the next ensure()
//     starts the SAME container.
//   - destroy: `docker rm -f`. Container and rootfs are permanently removed.
//     Idempotent — no-op if the container is already gone.
//
// Transport: every file/dir operation is a base64 round-trip over
// `docker exec` (same shape as the Fly provider's exec transport) so the
// path-safety + list/read/write semantics are byte-for-byte the contract.
//
// Keying: containers are named `mr-<workspaceId>`. The workspaceId is an
// immutable UUID stored in the Workspace row — raw (un-hashed) so the name
// reverse-maps to workspaceId by stripping the prefix. Mirrors fly.ts.

import { spawn } from "node:child_process";
import type {
  Sandbox,
  AgentImage,
  AgentWorkspace,
  SandboxHandle,
  ExecOptions,
  ExecResult,
  ListWorkspaceOptions,
  WorkspaceEntry,
} from "../types.js";
// The Docker impl satisfies all three role interfaces (Sandbox + AgentImage +
// AgentWorkspace) — it returns their intersection, exactly like the Fly impl.

const WORKSPACE_MOUNT = "/workspace";
const MARCO_ROOT = "/.marco";
const SECRETS_ROOT = "/.secrets";

// The generic default image — the Docker equivalent of sandbox-image/Dockerfile
// (Debian + python + node + curl + git + jq + build-essential). Consumers can
// override via DockerProviderConfig.image (e.g. a pre-built/published image).
// We don't build it here; the provider expects a runnable image to be present
// or pullable. The bundled Dockerfile lives at sandbox-image/Dockerfile.
const DEFAULT_IMAGE = "debian:bookworm-slim";

// Exec ceilings (parity with fly.ts).
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_TIMEOUT_MS = 600_000; // 600s clamp, like Fly's `timeout` field.
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

// ─────────────────────────────────────────────────────────────────────────
// Path safety — identical rules to fly.ts (the contract is provider-agnostic).

function safeMarcoPath(path: string): string {
  if (path.length === 0) throw new Error("path cannot be empty");
  if (path.startsWith("/")) throw new Error("path must not start with /");
  if (path.split("/").some((seg) => seg === "..")) throw new Error("path must not contain ..");
  return `${MARCO_ROOT}/${path}`;
}

const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{0,62}$/;
function safeSecretName(name: string): string {
  if (!SECRET_NAME_RE.test(name)) {
    throw new Error(
      `invalid secret name: ${JSON.stringify(name)} (must match ^[A-Z][A-Z0-9_]{0,62}$)`,
    );
  }
  return `${SECRETS_ROOT}/${name}`;
}

export type DockerProviderConfig = {
  /**
   * Shared base image used by ALL agents. Includes the universal tooling
   * (python3, pip, node, npm, curl, wget, git, jq, build-essential).
   * Anything an agent needs beyond that gets installed by the agent on first
   * use and persists via the container's writable layer (the Docker analog of
   * Fly's `persist_rootfs`). Defaults to {@link DEFAULT_IMAGE}.
   */
  image?: string;
  /** `docker` binary path. Defaults to "docker" (resolved on PATH). */
  dockerBin?: string;
  /**
   * Prefix for container + volume names. Defaults to "mr". Lets a test run or
   * a second consumer namespace its sandboxes so they don't collide.
   */
  namePrefix?: string;
  /**
   * Extra `docker create` args (e.g. ["--memory", "1g", "--cpus", "1"]).
   * Applied to fresh containers only.
   */
  createArgs?: string[];
};

// Keep the previous execFile maxBuffer safety limit independent of the
// (usually much smaller) prefix the caller asks us to return.
const STREAM_LIMIT = 64 * 1024 * 1024;

export function createDockerSandboxProvider(
  config: DockerProviderConfig = {},
): Sandbox & AgentImage & AgentWorkspace {
  const image = config.image ?? DEFAULT_IMAGE;
  const dockerBin = config.dockerBin ?? "docker";
  const namePrefix = config.namePrefix ?? "mr";
  const createArgs = config.createArgs ?? [];

  // Run a raw `docker` subcommand. Resolves with stdout/stderr/exit code +
  // `timedOut`/`aborted` flags; only rejects on spawn failure (docker not
  // installed). A non-zero docker exit is returned, not thrown, so callers
  // decide what's fatal.
  //
  // Why we DON'T use execFile's built-in `timeout`: SIGTERM-ing the `docker
  // exec` CLI client makes it detach and exit 0 — the in-container process
  // keeps running and the timeout is invisible (the client "succeeds"). We
  // run our own timer + AbortSignal wiring and surface explicit flags so the
  // ExecResult reports `timedOut`/cancel correctly. This mirrors the contract:
  // cancelling the wait does NOT kill the in-container process.
  function docker(
    args: string[],
    opts: { maxOutputBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ stdout: Buffer; stderr: Buffer; code: number | null; timedOut: boolean; aborted: boolean }> {
    return new Promise((resolvePromise, reject) => {
      let timedOut = false;
      let aborted = false;
      let overflow = false;
      let timer: NodeJS.Timeout | undefined;
      // Never spawn for a wait that is already cancelled. Killing a child whose
      // spawn just failed signals pid 0, which is this whole process group.
      if (opts.signal?.aborted) {
        resolvePromise({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, timedOut, aborted: true });
        return;
      }
      const child = spawn(dockerBin, args, { stdio: ["ignore", "pipe", "pipe"] });
      // Listen first. Out of file descriptors, Node returns a child without
      // pipes, emits only `error`, and never emits `close`.
      child.once("error", (error) => {
        cleanup();
        reject(error);
      });

      // execInContainer historically slices decoded UTF-16 code units. Three
      // UTF-8 bytes per unit plus one extra unit preserve that prefix and the
      // truncation flag, even for multibyte output split across chunks.
      const cap = opts.maxOutputBytes;
      const keep = cap !== undefined && cap >= 0
        ? Math.min(STREAM_LIMIT, 3 * (Math.ceil(cap) + 1))
        : STREAM_LIMIT;

      function capture(stream: NodeJS.ReadableStream | undefined): Buffer[] {
        const chunks: Buffer[] = [];
        let seen = 0;
        stream?.on("data", (chunk: Buffer) => {
          // Keep draining both pipes after the prefix so a verbose command
          // can finish and report its real exit status.
          if (seen < keep) chunks.push(chunk.subarray(0, keep - seen));
          seen += chunk.length;
          if (seen > STREAM_LIMIT && !overflow) {
            overflow = true;
            child.stdout.destroy();
            child.stderr.destroy();
            child.kill("SIGTERM");
          }
        });
        return chunks;
      }

      const stdout = capture(child.stdout);
      const stderr = capture(child.stderr);
      child.once("close", (code) => {
        cleanup();
        resolvePromise({
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          code: overflow ? null : code,
          timedOut,
          aborted,
        });
      });

      function onAbort(): void {
        aborted = true;
        child.kill("SIGTERM");
      }

      function cleanup(): void {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      }

      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
        }, opts.timeoutMs);
      }
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  function containerName(workspaceId: string): string {
    // Docker names: [a-zA-Z0-9][a-zA-Z0-9_.-]*. A UUID is dash-safe; raw
    // (un-hashed) so the name reverse-maps to workspaceId. Mirrors fly.ts.
    // workspaceId is always a UUID (≤36 chars); slice(0,60) is a safety net,
    // not a truncator.
    return `${namePrefix}-${workspaceId}`.slice(0, 60).toLowerCase();
  }

  function volumeName(name: string): string {
    return `${name}-ws`;
  }

  // `docker inspect` the container → its state ("running"/"exited"/...) or
  // null if it doesn't exist.
  async function inspectState(name: string): Promise<string | null> {
    const res = await docker(["inspect", "-f", "{{.State.Status}}", name]);
    if (res.code !== 0) return null;
    return res.stdout.toString("utf8").trim() || null;
  }

  async function ensure(opts: { workspaceId: string; agentId: string }): Promise<SandboxHandle> {
    void opts.agentId; // retained for interface parity; Docker provider keys only on workspaceId
    const name = containerName(opts.workspaceId);
    const state = await inspectState(name);

    if (state === null) {
      // Fresh: create the named volume (idempotent) + the long-lived container.
      // `docker volume create` is a no-op if the volume already exists, so a
      // container that was `docker rm`'d still re-attaches its workspace.
      const vol = volumeName(name);
      await docker(["volume", "create", vol]);
      const createRes = await docker([
        "create",
        "--name",
        name,
        "-v",
        `${vol}:${WORKSPACE_MOUNT}`,
        // Don't auto-restart; the runtime drives lifecycle (mirrors Fly's
        // restart:'no'). --init reaps zombies from agent-spawned processes.
        "--restart",
        "no",
        "--init",
        ...createArgs,
        image,
        // Long-lived idle main process so the container stays up between
        // exec calls — the cheapest possible busy-wait (mirrors the bundled
        // sandbox image's CMD).
        "tail",
        "-f",
        "/dev/null",
      ]);
      if (createRes.code !== 0) {
        throw new Error(`docker create failed: ${createRes.stderr.toString("utf8")}`);
      }
      const startRes = await docker(["start", name]);
      if (startRes.code !== 0) {
        throw new Error(`docker start failed: ${startRes.stderr.toString("utf8")}`);
      }
    } else if (state !== "running") {
      // Existing but stopped/exited/paused — wake it. `docker start` on a
      // stopped container keeps its writable layer (persist_rootfs parity).
      const startRes = await docker(["start", name]);
      if (startRes.code !== 0) {
        throw new Error(`docker start failed: ${startRes.stderr.toString("utf8")}`);
      }
    }
    // Always resolve the concrete container id so the handle is stable across
    // restarts (the name is stable, the id is too once created).
    const idRes = await docker(["inspect", "-f", "{{.Id}}", name]);
    const id = idRes.code === 0 ? idRes.stdout.toString("utf8").trim() : name;
    return { id, workspaceMountPath: WORKSPACE_MOUNT };
  }

  async function stop(handle: SandboxHandle): Promise<void> {
    // `docker stop` is graceful (SIGTERM → SIGKILL). The writable layer
    // persists; the next ensure() starts the SAME container. Tolerate
    // already-stopped / already-gone (stop on a stopped container is a no-op
    // and exits 0; on a missing one it exits non-zero — best-effort).
    await docker(["stop", "-t", "2", handle.id]);
  }

  async function destroy(handle: SandboxHandle): Promise<void> {
    // `docker rm -f` removes the container even if running. Idempotent:
    // a non-zero exit because the container is already gone is not fatal.
    // The named /workspace volume (mr-<workspaceId>-ws) is intentionally NOT
    // removed here — studio scratch volumes are keyed per workspaceId and are
    // reaped at the DB row level by the orphan sweeper (later phase).
    await docker(["rm", "-f", handle.id]);
  }

  // Core exec — maps ExecOptions onto `docker exec`.
  async function execInContainer(
    containerId: string,
    command: string,
    opts: ExecOptions,
  ): Promise<ExecResult> {
    const startedAt = Date.now();
    const cwd = opts.cwd ?? WORKSPACE_MOUNT;
    // Wrap with sh -c so the model can pass shell pipelines / redirections,
    // and `cd <cwd>` so commands run from the workspace mount (parity w/ Fly).
    const wrapped = `cd ${shellQuote(cwd)} && ${command}`;

    // Clamp the timeout to the provider ceiling (parity with Fly's 600s clamp).
    const timeoutMs = Math.min(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

    const args = ["exec"];
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      args.push("-e", `${k}=${v}`);
    }
    args.push(containerId, "sh", "-c", wrapped);

    const cap = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    let res: { stdout: Buffer; stderr: Buffer; code: number | null; timedOut: boolean; aborted: boolean };
    try {
      res = await docker(args, { timeoutMs, signal: opts.signal, maxOutputBytes: cap });
    } catch (err) {
      // Only reaches here on a spawn failure (docker binary missing).
      const e = err as Error;
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: `docker exec failed to spawn: ${e.message}`,
        durationMs: Date.now() - startedAt,
      };
    }

    const durationMs = Date.now() - startedAt;
    if (res.timedOut) {
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: `docker exec timed out after ${timeoutMs}ms`,
        durationMs,
        timedOut: true,
      };
    }
    if (res.aborted) {
      // The caller's AbortSignal cancelled the wait. The in-container process
      // may keep running — we just stopped waiting (documented contract).
      return {
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: "docker exec aborted by signal",
        durationMs,
      };
    }

    const stdoutFull = res.stdout.toString("utf8");
    const stderrFull = res.stderr.toString("utf8");
    const truncated = stdoutFull.length > cap || stderrFull.length > cap;
    return {
      ok: res.code === 0,
      exitCode: res.code,
      stdout: stdoutFull.slice(0, cap),
      stderr: stderrFull.slice(0, cap),
      durationMs,
      truncated,
    };
  }

  async function exec(handle: SandboxHandle, command: string, opts?: ExecOptions): Promise<ExecResult> {
    return execInContainer(handle.id, command, opts ?? {});
  }

  // ─── /workspace/ CRUD (base64 over docker exec, parity with fly.ts) ──────

  async function readWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array | null> {
    const fullPath = `${WORKSPACE_MOUNT}/${path}`;
    const result = await execInContainer(
      handle.id,
      `if [ -f ${shellQuote(fullPath)} ]; then base64 < ${shellQuote(fullPath)}; else echo "__MR_NOT_FOUND__"; fi`,
      { timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024, signal: options?.signal },
    );
    if (!result.ok) return null;
    if (result.stdout.trim() === "__MR_NOT_FOUND__") return null;
    return Buffer.from(result.stdout, "base64");
  }

  async function writeWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    content: Uint8Array,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const fullPath = `${WORKSPACE_MOUNT}/${path}`;
    const dir = fullPath.slice(0, fullPath.lastIndexOf("/"));
    const b64 = Buffer.from(content).toString("base64");
    const cmd =
      `mkdir -p ${shellQuote(dir)} && ` +
      `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(fullPath)}`;
    const result = await execInContainer(handle.id, cmd, {
      timeoutMs: 60_000,
      maxOutputBytes: 4096,
      signal: options?.signal,
    });
    if (!result.ok) {
      throw new Error(`writeWorkspaceFile failed: exit=${result.exitCode} stderr=${result.stderr}`);
    }
  }

  async function deleteWorkspaceFile(
    handle: SandboxHandle,
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const fullPath = `${WORKSPACE_MOUNT}/${path}`;
    const result = await execInContainer(handle.id, `rm -f ${shellQuote(fullPath)}`, {
      timeoutMs: 30_000,
      maxOutputBytes: 4096,
      signal: options?.signal,
    });
    if (!result.ok) {
      throw new Error(`deleteWorkspaceFile failed: exit=${result.exitCode} stderr=${result.stderr}`);
    }
  }

  // GNU find -printf: <relpath>\t<f|d>\t<size>\t<mtime-epoch>\n. The default
  // image is Debian (GNU findutils), matching fly.ts's listing format.
  function listDir(
    handle: SandboxHandle,
    root: string,
    prefix: string,
    depth: "immediate" | "recursive",
    signal?: AbortSignal,
  ): Promise<WorkspaceEntry[]> {
    const maxDepth = depth === "immediate" ? 1 : 64;
    const cmd =
      `if [ ! -d ${shellQuote(root)} ]; then exit 0; fi; ` +
      `cd ${shellQuote(root)} && ` +
      `find . -mindepth 1 -maxdepth ${maxDepth} ` +
      `-not -path '*/node_modules*' -not -path '*/.git*' ` +
      `-printf '%P\\t%y\\t%s\\t%T@\\n'`;
    return execInContainer(handle.id, cmd, {
      timeoutMs: 30_000,
      maxOutputBytes: 256 * 1024,
      signal,
    }).then((result) => {
      if (!result.ok) return [];
      const out: WorkspaceEntry[] = [];
      for (const line of result.stdout.split("\n")) {
        if (!line) continue;
        const [rel, type, sizeStr, mtimeStr] = line.split("\t");
        if (!rel || !type) continue;
        const kind: "file" | "dir" = type === "d" ? "dir" : "file";
        const size = kind === "file" ? Number.parseInt(sizeStr ?? "0", 10) : null;
        const mtimeSec = Number.parseFloat(mtimeStr ?? "0");
        const updatedAt =
          Number.isFinite(mtimeSec) && mtimeSec > 0
            ? new Date(mtimeSec * 1000).toISOString()
            : null;
        const fullRel = prefix.length > 0 ? `${prefix}/${rel}` : rel;
        out.push({ path: fullRel, kind, size, updatedAt });
      }
      return out;
    });
  }

  async function listWorkspaceFiles(
    handle: SandboxHandle,
    opts: ListWorkspaceOptions & { signal?: AbortSignal } = {},
  ): Promise<WorkspaceEntry[]> {
    const prefix = opts.prefix ?? "";
    const depth = opts.depth ?? "immediate";
    const root = prefix.length > 0 ? `${WORKSPACE_MOUNT}/${prefix}` : WORKSPACE_MOUNT;
    return listDir(handle, root, prefix, depth, opts.signal);
  }

  // ─── /.marco/ — published-artifact directory ────────────────────────────

  async function writeMarcoFile(handle: SandboxHandle, path: string, content: Buffer): Promise<void> {
    const fullPath = safeMarcoPath(path);
    const dir = fullPath.slice(0, fullPath.lastIndexOf("/"));
    const b64 = content.toString("base64");
    const cmd =
      `mkdir -p ${shellQuote(dir)} && ` +
      `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(fullPath)}`;
    const result = await execInContainer(handle.id, cmd, { timeoutMs: 60_000, maxOutputBytes: 4096 });
    if (!result.ok) {
      throw new Error(`writeMarcoFile failed: exit=${result.exitCode} stderr=${result.stderr}`);
    }
  }

  async function readMarcoFile(handle: SandboxHandle, path: string): Promise<Buffer | null> {
    const fullPath = safeMarcoPath(path);
    const result = await execInContainer(
      handle.id,
      `if [ -f ${shellQuote(fullPath)} ]; then base64 < ${shellQuote(fullPath)}; else echo "__MR_NOT_FOUND__"; fi`,
      { timeoutMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 },
    );
    if (!result.ok) return null;
    if (result.stdout.trim() === "__MR_NOT_FOUND__") return null;
    return Buffer.from(result.stdout, "base64");
  }

  async function listMarcoFiles(
    handle: SandboxHandle,
    opts: { prefix?: string; depth?: "immediate" | "recursive" } = {},
  ): Promise<WorkspaceEntry[]> {
    const prefix = opts.prefix ?? "";
    const depth = opts.depth ?? "immediate";
    // Reuse the /.marco/ path-safety gate (rejects leading slash + .. segs).
    const root = prefix.length > 0 ? safeMarcoPath(prefix) : MARCO_ROOT;
    return listDir(handle, root, prefix, depth);
  }

  // ─── /.secrets/ — per-turn cleartext secrets (chmod 0700/0400, parity) ───

  async function writeSecretFile(handle: SandboxHandle, name: string, content: Buffer): Promise<void> {
    const fullPath = safeSecretName(name);
    const b64 = content.toString("base64");
    // Restrictive perms BEFORE writing the bytes — no readable-by-others window.
    const cmd =
      `mkdir -p ${shellQuote(SECRETS_ROOT)} && ` +
      `chmod 0700 ${shellQuote(SECRETS_ROOT)} && ` +
      `touch ${shellQuote(fullPath)} && ` +
      `chmod 0400 ${shellQuote(fullPath)} && ` +
      `printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(fullPath)}`;
    const result = await execInContainer(handle.id, cmd, { timeoutMs: 60_000, maxOutputBytes: 4096 });
    if (!result.ok) {
      throw new Error(`writeSecretFile failed: exit=${result.exitCode} stderr=${result.stderr}`);
    }
  }

  async function wipeSecretsDir(handle: SandboxHandle): Promise<void> {
    const cmd =
      `mkdir -p ${shellQuote(SECRETS_ROOT)} && ` +
      `chmod 0700 ${shellQuote(SECRETS_ROOT)} && ` +
      `rm -rf ${shellQuote(SECRETS_ROOT)}/*`;
    const result = await execInContainer(handle.id, cmd, { timeoutMs: 30_000, maxOutputBytes: 4096 });
    if (!result.ok) {
      throw new Error(`wipeSecretsDir failed: exit=${result.exitCode} stderr=${result.stderr}`);
    }
  }

  // ─── Bulk hydration (AgentImage) ─────────────────────────────────────────

  async function hydrateAgentFiles(
    handle: SandboxHandle,
    files: Array<{ path: string; content: Buffer }>,
  ): Promise<void> {
    for (const file of files) {
      await writeMarcoFile(handle, file.path, file.content);
    }
  }

  async function hydrateSecrets(
    handle: SandboxHandle,
    secrets: Array<{ name: string; value: Buffer }>,
  ): Promise<void> {
    // Always wipe first — even an empty array clears stale rotated/deleted
    // entries (contract semantics, parity with fly.ts).
    await wipeSecretsDir(handle);
    for (const { name, value } of secrets) {
      await writeSecretFile(handle, name, value);
    }
  }

  // Internal helpers (writeMarcoFile/writeSecretFile/wipeSecretsDir) are used
  // only within the bulk-hydration methods; they are NOT part of the public
  // interface. The intermediate binding lets TypeScript validate the required
  // surface while permitting the private helpers on the concrete object
  // (same pattern as fly.ts).
  const impl = {
    ensure,
    stop,
    destroy,
    exec,
    readWorkspaceFile,
    writeWorkspaceFile,
    deleteWorkspaceFile,
    listWorkspaceFiles,
    writeMarcoFile,
    readMarcoFile,
    listMarcoFiles,
    writeSecretFile,
    wipeSecretsDir,
    hydrateAgentFiles,
    hydrateSecrets,
  };
  return impl;
}

// Tiny shell quoting helper — wraps in single quotes, escapes existing single
// quotes. Sufficient for the deterministic strings we generate; not a
// substitute for proper argv passing. (Same as fly.ts.)
function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}
