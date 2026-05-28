# marco-runtime

An opinionated agent runtime built on [marco-agent](https://github.com/pyrotank41/marco-agent). The third layer of the marco family:

```
marco-harness   ← provider layer (Anthropic, OpenAI-compat)
marco-agent     ← composable agent wrapper (model + tools + budget + history)
marco-runtime   ← agent runtime: workspace, skills, persistent sandbox,
                  system prompt assembly, streaming HTTP handler
```

MIT licensed.

## What it gives you

- **Workspace tools** — `read_file`, `write_file`, `list_dir`, `delete_file` over a pluggable `StorageAdapter`
- **Skills system** — directory-form (`skills/<name>/SKILL.md` plus supporting files) or flat-form (`skills/<name>.md`); `list_skills` + `load_skill` tools
- **Persistent sandbox** — `exec` shell tool over a pluggable sandbox provider; a Docker reference provider ships in the box (`createDockerSandboxProvider`). Installed packages and downloaded binaries persist across turns and conversations via the container's writable layer. Cloud providers (e.g. Fly.io Machines) plug in behind the same interface
- **System prompt assembly** — generic conventions prompt + your domain prompt + AGENTS.md + memory index + skill catalog, layered automatically
- **Pluggable adapters** — storage, persistence, and sandbox each go through interfaces; consumers wire the concrete impls

## What it doesn't do

- No product-specific knowledge (no captures, no library, no UI)
- No second-brain conventions (those live in the consumer's `domainSystemPrompt`)
- No HTTP server (consumers mount the agent however they like — Next.js route, Express, anything)

## Use it

```ts
import {
  createAgent,
  createDockerSandboxProvider,
  OpenAICompatibleProvider,
} from 'marco-runtime';

// Docker reference provider — runs sandboxes as local containers.
// Swap in a cloud provider behind the same interface for production.
const sandbox = createDockerSandboxProvider();

const { agent } = await createAgent({
  agent: {
    id: 'my-agent',
    domainSystemPrompt: `You are a research assistant for ...`,
    defaultModelId: 'deepseek-v4-pro',
    budget: { maxModelCallsPerTurn: 20, maxCostUsdPerTurn: 0.5 },
  },
  context: {
    agentId: 'my-agent',
    userId: 'user-uuid',
    workspaceId: 'workspace-uuid',
    conversationId: null,
    modelId: 'deepseek/deepseek-v4-pro',
    source: 'web',
  },
  storage: myStorageAdapter,
  sandbox,
  modelProvider: new OpenAICompatibleProvider({
    apiKey: process.env.OPENROUTER_API_KEY!,
    baseURL: 'https://openrouter.ai/api/v1',
  }),
  model: 'deepseek/deepseek-v4-pro',
});

for await (const event of agent.stream(prompt)) {
  // route events to your transport (SSE, websocket, etc.)
}
```

## Architecture notes

- **Sandbox keying is per `(userId, agentId)`**, not per-conversation. Conversations within the same agent share a Fly Machine. Installs persist. The agent's environment behaves like a laptop — one place, accumulating state.
- **No conversation persistence baked in.** Persistence is a `PersistenceAdapter` interface; the consumer wires Supabase / Postgres / in-memory / whatever fits.
- **Tool surface is filterable** via `AgentDefinition.toolFilter`. One-shot or single-purpose agents declare a small allow-list.

## Develop

```sh
npm install
npm run build      # tsc → dist/
npm test           # unit suite (vitest)
npm run test:docker  # Docker reference-provider contract suite (needs a Docker daemon)
```

## Status

Pre-release (0.x). API may shift before 1.0.
