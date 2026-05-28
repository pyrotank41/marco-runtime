// Cancellation tests for marco-runtime: stopSignal threading through
// createAgent → tools → AgentWorkspace methods. We mock the provider
// to capture which signals get forwarded and where.

import { describe, it, expect } from 'vitest'
import type {
  Sandbox,
  AgentWorkspace,
  SandboxHandle,
  ListWorkspaceOptions,
  WorkspaceEntry,
} from '../src/types.js'
import { createWorkspaceTools } from '../src/tools/workspace.js'
import { createSandboxTools } from '../src/tools/sandbox.js'

const HANDLE: SandboxHandle = { id: 'mock-machine', workspaceMountPath: '/workspace' }

type Captured = {
  read: { path: string; signal?: AbortSignal }[]
  write: { path: string; signal?: AbortSignal }[]
  list: { opts: ListWorkspaceOptions & { signal?: AbortSignal } }[]
  del: { path: string; signal?: AbortSignal }[]
  exec: { command: string; signal?: AbortSignal }[]
}

function makeMockProvider(): { provider: Sandbox & AgentWorkspace; captured: Captured } {
  const captured: Captured = { read: [], write: [], list: [], del: [], exec: [] }
  const provider: Sandbox & AgentWorkspace = {
    ensure: async () => HANDLE,
    exec: async (_handle, command, opts) => {
      captured.exec.push({ command, signal: opts?.signal })
      return { ok: true, exitCode: 0, stdout: '', stderr: '', durationMs: 1 }
    },
    readWorkspaceFile: async (_handle, path, options) => {
      captured.read.push({ path, signal: options?.signal })
      return new TextEncoder().encode(`mock content of ${path}`)
    },
    writeWorkspaceFile: async (_handle, path, _content, options) => {
      captured.write.push({ path, signal: options?.signal })
    },
    deleteWorkspaceFile: async (_handle, path, options) => {
      captured.del.push({ path, signal: options?.signal })
    },
    listWorkspaceFiles: async (_handle, opts): Promise<WorkspaceEntry[]> => {
      captured.list.push({ opts: opts ?? {} })
      return []
    },
    stop: async () => {},
  }
  return { provider, captured }
}

describe('createWorkspaceTools — signal threading', () => {
  it('read_file forwards ctx.abortSignal to provider.readWorkspaceFile', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createWorkspaceTools({ provider, ensure: async () => HANDLE })
    const readFile = tools.find((t) => t.name === 'read_file')!
    const ctrl = new AbortController()
    await readFile.handler({ path: 'foo.md' }, { runId: 'r1', abortSignal: ctrl.signal })
    expect(captured.read).toHaveLength(1)
    expect(captured.read[0].signal).toBe(ctrl.signal)
  })

  it('write_file forwards ctx.abortSignal to provider.writeWorkspaceFile', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createWorkspaceTools({ provider, ensure: async () => HANDLE })
    const writeFile = tools.find((t) => t.name === 'write_file')!
    const ctrl = new AbortController()
    await writeFile.handler({ path: 'foo.md', content: 'hello' }, { runId: 'r1', abortSignal: ctrl.signal })
    expect(captured.write).toHaveLength(1)
    expect(captured.write[0].signal).toBe(ctrl.signal)
  })

  it('list_dir forwards ctx.abortSignal to provider.listWorkspaceFiles', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createWorkspaceTools({ provider, ensure: async () => HANDLE })
    const listDir = tools.find((t) => t.name === 'list_dir')!
    const ctrl = new AbortController()
    await listDir.handler({ path: '' }, { runId: 'r1', abortSignal: ctrl.signal })
    expect(captured.list).toHaveLength(1)
    expect(captured.list[0].opts.signal).toBe(ctrl.signal)
  })

  it('delete_file forwards ctx.abortSignal to provider.deleteWorkspaceFile', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createWorkspaceTools({ provider, ensure: async () => HANDLE })
    const deleteFile = tools.find((t) => t.name === 'delete_file')!
    const ctrl = new AbortController()
    await deleteFile.handler({ path: 'foo.md' }, { runId: 'r1', abortSignal: ctrl.signal })
    expect(captured.del).toHaveLength(1)
    expect(captured.del[0].signal).toBe(ctrl.signal)
  })

  it('handlers without ctx.abortSignal pass undefined (back-compat)', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createWorkspaceTools({ provider, ensure: async () => HANDLE })
    const readFile = tools.find((t) => t.name === 'read_file')!
    await readFile.handler({ path: 'foo.md' }, { runId: 'r1' })
    expect(captured.read[0].signal).toBeUndefined()
  })
})

describe('createSandboxTools — signal threading', () => {
  it('exec forwards ctx.abortSignal to provider.exec', async () => {
    const { provider, captured } = makeMockProvider()
    const tools = createSandboxTools({ provider, ensure: async () => HANDLE })
    const exec = tools.find((t) => t.name === 'exec')!
    const ctrl = new AbortController()
    await exec.handler({ command: 'ls', timeoutMs: 1000 }, { runId: 'r1', abortSignal: ctrl.signal })
    expect(captured.exec).toHaveLength(1)
    expect(captured.exec[0].signal).toBe(ctrl.signal)
    expect(captured.exec[0].command).toBe('ls')
  })
})
