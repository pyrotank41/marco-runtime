// Public API for marco-runtime.
//
// Three things consumers import:
//   - createAgent: the factory
//   - The interfaces (StorageAdapter, PersistenceAdapter, Sandbox/AgentImage/AgentWorkspace, AgentDefinition)
//   - Concrete sandbox providers (currently just the Fly one)
//
// We re-export marco-agent's tool helper + types so consumers don't need a
// second package import for the common stuff.

export { createAgent, type CreateAgentOptions, type CreatedAgent, type ToolCallInfo, type CompactionOptions } from "./agent.js";

export {
  RUNTIME_SYSTEM_PROMPT,
  buildSystemPrompt,
} from "./system-prompt.js";

export {
  WORKSPACE_INSTRUCTIONS_FILENAMES,
  MEMORY_INDEX,
  SKILLS_DIR,
  loadWorkspaceInstructions,
  loadMemoryIndex,
  listSkillNames,
  loadSkill,
  type LoadedSkill,
} from "./workspace/documents.js";

export {
  listSubagents,
  loadSubagent,
  createTaskTool,
  type SubagentDefinition,
  type SubagentFrontmatter,
} from "./tools/task.js";

export {
  type StorageAdapter,
  type StorageEntry,
  type PersistenceAdapter,
  type ConversationState,
  type ArchiveEntry,
  // Sandbox interfaces — three role-shaped contracts (ADR-0002 / issue #147).
  // Consumers use the narrowed interfaces; the old combined SandboxProvider
  // alias is no longer exported.
  type Sandbox,
  type AgentImage,
  type AgentWorkspace,
  type SandboxHandle,
  type ExecOptions,
  type ExecResult,
  type AgentDefinition,
  type WorkspaceInstructionsFilename,
  type WorkspaceStarterFile,
  type RuntimeContext,
  type WorkspaceEntry,
  type ListWorkspaceOptions,
  type SearchProvider,
  type SearchResult,
  type SearchResponse,
  type SearchOptions,
  type FetchOptions,
  type FetchResult,
  type ToolBuildContext,
  type ToolPack,
} from "./types.js";

export {
  createTavilySearchProvider,
  type TavilySearchProviderOptions,
} from "./providers/tavily.js";

export { createSearchTools } from "./tools/search.js";

export { seedWorkspaceIfNeeded } from "./workspace/seed.js";

export {
  hydrateSecretsDir,
  type ResolvedSecret,
  type HydrateSecretsResult,
} from "./workspace/secrets.js";

// Sandbox providers — also exported via per-provider subpaths for tree-shaking.
//   - Docker: the batteries-included default + local-dev sandbox (ADR-0004).
// The Fly vendor-cloud provider now lives in the consumer app (service/lib/sandbox/fly.ts);
// the engine ships only contract types + the Docker reference provider.
export { createDockerSandboxProvider, type DockerProviderConfig } from "./sandbox/docker.js";

// Convenience re-exports from marco-agent so consumers can build extra
// tools without a second package import.
export {
  toolFromZod,
  z,
  type Tool,
  type ModelProvider,
  type Message,
  type AskResult,
  type StreamEvent,
  type AgentPrompt,
  type UserMessageContentPart,
  AnthropicProvider,
  OpenAICompatibleProvider,
  normalizePrompt,
  fromMcpServer,
  defaultAnthropicPricing,
  type PricingFunction,
  type Hooks,
  type Usage,
  type CostUsage,
  type TurnUsage,
  type CompactionConfig,
  type CompactionRecord,
  type CompactionSummaryMeta,
  DEFAULT_SUMMARY_PROMPT,
  isCompactionSummary,
} from "marco-agent";
