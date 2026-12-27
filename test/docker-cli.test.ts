// The Docker provider's handling of its CLI child process. No Docker needed:
// the real-container behaviour is covered by test/sandbox (npm run test:docker).
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof import("node:child_process")>()), spawn }));
import { createDockerSandboxProvider } from "../src/sandbox/docker.js";

const handle = { id: "box", workspaceMountPath: "/w" } as Parameters<ReturnType<typeof createDockerSandboxProvider>["exec"]>[0];

/** What Node returns when the process has no file descriptors left: no pipes, `error` only, never `close`. */
function outOfDescriptors() {
  const child = Object.assign(new EventEmitter(), { stdout: undefined, stderr: undefined, kill: vi.fn(() => false) });
  process.nextTick(() => child.emit("error", Object.assign(new Error("spawn docker EMFILE"), { code: "EMFILE" })));
  return child;
}

beforeEach(() => {
  spawn.mockReset();
});

describe("docker CLI process", () => {
  it("reports a spawn failure without pipes and releases its timer and abort listener", async () => {
    spawn.mockImplementation(outOfDescriptors);
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const abort = new AbortController();
    const remove = vi.spyOn(abort.signal, "removeEventListener");
    const result = await createDockerSandboxProvider({}).exec(handle, "true", { signal: abort.signal, timeoutMs: 60_000 });
    expect(result).toMatchObject({ ok: false, exitCode: null });
    expect(result.stderr).toContain("EMFILE");
    expect(clear).toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    clear.mockRestore();
  });

  it("does not spawn or signal anything for a wait that is already cancelled", async () => {
    const result = await createDockerSandboxProvider({}).exec(handle, "true", { signal: AbortSignal.abort() });
    expect(spawn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, exitCode: null });
  });
});
