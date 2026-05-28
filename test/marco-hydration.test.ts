import { describe, it, expect } from "vitest";
import { hydrateMarcoDir } from "../src/workspace/marco";
import type { SandboxHandle, AgentDefinition } from "../src/types";
import { InMemoryAgentImage, STUB_HANDLE } from "./helpers/in-memory-workspace";

const baseAgent: AgentDefinition = {
  id: "test-agent",
  displayName: "Test Agent",
  workspaceInstructionsFilename: "CLAUDE.md",
  workspaceInstructionsSeed: "",
  workspaceStarterFiles: [],
  defaultModelId: "claude-test",
  budget: { maxModelCallsPerTurn: 1, maxCostUsdPerTurn: 0.01 },
  publishedSystemPromptFragment: "",
};

describe("hydrateMarcoDir", () => {
  it("writes agent.md with the published fragment", async () => {
    const img = new InMemoryAgentImage();
    await hydrateMarcoDir({
      provider: img,
      handle: STUB_HANDLE,
      agent: { ...baseAgent, publishedSystemPromptFragment: "Hello world fragment" },
    });
    expect(img.readMarcoText("agent.md")).toBe("Hello world fragment");
  });

  it("writes empty agent.md for empty fragment (still establishes the file)", async () => {
    const img = new InMemoryAgentImage();
    await hydrateMarcoDir({ provider: img, handle: STUB_HANDLE, agent: baseAgent });
    expect(img.readMarcoText("agent.md")).toBe("");
  });

  it("never writes outside /.marco/ via path-traversal", async () => {
    const img = new InMemoryAgentImage();
    await hydrateMarcoDir({ provider: img, handle: STUB_HANDLE, agent: baseAgent });
    // Only "agent.md" should be written for a base agent with no marcoFiles.
    expect(img.marcoFilePaths()).toEqual(["agent.md"]);
  });

  it("writes skills marco_files to /.marco/ ONLY — no /workspace/ mirror (#141, ADR-0002)", async () => {
    const img = new InMemoryAgentImage();
    await hydrateMarcoDir({
      provider: img,
      handle: STUB_HANDLE,
      agent: {
        ...baseAgent,
        marcoFiles: [
          { path: "skills/example/SKILL.md", content: "example body" },
        ],
      },
    });
    // The skill lands in /.marco/ (alongside the always-written agent.md).
    expect(img.marcoFilePaths()).toContain("skills/example/SKILL.md");
    expect(img.readMarcoText("skills/example/SKILL.md")).toBe("example body");
  });

  it("skips files with invalid paths (leading slash, .., empty)", async () => {
    const img = new InMemoryAgentImage();
    await hydrateMarcoDir({
      provider: img,
      handle: STUB_HANDLE,
      agent: {
        ...baseAgent,
        marcoFiles: [
          { path: "/absolute/bad.md", content: "bad" },
          { path: "../traversal.md", content: "bad" },
          { path: "", content: "bad" },
          { path: "good.md", content: "good content" },
        ],
      },
    });
    // Only "agent.md" and the one valid file should be written.
    expect(img.marcoFilePaths().sort()).toEqual(["agent.md", "good.md"].sort());
    expect(img.readMarcoText("good.md")).toBe("good content");
  });

  it("uses bulk hydrateAgentFiles — all files land in a single call", async () => {
    // Verify the new bulk path: hydrateMarcoDir now calls hydrateAgentFiles once.
    // We can verify this by counting calls on a spy-able subclass.
    let callCount = 0;
    class CountingAgentImage extends InMemoryAgentImage {
      override async hydrateAgentFiles(
        handle: SandboxHandle,
        files: Array<{ path: string; content: Buffer }>,
      ): Promise<void> {
        callCount++;
        return super.hydrateAgentFiles(handle, files);
      }
    }
    const img = new CountingAgentImage();
    await hydrateMarcoDir({
      provider: img,
      handle: STUB_HANDLE,
      agent: {
        ...baseAgent,
        publishedSystemPromptFragment: "fragment",
        marcoFiles: [
          { path: "memory/MEMORY.md", content: "mem" },
          { path: "AGENTS.md", content: "agents" },
        ],
      },
    });
    // Exactly one bulk call regardless of how many files there are.
    expect(callCount).toBe(1);
    // All three files (agent.md + 2 marco_files) were written.
    expect(img.marcoFilePaths().sort()).toEqual(["AGENTS.md", "agent.md", "memory/MEMORY.md"].sort());
  });
});
