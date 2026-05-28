// test/system-prompt.test.ts
import { describe, it, expect } from "vitest";
import { buildSystemPrompt, RUNTIME_SYSTEM_PROMPT } from "../src/system-prompt";
import { loadAgentInstructions } from "../src/workspace/documents";
import type { SandboxHandle, AgentImage } from "../src/types";

const baseOpts = {
  displayName: "Test Agent",
  publishedSystemPromptFragment: "",
  runtimePromptOverride: null,
  workspaceInstructions: null,
  workspaceInstructionsFilename: "CLAUDE.md",
  memoryIndex: null,
  skillNames: [] as string[],
};

describe("buildSystemPrompt — four-layer model", () => {
  it("layer 1 is RUNTIME_SYSTEM_PROMPT by default", () => {
    const out = buildSystemPrompt({ ...baseOpts });
    // RUNTIME_SYSTEM_PROMPT appears, preceded only by the identity block.
    expect(out).toContain(RUNTIME_SYSTEM_PROMPT);
  });

  it("layer 2 (published fragment) appears between runtime prompt and workspace instructions", () => {
    const out = buildSystemPrompt({
      ...baseOpts,
      publishedSystemPromptFragment: "AGENT_FRAGMENT_MARKER",
      workspaceInstructions: "WORKSPACE_MARKER",
    });
    const runtimeEnd = out.indexOf(RUNTIME_SYSTEM_PROMPT) + RUNTIME_SYSTEM_PROMPT.length;
    const fragmentIdx = out.indexOf("AGENT_FRAGMENT_MARKER");
    const workspaceIdx = out.indexOf("WORKSPACE_MARKER");
    expect(runtimeEnd).toBeLessThan(fragmentIdx);
    expect(fragmentIdx).toBeLessThan(workspaceIdx);
  });

  it("empty published fragment does not introduce a stray section", () => {
    const out = buildSystemPrompt({ ...baseOpts });
    // No empty "# Agent" section header.
    expect(out).not.toMatch(/# Agent definition[^\n]*\n\n*$/);
    // Output ends with the runtime prompt verbatim (identity is prepended).
    expect(out.trimEnd().endsWith(RUNTIME_SYSTEM_PROMPT.trim())).toBe(true);
  });

  it("runtimePromptOverride replaces RUNTIME_SYSTEM_PROMPT entirely", () => {
    const out = buildSystemPrompt({
      ...baseOpts,
      publishedSystemPromptFragment: "FRAGMENT",
      runtimePromptOverride: "OVERRIDE_PROMPT",
    });
    expect(out).not.toContain(RUNTIME_SYSTEM_PROMPT);
    expect(out).toContain("OVERRIDE_PROMPT");
    expect(out).toContain("FRAGMENT");
  });

  it("memory index and skills still appear after layers 1-3", () => {
    const out = buildSystemPrompt({
      ...baseOpts,
      publishedSystemPromptFragment: "FRAG",
      workspaceInstructions: "WS",
      memoryIndex: "- some/entry.md",
      skillNames: ["review-pr"],
    });
    const fragIdx = out.indexOf("FRAG");
    const wsIdx = out.indexOf("WS");
    const memIdx = out.indexOf("# Workspace memory index");
    const skillIdx = out.indexOf("# Skills available");
    expect(fragIdx).toBeLessThan(wsIdx);
    expect(wsIdx).toBeLessThan(memIdx);
    expect(memIdx).toBeLessThan(skillIdx);
    expect(out).toContain("- some/entry.md");
    expect(out).toContain("review-pr");
  });

  it("displayName appears in the assembled prompt", () => {
    const out = buildSystemPrompt({ ...baseOpts, displayName: "Paper Summary" });
    expect(out).toContain("# Identity");
    expect(out).toContain("Your name is Paper Summary");
    // Identity must come first — before everything else, including the
    // runtime prompt body.
    const identityIdx = out.indexOf("# Identity");
    const runtimeIdx = out.indexOf(RUNTIME_SYSTEM_PROMPT);
    expect(identityIdx).toBeLessThan(runtimeIdx);
  });
});

// End-to-end: the agent's published instructions (Layer 2) live in
// /.marco/AGENTS.md (canonical filename per ADR-0002; CLAUDE.md is a legacy
// alias only). Migration 0019 moved all instruction content into AGENTS.md
// and removed any CLAUDE.md entry. This test wires the real
// `loadAgentInstructions` reader through `buildSystemPrompt` to assert the
// content actually lands in the assembled prompt. It FAILS if the reader
// looks at /.marco/CLAUDE.md (regression #136 — Layer 2 silently empty since
// 0019) and PASSES once it reads /.marco/AGENTS.md.
describe("agent instructions (Layer 2) reach the system prompt end-to-end", () => {
  // Provider whose /.marco/ only contains AGENTS.md — exactly the on-disk
  // shape migration 0019 produces. readMarcoFile takes paths relative to
  // /.marco/.
  function marcoProvider(files: Record<string, string>): AgentImage {
    const provider: Partial<AgentImage> = {
      async readMarcoFile(_handle: SandboxHandle, path: string) {
        const content = files[path];
        return content === undefined ? null : Buffer.from(content, "utf8");
      },
    };
    return provider as AgentImage;
  }

  it("AGENTS.md content from /.marco/ appears in the assembled prompt", async () => {
    const provider = marcoProvider({ "AGENTS.md": "AGENT_AGENTS_MD_MARKER" });
    const agentInstructions = await loadAgentInstructions(provider, {} as SandboxHandle);

    // The reader must find the AGENTS.md content (would be null if it read
    // the legacy /.marco/CLAUDE.md path).
    expect(agentInstructions).toBe("AGENT_AGENTS_MD_MARKER");

    const out = buildSystemPrompt({ ...baseOpts, agentInstructions });
    // End-to-end: the published instructions land in Layer 2 of the prompt.
    expect(out).toContain("AGENT_AGENTS_MD_MARKER");
    expect(out).toContain("from /.marco/AGENTS.md");
  });

  it("does not read the legacy /.marco/CLAUDE.md path", async () => {
    // Only a legacy CLAUDE.md is present (no AGENTS.md). After 0019 this
    // shape shouldn't exist, but it pins the contract: the reader targets
    // AGENTS.md, so a stray CLAUDE.md must NOT be picked up.
    const provider = marcoProvider({ "CLAUDE.md": "LEGACY_CLAUDE_MD_MARKER" });
    const agentInstructions = await loadAgentInstructions(provider, {} as SandboxHandle);
    expect(agentInstructions).toBeNull();
  });
});

// MCP connection awareness — the agent should be able to SAY it's connected
// to an MCP server, not just silently use the tools. The runtime is
// origin-blind about extraTools, so the service layer passes a resolved
// server→tools summary in; buildSystemPrompt renders it as a prompt block.
describe("buildSystemPrompt — connected MCP servers block", () => {
  it("renders a Connected MCP servers section listing each server and its tools", () => {
    const out = buildSystemPrompt({
      ...baseOpts,
      connectedMcpServers: [{ name: "erp-mcp", toolNames: ["getQuote", "getCustomer", "Get_stock"] }],
    });
    expect(out).toContain("# Connected MCP servers");
    expect(out).toContain("erp-mcp");
    expect(out).toContain("getQuote");
    expect(out).toContain("getCustomer");
    expect(out).toContain("Get_stock");
  });

  it("omits the section entirely when no MCP servers are connected", () => {
    const noneUndefined = buildSystemPrompt({ ...baseOpts });
    const noneEmpty = buildSystemPrompt({ ...baseOpts, connectedMcpServers: [] });
    expect(noneUndefined).not.toContain("# Connected MCP servers");
    expect(noneEmpty).not.toContain("# Connected MCP servers");
  });

  it("lists every connected server when more than one is present", () => {
    const out = buildSystemPrompt({
      ...baseOpts,
      connectedMcpServers: [
        { name: "erp-mcp", toolNames: ["getQuote"] },
        { name: "crm-mcp", toolNames: ["findContact", "logCall"] },
      ],
    });
    expect(out).toContain("erp-mcp");
    expect(out).toContain("crm-mcp");
    expect(out).toContain("findContact");
    expect(out).toContain("logCall");
  });
});
