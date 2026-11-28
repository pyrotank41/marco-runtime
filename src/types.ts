// Public types for marco-runtime.
//
// Three things consumers care about:
//   1. The shape of an agent definition (what the runtime needs to know)
//   2. The adapter interfaces for the things the runtime delegates outward
//      (storage, persistence, sandbox)
//   3. The handler API for streaming an agent turn over HTTP.
//
// The runtime is product-agnostic. It does NOT know what crystallio is, what
// captures are, or what WorkOS is. Consumers wire those in via adapters.

import type { Tool } from "marco-agent";

// ─────────────────────────────────────────────────────────────────────────
// Re-export sandbox types from the dedicated module.
// WorkspaceEntry and ListWorkspaceOptions live in types/sandbox.ts to avoid
// circular imports (sandbox.ts doesn't import from types.ts).
export type {
  WorkspaceEntry,
  ListWorkspaceOptions,
  ExecOptions,
  ExecResult,
  SandboxHandle,
  Sandbox,
  AgentImage,
  AgentWorkspace,
} from "./types/sandbox.js";

// ─────────────────────────────────────────────────────────────────────────
// StorageAdapter — DEPRECATED.
//
// The runtime now treats the sandbox volume as the source of truth for
// workspace files. Use AgentWorkspace.{read,write,list,delete}WorkspaceFile
// instead. Kept here to avoid breaking imports during the migration; will
// be removed in a follow-up cleanup.

/** @deprecated Use {@link AgentWorkspace} workspace file methods. */
export type StorageEntry = {
  /** workspace-relative path */
  path: string;
  /** file or virtual folder */
  kind: "file" | "dir";
  /** byte size (file only) */
  size: number | null;
  /** ISO-8601, if known */
  updatedAt: string | null;
};

/** @deprecated Use {@link AgentWorkspace} workspace file methods. */
export interface StorageAdapter {
  /** Read a UTF-8 text file. Returns null if not found. */
  readText(workspaceId: string, path: string): Promise<string | null>;
  /** Read raw bytes. Returns null if not found. */
  readBytes(workspaceId: string, path: string): Promise<Uint8Array | null>;
  /** Write UTF-8 text. Overwrites. Creates parent virtual folders implicitly. */
  writeText(workspaceId: string, path: string, content: string): Promise<void>;
  /** Write raw bytes. Overwrites. */
  writeBytes(workspaceId: string, path: string, content: Uint8Array): Promise<void>;
  /** List entries under a path (immediate children). Empty array if path missing. */
  list(workspaceId: string, path: string): Promise<StorageEntry[]>;
  /** Delete a file. No-op if not found. */
  delete(workspaceId: string, path: string): Promise<void>;
}

// WorkspaceEntry and ListWorkspaceOptions are re-exported above from
// ./types/sandbox.ts. They live there to avoid a circular import.

// ─────────────────────────────────────────────────────────────────────────
// PersistenceAdapter — conversation archival.
//
// The runtime emits "persist these messages, this conversation is at this
// state" calls; the adapter writes them somewhere (Supabase, in-memory for
// eval, JSONL on disk for CLI use, etc.).
//
// Two-row model (Paradigm B): a `conversations` row with live_state + a
// `conversation_messages` append-only archive. The runtime treats both as
// opaque to the adapter — it just hands over the data and the adapter
// decides how to store it.

import type { Message, Usage } from "marco-agent";

export type ConversationState = {
  conversationId: string;
  userId: string;
  agentId: string;
  modelId: string;
  source: string;
  startedAt: string;
  lastMessageAt: string;
  liveState: Message[];
  totals: { inputTokens: number; outputTokens: number; modelCalls: number; costUsd: number };
};

export type ArchiveEntry = {
  conversationId: string;
  role: Message["role"];
  content: string | null;
  toolCalls?: unknown;
  toolResults?: unknown;
  reasoning?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  costUsd?: number | null;
  createdAt: string;
};

export interface PersistenceAdapter {
  /** Find latest active conversation for a user × agent. Null if none. */
  getRecent(userId: string, agentId: string): Promise<ConversationState | null>;
  /** Load a specific conversation by id. */
  load(conversationId: string): Promise<ConversationState | null>;
  /** List recent conversations for a user × agent. */
  list(userId: string, agentId: string, limit: number): Promise<ConversationState[]>;
  /** Save a turn: updates live_state, appends archive entries, updates totals. */
  saveTurn(state: ConversationState, newArchive: ArchiveEntry[]): Promise<void>;
}

// SandboxProvider, SandboxHandle, ExecOptions, ExecResult, Sandbox,
// AgentImage, AgentWorkspace are re-exported above from ./types/sandbox.ts.

// ─────────────────────────────────────────────────────────────────────────
// SearchProvider — web search + page fetch for the search tool surface.
//
// Mirrors SandboxProvider's shape: get-or-create per (userId, agentId) is
// optional (search APIs are stateless, so the handle may be a no-op for
// some providers), then a small set of action primitives. The runtime
// ships the interface; concrete providers (Tavily, Brave, Serper, Jina,
// SearXNG) are wired by the consumer.

export type SearchResult = {
  title: string;
  url: string;
  content: string;
  publishedDate?: string;
  score?: number;
};

export type SearchResponse = {
  query: string;
  results: SearchResult[];
  /** Optional consolidated answer if the provider supports it. */
  answer?: string;
};

export type SearchOptions = {
  /** Max results to return. Provider may clamp. */
  maxResults?: number;
  /** Provider-specific search depth — e.g. Tavily 'basic' vs 'advanced'. */
  depth?: "basic" | "advanced";
  /** Restrict to recent results (provider-specific interpretation). */
  recencyDays?: number;
  signal?: AbortSignal;
};

export type FetchOptions = {
  /** Per-fetch timeout in ms. Provider may clamp. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type FetchResult = {
  url: string;
  title?: string;
  /** Page content as clean markdown. */
  content: string;
};

export interface SearchProvider {
  /** Run a search query. Returns ranked results plus optional consolidated answer. */
  search(query: string, opts?: SearchOptions): Promise<SearchResponse>;

  /** Fetch a URL and return clean markdown. Used for follow-up reads when a search result excerpt isn't enough. */
  fetch(url: string, opts?: FetchOptions): Promise<FetchResult>;
}

// ─────────────────────────────────────────────────────────────────────────
// AgentDefinition — what a consumer registers with the runtime.
//
// Each defined agent has its own sandbox image (different pre-installed
// tools), its own system prompt extension, its own MCP wiring, and may pick
// different models. One product can register multiple agents (e.g.
// crystallio second-brain vs. fina marketing research) and the runtime
// keeps them isolated.

/** Filename auto-loaded into the system prompt at conversation start. */
export type WorkspaceInstructionsFilename = "CLAUDE.md" | "AGENTS.md";

/** A file seeded into a fresh workspace at creation time. */
export type WorkspaceStarterFile = {
  /** Workspace-relative path (e.g. `skills/capture/SKILL.md`). No leading slash. */
  path: string;
  /** UTF-8 content. */
  content: string;
};

export type AgentDefinition = {
  /** Stable identifier (e.g. 'crystallio-second-brain'). */
  id: string;
  /**
   * Human-readable name (e.g. 'Marco'). Distinct from `id`, which is the
   * immutable kebab-case slug used in URLs / sandbox keys / `?agent=`
   * params. The runtime injects `displayName` into the system prompt so
   * the agent knows what to call itself when introducing itself.
   */
  displayName: string;
  /**
   * Filename the runtime auto-loads from the workspace and layers into the
   * system prompt. Defaults to 'CLAUDE.md'. Can be 'AGENTS.md' for the
   * vendor-neutral convention. Whichever name is chosen, the runtime reads
   * a single file at that path.
   */
  workspaceInstructionsFilename: WorkspaceInstructionsFilename;
  /**
   * Initial content written to the workspace's instructions file the first
   * time the workspace is created. End-users (or the agent itself) can
   * edit it from there; on subsequent turns the runtime always reads the
   * current file content. The starter content is the *domain layer* —
   * how the agent behaves for this product (capture conventions, project
   * tags, dual-write patterns, etc.).
   */
  workspaceInstructionsSeed: string;
  /**
   * Optional. Additional files seeded into a fresh workspace alongside the
   * instructions file. Use for starter skills (`skills/<name>/SKILL.md`),
   * starter subagents (`agents/<name>/AGENT.md`), starter memory entries,
   * or any other workspace scaffolding the tenant ships by default.
   */
  workspaceStarterFiles?: WorkspaceStarterFile[];
  /**
   * Optional. Extra tools the agent should have access to (beyond the
   * runtime-provided workspace/skills/sandbox tools). Typically MCP-bridged
   * tools — capture_thought, search_thoughts, etc. for crystallio.
   */
  extraTools?: Tool[];
  /**
   * Optional. Resolved MCP connections for this turn — each server's
   * display name and the tool names it contributed. Populated by the
   * service layer (from `buildMcpTools`) and rendered into the
   * "Connected MCP servers" system-prompt block so the agent can report
   * what it's wired to. The runtime is origin-blind about `extraTools`,
   * so this is the only signal that those tools came from MCP. Absent or
   * empty → no block is rendered.
   */
  connectedMcpServers?: Array<{ name: string; toolNames: string[] }>;
  /**
   * Tool name allow-list. If present, only tools whose names match are
   * exposed to the model. Useful for one-shot agents that should call
   * exactly one tool.
   */
  toolFilter?: string[];
  /**
   * Layer 2 — the agent's published behavior fragment. Appended to
   * RUNTIME_SYSTEM_PROMPT (or the override, if set) to form the system
   * prompt the model sees. Empty string means "behave like a stock
   * marco-runtime agent" (the v1-backfill state).
   *
   * Service layer joins agent_definitions.current_version_id and pulls
   * agent_versions.system_prompt_fragment into this field.
   */
  publishedSystemPromptFragment: string;

  /**
   * Layer 3a — files written to /.marco/ on every conversation start.
   * Each entry's `path` is relative to /.marco/. Hydrated each turn
   * from agent_versions.marco_files. Read-only from the agent's
   * perspective. Typically includes CLAUDE.md, memory/MEMORY.md, and
   * memory/<slug>.md entries. Skills under skills/ will join this
   * shape in a follow-up PR.
   *
   * Empty array is fine — that's the historical state for agents
   * that don't publish a /.marco/ payload.
   */
  marcoFiles?: WorkspaceStarterFile[];

  /**
   * Advanced escape hatch — if non-null, replaces RUNTIME_SYSTEM_PROMPT
   * entirely (Layer 1 override). Builders take responsibility for the
   * workspace conventions, sandbox semantics, and stop-loss rules they
   * remove. UI gates this behind a confirm step.
   *
   * Service layer pulls agent_versions.runtime_prompt_override here.
   */
  runtimePromptOverride?: string | null;
  /** Default model id for this agent. */
  defaultModelId: string;
  /** Per-turn budget guards. */
  budget: {
    maxModelCallsPerTurn: number;
    maxCostUsdPerTurn: number;
    maxInputTokensPerTurn?: number;
  };
};

// ─────────────────────────────────────────────────────────────────────────
// Runtime context — per-call state passed through the agent loop.

export type RuntimeContext = {
  agentId: string;
  userId: string;
  workspaceId: string;
  conversationId: string | null;
  modelId: string;
  source: string;
  /**
   * Optional per-turn volatile context, e.g. `Current time: ...`. Shown to
   * the model on every model call of this turn (tool-loop steps included),
   * byte-identical within the turn, placed AFTER the system prompt and the
   * conversation history so it never invalidates the provider prefix cache.
   * Never persisted: it is not in the returned messages, so it is not
   * replayed into later turns. Sent as a trailing `user` message wrapped in
   * `<turn-context>` tags (works for Anthropic and OpenAI-compatible
   * providers alike). Absent or empty = requests are unchanged.
   */
  turnContext?: string;
};

// ─────────────────────────────────────────────────────────────────────────
// ToolPack — versioned, named bundle of extra tools.
//
// A ToolPack is the unit of tool versioning for a turn surface. Every
// turn route selects one pack (corePack / studioPack / builderPack) and
// runTurn records {packId, packVersion} on the conversations row so
// historical conversations can be reproduced as the tool catalog evolves.
//
// ToolBuildContext carries exactly what the three built-in packs need
// today. It intentionally matches the fields already threaded through the
// TurnRequest so no new coupling is introduced. The full per-factory split
// (issue #148) will expand this shape if needed.

export type ToolBuildContext = {
  /** The WorkOS user id (actor). Used by tool factories needing user scope. */
  actorUserId: string;
  /** Workspace the turn runs against. */
  workspaceId: string;
  /** Stable agent identifier (kebab-case slug). */
  agentId: string;
  /** The Marco conversation id for this turn. */
  marcoConversationId: string;
  /**
   * The narrowed sandbox view for tool factories. Packs use ensure() +
   * readMarcoFile() (studioPack, builderPack), so Sandbox + AgentImage
   * is the minimum required. The Fly impl satisfies all three interfaces;
   * casting the full provider to this intersection is safe.
   */
  sandboxProvider: import("./types/sandbox.js").Sandbox & import("./types/sandbox.js").AgentImage;
  /**
   * Tenant id. Required by the builder pack (Marco's tool catalog scopes
   * agent mutations to the operator's tenant). Optional for core/studio packs
   * that don't do tenant-scoped DB mutations.
   */
  tenantId?: string;
};

export type ToolPack = {
  /** Stable identifier: 'core' | 'studio' | 'builder' | 'test'. */
  id: string;
  /**
   * Monotonically increasing version number. Increment when the tool
   * catalog changes so new turns record the new version while historical
   * conversations retain the old one for reproducibility.
   */
  version: number;
  /**
   * Produce the extra tools for this pack. Called once per turn by runTurn
   * immediately before createAgent. The output is merged into the agent's
   * extraTools alongside any tools already on AgentDefinition.extraTools.
   */
  build(ctx: ToolBuildContext): Tool[];
};
