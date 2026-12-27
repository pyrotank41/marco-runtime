// Full contract suite for the Docker reference provider, exercised against a
// REAL local Docker daemon. We assert external/observable behavior through the
// three contract interfaces (Sandbox + AgentImage + AgentWorkspace) — never
// private helpers, never docker-client internals beyond `docker info`/cleanup.
//
// Image: debian:bookworm-slim — the same base as the bundled sandbox image
// (GNU findutils for `find -printf`, coreutils `base64`, `apt`). Keeps the
// suite fast while exercising the real listing/IO format the provider relies
// on.
//
// Skips cleanly when Docker is unavailable so CI on a Docker-less runner is
// green; ubuntu-latest ships Docker, so it runs there for real.

import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDockerSandboxProvider } from "../../src/sandbox/docker.js";
import type { SandboxHandle } from "../../src/types.js";

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const DOCKER_OK = dockerAvailable();
const TEST_IMAGE = process.env.MARCO_DOCKER_TEST_IMAGE ?? "debian:bookworm-slim";
// Unique per-run prefix so parallel runs / leftover state never collide, and
// so afterAll cleanup can target exactly this run's containers + volumes.
const PREFIX = `mrtest-${Date.now().toString(36)}`;

// Pre-pull the image so first ensure() doesn't eat the pull time inside a test.
function ensureImage(): void {
  try {
    execFileSync("docker", ["image", "inspect", TEST_IMAGE], { stdio: "ignore" });
  } catch {
    execFileSync("docker", ["pull", TEST_IMAGE], { stdio: "inherit" });
  }
}

function cleanup(): void {
  // Remove every container + volume this run created (best-effort).
  try {
    const ids = execFileSync("docker", [
      "ps", "-aq", "--filter", `name=${PREFIX}-`,
    ], { encoding: "utf8" }).trim();
    if (ids) execFileSync("docker", ["rm", "-f", ...ids.split("\n")], { stdio: "ignore" });
  } catch { /* best-effort */ }
  try {
    const vols = execFileSync("docker", [
      "volume", "ls", "-q", "--filter", `name=${PREFIX}-`,
    ], { encoding: "utf8" }).trim();
    if (vols) execFileSync("docker", ["volume", "rm", "-f", ...vols.split("\n")], { stdio: "ignore" });
  } catch { /* best-effort */ }
}

describe.skipIf(!DOCKER_OK)("createDockerSandboxProvider (real Docker)", () => {
  const provider = createDockerSandboxProvider({ image: TEST_IMAGE, namePrefix: PREFIX });

  beforeAll(() => {
    if (DOCKER_OK) ensureImage();
  }, 120_000);

  afterAll(() => {
    if (DOCKER_OK) cleanup();
  });

  // ─── Sandbox: ensure idempotency + restart-if-stopped ──────────────────

  describe("ensure", () => {
    it("returns a handle whose id is the container id and mount is /workspace", async () => {
      const h = await provider.ensure({ workspaceId: "u-ensure", agentId: "agent" });
      expect(h.workspaceMountPath).toBe("/workspace");
      expect(h.id).toMatch(/^[0-9a-f]{64}$/); // full docker container id
    });

    it("is idempotent — repeated calls return the SAME container", async () => {
      const first = await provider.ensure({ workspaceId: "u-idem", agentId: "agent" });
      const second = await provider.ensure({ workspaceId: "u-idem", agentId: "agent" });
      expect(second.id).toBe(first.id);
    });

    it("restarts a stopped container on the next ensure() (same id)", async () => {
      const h1 = await provider.ensure({ workspaceId: "u-restart", agentId: "agent" });
      await provider.stop(h1);
      const h2 = await provider.ensure({ workspaceId: "u-restart", agentId: "agent" });
      expect(h2.id).toBe(h1.id);
      // And it's actually running again — a trivial exec succeeds.
      const r = await provider.exec(h2, "echo alive");
      expect(r.ok).toBe(true);
      expect(r.stdout.trim()).toBe("alive");
    });

    // ─── workspaceId-based naming (new keying contract) ─────────────────

    it("names the container <namePrefix>-<workspaceId> (lowercased)", async () => {
      // Use a fixed UUID-shaped workspaceId so the name is predictable.
      const workspaceId = "550e8400-e29b-41d4-a716-446655440000";
      const expectedName = `${PREFIX}-${workspaceId}`.slice(0, 60).toLowerCase();
      const h = await provider.ensure({ workspaceId, agentId: "agent-x" });
      // Confirm the running container has the expected name.
      const nameRes = execFileSync("docker", [
        "inspect", "-f", "{{.Name}}", h.id,
      ], { encoding: "utf8" }).trim();
      // Docker prefixes the name with "/".
      expect(nameRes).toBe(`/${expectedName}`);
    });
  });

  // ─── Sandbox: destroy ───────────────────────────────────────────────────

  describe("destroy", () => {
    it("removes the container and is idempotent (second call does not throw)", async () => {
      const workspaceId = "aaaabbbb-cccc-dddd-eeee-ffffaaaabbbb";
      const h = await provider.ensure({ workspaceId, agentId: "agent-destroy" });

      // Confirm the container exists before destroy.
      const stateBefore = execFileSync("docker", [
        "inspect", "-f", "{{.State.Status}}", h.id,
      ], { encoding: "utf8" }).trim();
      expect(stateBefore).toBe("running");

      // First call: actually removes it.
      await provider.destroy(h);

      // Confirm the container is gone.
      const inspectAfter = (() => {
        try {
          execFileSync("docker", ["inspect", h.id], { stdio: "ignore" });
          return "exists";
        } catch {
          return "gone";
        }
      })();
      expect(inspectAfter).toBe("gone");

      // Second call: must not throw (idempotent).
      await expect(provider.destroy(h)).resolves.toBeUndefined();
    });
  });

  // ─── persist_rootfs PARITY — the heart of this slice ───────────────────

  it("persist_rootfs parity: installed package + /workspace file BOTH survive stop→ensure", async () => {
    const key = { workspaceId: "u-persist", agentId: "agent" };
    const h = await provider.ensure(key);

    // (1) Install a real package onto the writable ROOTFS layer (outside the
    // volume). `hello` is tiny (~50KB) and prints a known string.
    const install = await provider.exec(
      h,
      "apt-get update -qq && apt-get install -y -qq --no-install-recommends hello",
      { timeoutMs: 300_000 },
    );
    expect(install.ok).toBe(true);
    const before = await provider.exec(h, "hello");
    expect(before.ok).toBe(true);
    expect(before.stdout).toContain("Hello, world!");

    // (2) Write a file to the /workspace volume.
    await provider.writeWorkspaceFile(h, "persist.txt", Buffer.from("durable"));

    // (3) Stop, then ensure again (restart the SAME container).
    await provider.stop(h);
    const h2 = await provider.ensure(key);
    expect(h2.id).toBe(h.id);

    // (4a) The installed package survived the writable-layer persistence.
    const after = await provider.exec(h2, "hello");
    expect(after.ok).toBe(true);
    expect(after.stdout).toContain("Hello, world!");

    // (4b) The workspace file survived the named volume.
    const file = await provider.readWorkspaceFile(h2, "persist.txt");
    expect(file).not.toBeNull();
    expect(Buffer.from(file!).toString("utf8")).toBe("durable");
  }, 360_000);

  // ─── exec: cwd / env / timeout / truncation / cancel ───────────────────

  describe("exec", () => {
    let h: SandboxHandle;
    beforeAll(async () => {
      if (DOCKER_OK) h = await provider.ensure({ workspaceId: "u-exec", agentId: "agent" });
    }, 60_000);

    it("runs in /workspace by default and honors cwd", async () => {
      const def = await provider.exec(h, "pwd");
      expect(def.stdout.trim()).toBe("/workspace");
      const cwd = await provider.exec(h, "pwd", { cwd: "/tmp" });
      expect(cwd.stdout.trim()).toBe("/tmp");
    });

    it("passes env vars through", async () => {
      const r = await provider.exec(h, "echo \"$MR_FOO\"", { env: { MR_FOO: "barbaz" } });
      expect(r.stdout.trim()).toBe("barbaz");
    });

    it("reports non-zero exit codes (ok=false)", async () => {
      const r = await provider.exec(h, "exit 7");
      expect(r.ok).toBe(false);
      expect(r.exitCode).toBe(7);
    });

    it("times out and flags timedOut without throwing", async () => {
      const r = await provider.exec(h, "sleep 10", { timeoutMs: 1_000 });
      expect(r.ok).toBe(false);
      expect(r.timedOut).toBe(true);
    }, 20_000);

    it("truncates stdout to maxOutputBytes and flags truncated", async () => {
      // Emit ~2KB; cap at 100 bytes.
      const r = await provider.exec(h, "head -c 2000 /dev/zero | tr '\\0' 'x'", {
        maxOutputBytes: 100,
      });
      expect(r.stdout.length).toBe(100);
      expect(r.truncated).toBe(true);
    });

    it("drains both pipes past the retained prefix and preserves the exit status", async () => {
      const r = await provider.exec(h,
        "printf '記録🙂'; head -c 1048576 /dev/zero; " +
        "printf '警告🙂' >&2; head -c 1048576 /dev/zero >&2; exit 7",
        { maxOutputBytes: 4 },
      );
      expect(r).toMatchObject({
        ok: false, exitCode: 7, stdout: "記録🙂", stderr: "警告🙂", truncated: true,
      });
    });

    it("flags only output beyond the cap, including a zero cap", async () => {
      const exact = await provider.exec(h, "printf '記録'", { maxOutputBytes: 2 });
      expect(exact).toMatchObject({ ok: true, stdout: "記録", truncated: false });
      const zero = await provider.exec(h, "echo warning >&2", { maxOutputBytes: 0 });
      expect(zero).toMatchObject({ ok: true, stdout: "", stderr: "", truncated: true });
    });

    it("cancels the wait when the AbortSignal fires", async () => {
      const ac = new AbortController();
      const p = provider.exec(h, "sleep 10", { signal: ac.signal, timeoutMs: 30_000 });
      setTimeout(() => ac.abort(), 200);
      const r = await p;
      expect(r.ok).toBe(false);
      // The wait was cancelled; not flagged as a timeout.
      expect(r.timedOut).toBeUndefined();
    }, 20_000);
  });

  // ─── /workspace/ list/read/write/delete round-trips ────────────────────

  describe("workspace CRUD", () => {
    let h: SandboxHandle;
    beforeAll(async () => {
      if (DOCKER_OK) h = await provider.ensure({ workspaceId: "u-ws", agentId: "agent" });
    }, 60_000);

    it("write → read round-trips binary-safe", async () => {
      const bytes = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
      await provider.writeWorkspaceFile(h, "bin/data", bytes);
      const got = await provider.readWorkspaceFile(h, "bin/data");
      expect(Buffer.from(got!)).toEqual(bytes);
    });

    it("read returns null for a missing file", async () => {
      const got = await provider.readWorkspaceFile(h, "nope/missing.txt");
      expect(got).toBeNull();
    });

    it("lists immediate children and recurses", async () => {
      await provider.writeWorkspaceFile(h, "list/a.txt", Buffer.from("a"));
      await provider.writeWorkspaceFile(h, "list/sub/b.txt", Buffer.from("b"));
      const immediate = await provider.listWorkspaceFiles(h, { prefix: "list" });
      const immPaths = immediate.map((e) => e.path).sort();
      expect(immPaths).toContain("list/a.txt");
      expect(immPaths).toContain("list/sub");
      expect(immPaths).not.toContain("list/sub/b.txt");

      const recursive = await provider.listWorkspaceFiles(h, { prefix: "list", depth: "recursive" });
      expect(recursive.map((e) => e.path)).toContain("list/sub/b.txt");

      const aEntry = immediate.find((e) => e.path === "list/a.txt");
      expect(aEntry?.kind).toBe("file");
      expect(aEntry?.size).toBe(1);
    });

    it("delete removes the file; re-delete is a no-op", async () => {
      await provider.writeWorkspaceFile(h, "del.txt", Buffer.from("x"));
      await provider.deleteWorkspaceFile(h, "del.txt");
      expect(await provider.readWorkspaceFile(h, "del.txt")).toBeNull();
      // No-op on a missing file (must not throw).
      await expect(provider.deleteWorkspaceFile(h, "del.txt")).resolves.toBeUndefined();
    });
  });

  // ─── /.marco/ hydration + path-safety + list/read round-trips ──────────

  describe("/.marco/ (AgentImage)", () => {
    let h: SandboxHandle;
    beforeAll(async () => {
      if (DOCKER_OK) h = await provider.ensure({ workspaceId: "u-marco", agentId: "agent" });
    }, 60_000);

    it("hydrateAgentFiles writes files; readMarcoFile round-trips", async () => {
      await provider.hydrateAgentFiles(h, [
        { path: "agent.md", content: Buffer.from("fragment") },
        { path: "skills/x/SKILL.md", content: Buffer.from("skill body") },
      ]);
      expect(Buffer.from((await provider.readMarcoFile(h, "agent.md"))!).toString()).toBe("fragment");
      expect(Buffer.from((await provider.readMarcoFile(h, "skills/x/SKILL.md"))!).toString()).toBe(
        "skill body",
      );
    });

    it("readMarcoFile returns null for a missing file", async () => {
      expect(await provider.readMarcoFile(h, "ghost.md")).toBeNull();
    });

    it("listMarcoFiles lists rooted at /.marco/ (relative paths)", async () => {
      const recursive = await provider.listMarcoFiles(h, { depth: "recursive" });
      const paths = recursive.map((e) => e.path);
      expect(paths).toContain("agent.md");
      expect(paths).toContain("skills/x/SKILL.md");
    });

    it("rejects leading-slash and .. traversal paths", async () => {
      await expect(
        provider.hydrateAgentFiles(h, [{ path: "/etc/passwd", content: Buffer.from("x") }]),
      ).rejects.toThrow(/must not start with \//);
      await expect(
        provider.hydrateAgentFiles(h, [{ path: "../escape", content: Buffer.from("x") }]),
      ).rejects.toThrow(/must not contain \.\./);
      await expect(provider.readMarcoFile(h, "../../etc/passwd")).rejects.toThrow(/\.\./);
    });
  });

  // ─── /.secrets/ wipe-on-hydrate + name validation ──────────────────────

  describe("/.secrets/ (hydrateSecrets)", () => {
    let h: SandboxHandle;
    beforeAll(async () => {
      if (DOCKER_OK) h = await provider.ensure({ workspaceId: "u-secrets", agentId: "agent" });
    }, 60_000);

    async function lsSecrets(handle: SandboxHandle): Promise<string[]> {
      const r = await provider.exec(handle, "ls -1 /.secrets 2>/dev/null || true");
      return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    }

    it("writes secrets as /.secrets/<NAME>", async () => {
      await provider.hydrateSecrets(h, [
        { name: "API_KEY", value: Buffer.from("sk-123") },
        { name: "DB_URL", value: Buffer.from("postgres://x") },
      ]);
      expect((await lsSecrets(h)).sort()).toEqual(["API_KEY", "DB_URL"]);
      const r = await provider.exec(h, "cat /.secrets/API_KEY");
      expect(r.stdout).toBe("sk-123");
    });

    it("wipes the dir on the next hydrate (stale entries gone)", async () => {
      await provider.hydrateSecrets(h, [{ name: "ONLY_THIS", value: Buffer.from("v") }]);
      expect(await lsSecrets(h)).toEqual(["ONLY_THIS"]);
    });

    it("an EMPTY secrets array still wipes the directory", async () => {
      await provider.hydrateSecrets(h, [{ name: "TO_BE_REMOVED", value: Buffer.from("v") }]);
      expect(await lsSecrets(h)).toContain("TO_BE_REMOVED");
      await provider.hydrateSecrets(h, []);
      expect(await lsSecrets(h)).toEqual([]);
    });

    it("rejects secret names that violate ^[A-Z][A-Z0-9_]{0,62}$", async () => {
      await expect(
        provider.hydrateSecrets(h, [{ name: "lower", value: Buffer.from("x") }]),
      ).rejects.toThrow(/invalid secret name/);
      await expect(
        provider.hydrateSecrets(h, [{ name: "WITH-DASH", value: Buffer.from("x") }]),
      ).rejects.toThrow(/invalid secret name/);
    });

    it("secret files are mode 0400 and the dir is 0700", async () => {
      await provider.hydrateSecrets(h, [{ name: "PERMCHECK", value: Buffer.from("v") }]);
      const fileMode = await provider.exec(h, "stat -c %a /.secrets/PERMCHECK");
      expect(fileMode.stdout.trim()).toBe("400");
      const dirMode = await provider.exec(h, "stat -c %a /.secrets");
      expect(dirMode.stdout.trim()).toBe("700");
    });
  });
});
