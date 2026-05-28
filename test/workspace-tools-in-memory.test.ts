// Proves the two-adapter seam: workspace tool factories accept AgentWorkspace
// (the narrowed interface), so they can be tested with InMemoryWorkspace
// (no Docker/Fly) or wired against the real Fly impl in production.
//
// These tests confirm that createWorkspaceTools (read_file, write_file,
// list_dir, delete_file) round-trip correctly against the in-memory adapter.

import { describe, it, expect } from "vitest";
import { createWorkspaceTools } from "../src/tools/workspace";
import { InMemoryWorkspace, STUB_HANDLE } from "./helpers/in-memory-workspace";

function makeCtx() {
  return { abortSignal: undefined } as unknown as { abortSignal: AbortSignal | undefined };
}

describe("createWorkspaceTools with InMemoryWorkspace (two-adapter seam)", () => {
  it("read_file returns seeded content", async () => {
    const ws = new InMemoryWorkspace();
    ws.seed("AGENTS.md", "# Hello from test");
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const readFile = tools.find((t) => t.name === "read_file")!;
    const result = JSON.parse(await readFile.handler({ path: "AGENTS.md" }, makeCtx()));
    expect(result.ok).toBe(true);
    expect(result.content).toBe("# Hello from test");
  });

  it("read_file returns not-found for missing file", async () => {
    const ws = new InMemoryWorkspace();
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const readFile = tools.find((t) => t.name === "read_file")!;
    const result = JSON.parse(await readFile.handler({ path: "missing.md" }, makeCtx()));
    expect(result.ok).toBe(false);
  });

  it("write_file then read_file round-trips", async () => {
    const ws = new InMemoryWorkspace();
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const writeFile = tools.find((t) => t.name === "write_file")!;
    const readFile = tools.find((t) => t.name === "read_file")!;

    const writeResult = JSON.parse(
      await writeFile.handler({ path: "notes.md", content: "some notes" }, makeCtx()),
    );
    expect(writeResult.ok).toBe(true);

    const readResult = JSON.parse(await readFile.handler({ path: "notes.md" }, makeCtx()));
    expect(readResult.ok).toBe(true);
    expect(readResult.content).toBe("some notes");
  });

  it("list_dir returns seeded files at root", async () => {
    const ws = new InMemoryWorkspace();
    ws.seed("a.md", "a");
    ws.seed("b.md", "b");
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const listDir = tools.find((t) => t.name === "list_dir")!;
    const result = JSON.parse(await listDir.handler({ path: "" }, makeCtx()));
    expect(result.ok).toBe(true);
    const names = result.entries.map((e: { name: string }) => e.name);
    expect(names).toContain("a.md");
    expect(names).toContain("b.md");
  });

  it("delete_file removes the file", async () => {
    const ws = new InMemoryWorkspace();
    ws.seed("temp.md", "temporary");
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const deleteFile = tools.find((t) => t.name === "delete_file")!;
    const readFile = tools.find((t) => t.name === "read_file")!;

    const delResult = JSON.parse(await deleteFile.handler({ path: "temp.md" }, makeCtx()));
    expect(delResult.ok).toBe(true);

    const readResult = JSON.parse(await readFile.handler({ path: "temp.md" }, makeCtx()));
    expect(readResult.ok).toBe(false);
  });

  it("read_file rejects path-traversal attempts", async () => {
    const ws = new InMemoryWorkspace();
    const tools = createWorkspaceTools({ provider: ws, ensure: async () => STUB_HANDLE });
    const readFile = tools.find((t) => t.name === "read_file")!;
    const result = JSON.parse(await readFile.handler({ path: "../../../etc/passwd" }, makeCtx()));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/invalid path/);
  });
});
