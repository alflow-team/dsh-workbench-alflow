import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'
import {
  alflowVisibilityFacts,
  buildAlflowVisibilityIndex,
  createAlflowVisibilityManager,
  isAlflowSessionVisible,
  isPathWithin,
  type AlflowVisibilityState,
} from '../src/host/alflow-visibility'
import { ALFLOW_TOOLS } from '../src/tools'

const baseState: AlflowVisibilityState = {
  projects: [{
    id: 'p1',
    workspaceId: 'ws-alflow',
    repoPath: '/work/alflow',
    worktreesRoot: '/tmp/alflow-worktrees',
    mainSessionId: 'main-alflow',
    archived: false,
  }],
  tickets: [{
    projectId: 'p1',
    sessionId: 'ticket-session',
    creatorSessionId: 'creator-session',
    nodeSessions: { dev: { sessionId: 'node-session' } },
    nodeHistory: [{ sessionId: 'old-node-session' }],
    worktree: { path: '/tmp/ticket-wt' },
  }],
}

type FakeAgentRecord = {
  agent: {
    id: string
    session: { id: string; header: { id: string; cwd?: string; parentSession?: string } }
    ctx: { tools: { restrict: ReturnType<typeof vi.fn> } }
  }
  setCwd(cwd: string): void
  visibleTools(names: readonly string[]): string[]
}

function fakeAgent(id: string, cwd?: string, parentSession?: string): FakeAgentRecord {
  const filters: Array<{
    filter: { allow?: readonly string[]; deny?: readonly string[] }
    active: boolean
  }> = []
  const restrict = vi.fn((filter: { allow?: readonly string[]; deny?: readonly string[] }) => {
    const entry = { filter, active: true }
    filters.push(entry)
    return () => {
      entry.active = false
    }
  })
  const header = { id, ...(cwd ? { cwd } : {}), ...(parentSession ? { parentSession } : {}) }
  const agent = {
    id,
    session: { id, header },
    ctx: { tools: { restrict } },
  }
  return {
    agent,
    setCwd(next) {
      header.cwd = next
    },
    visibleTools(names) {
      return names.filter((name) => filters.every(({ filter, active }) => {
        if (!active) return true
        if (filter.allow && !filter.allow.includes(name)) return false
        if (filter.deny?.includes(name)) return false
        return true
      }))
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AlFlow 会话可见性判断', () => {
  it('项目 main、绑定/创建会话、节点子代理、项目路径与工作区路径可见', () => {
    const index = buildAlflowVisibilityIndex(baseState, new Map([['ws-alflow', '/work/cloud-workspace']]))
    const visible = (agent: unknown, cwd?: string) => (
      isAlflowSessionVisible(alflowVisibilityFacts(agent, cwd), index)
    )

    expect(visible({ id: 'main-alflow', session: { header: { cwd: '/work/other' } } })).toBe(true)
    expect(visible({ id: 'ticket-session' })).toBe(true)
    expect(visible({ id: 'creator-session' })).toBe(true)
    expect(visible({ id: 'node-session' })).toBe(true)
    expect(visible({ id: 'old-node-session' })).toBe(true)
    expect(visible({ id: 'node-child', session: { header: { id: 'node-child', parentSession: 'main-alflow' } } })).toBe(true)
    expect(visible({ id: 'repo-cwd', session: { header: { cwd: '/work/alflow/subdir' } } })).toBe(true)
    expect(visible({ id: 'worktree-cwd', session: { header: { cwd: '/tmp/alflow-worktrees/p1/t-1' } } })).toBe(true)
    expect(visible({ id: 'ticket-wt', session: { header: { cwd: '/tmp/ticket-wt' } } })).toBe(true)
    expect(visible({ id: 'cloud-cwd', session: { header: { cwd: '/work/cloud-workspace/sub' } } })).toBe(true)
    expect(visible({ id: 'workspace-id', workspaceId: 'ws-alflow' })).toBe(true)
  })

  it('普通非项目工作区、同前缀兄弟目录和无绑定会话不可见', () => {
    const index = buildAlflowVisibilityIndex(baseState)
    const visible = (agent: unknown, cwd?: string) => (
      isAlflowSessionVisible(alflowVisibilityFacts(agent, cwd), index)
    )

    expect(visible({ id: 'ordinary', session: { header: { id: 'ordinary', cwd: '/work/other' } } })).toBe(false)
    expect(visible({ id: 'sibling', session: { header: { id: 'sibling', cwd: '/work/alflow-other' } } })).toBe(false)
    expect(visible({ id: 'child', session: { header: { id: 'child', parentSession: 'ordinary' } } })).toBe(false)
    expect(visible({}, '/work/other/child')).toBe(false)
    expect(isPathWithin('/work/alflow', '/work/alflow')).toBe(true)
    expect(isPathWithin('/work/alflow', '/work/alflow/sub')).toBe(true)
    expect(isPathWithin('/work/alflow', '/work/alflow-other')).toBe(false)
  })
})

describe('工具 scope 裁剪', () => {
  it('普通 Agent 被 deny 全部 alflow_* 工具；claimMain 后解除，下一轮恢复', async () => {
    let state: AlflowVisibilityState = {
      ...baseState,
      projects: [{ ...baseState.projects[0]!, mainSessionId: undefined }],
    }
    const ordinary = fakeAgent('ordinary', '/work/other')
    const manager = createAlflowVisibilityManager({
      snapshot: async () => ({ state }),
      agents: () => ({ get: (id) => id === 'ordinary' ? ordinary.agent : undefined, list: () => [ordinary.agent] }),
      denyTools: ALFLOW_TOOLS,
    })

    const first = await manager.syncAgent(ordinary.agent)
    expect(first).toEqual({ visible: false, changed: true, restricted: true })
    expect(ordinary.agent.ctx.tools.restrict).toHaveBeenLastCalledWith({ deny: [...ALFLOW_TOOLS] })
    expect(ordinary.visibleTools(ALFLOW_TOOLS)).toEqual([])

    state = {
      ...state,
      projects: [{ ...state.projects[0]!, mainSessionId: 'ordinary' }],
    }
    const second = await manager.syncAgent(ordinary.agent)
    expect(second).toEqual({ visible: true, changed: true, restricted: false })
    expect(ordinary.visibleTools(ALFLOW_TOOLS)).toEqual([...ALFLOW_TOOLS])

    // 幂等：继续可见不会重复调用 restrict / disposer。
    await manager.syncAgent(ordinary.agent)
    expect(ordinary.agent.ctx.tools.restrict).toHaveBeenCalledTimes(1)
  })

  it('AlFlow Agent 不加 deny；节点子代理只保留自己的 allow 裁剪', async () => {
    const main = fakeAgent('main-alflow', '/work/other')
    const node = fakeAgent('node-session', '/work/other')
    const manager = createAlflowVisibilityManager({
      snapshot: async () => ({ state: baseState }),
      agents: () => ({ list: () => [main.agent, node.agent] }),
      denyTools: ALFLOW_TOOLS,
    })
    const result = await manager.syncAll()
    expect(result).toEqual({ checked: 2, changed: 0, restricted: 0 })
    expect(main.agent.ctx.tools.restrict).not.toHaveBeenCalled()
    expect(node.agent.ctx.tools.restrict).not.toHaveBeenCalled()
  })

  it('Agent 从 AlFlow 工作区切回普通工作区后立即隔离，不保留泄漏', async () => {
    const agent = fakeAgent('cwd-only', '/work/alflow/src')
    const manager = createAlflowVisibilityManager({
      snapshot: async () => ({ state: baseState }),
      agents: () => ({ get: () => agent.agent }),
      denyTools: ALFLOW_TOOLS,
    })

    expect(await manager.syncAgent(agent.agent)).toMatchObject({ visible: true, restricted: false })
    agent.setCwd('/work/other')
    expect(await manager.syncSession('cwd-only')).toMatchObject({ visible: false, restricted: true, changed: true })
    expect(agent.visibleTools(['read_file', 'alflow_list_projects'])).toEqual(['read_file'])
  })

  it('真实 DSH ToolRuntime 的模型工具声明与 PTC schema 都按 scope 隐藏/恢复', async () => {
    const root = new Context()
    new SystemPrompt(root, {})
    const tools = new ToolRuntime(root, { mode: 'native' })
    const agent: {
      id: string
      session: { id: string; header: { id: string; cwd: string } }
      ctx?: unknown
    } = {
      id: 'ordinary',
      session: { id: 'ordinary', header: { id: 'ordinary', cwd: '/work/other' } },
    }
    const scoped = createScope(root, agent)
    agent.ctx = scoped.ctx
    const makeTool = (name: string) => defineTool({
      name,
      description: name,
      parameters: {},
      output: { schema: { type: 'json' }, render: () => [] },
      execute: async () => ({}),
    })
    tools.register(makeTool('alflow_list_projects'))
    tools.register(makeTool('read_file'))

    let state: AlflowVisibilityState = {
      ...baseState,
      projects: [{ ...baseState.projects[0]!, mainSessionId: undefined }],
      tickets: [],
    }
    const manager = createAlflowVisibilityManager({
      snapshot: async () => ({ state }),
      agents: () => ({ list: () => [agent] }),
      denyTools: ['alflow_list_projects'],
    })

    await manager.syncAgent(agent)
    expect(tools.schemas(agent).map((schema) => schema.name)).not.toContain('alflow_list_projects')
    const hiddenAssembly = await root.systemPrompt.assemble({ scope: agent })
    expect(hiddenAssembly.tools.map((tool) => tool.name)).toEqual(['read_file'])

    state = {
      ...state,
      projects: [{ ...state.projects[0]!, mainSessionId: 'ordinary' }],
    }
    await manager.syncAgent(agent)
    expect(tools.schemas(agent).map((schema) => schema.name)).toContain('alflow_list_projects')
    const visibleAssembly = await root.systemPrompt.assemble({ scope: agent })
    expect(visibleAssembly.tools.map((tool) => tool.name)).toContain('alflow_list_projects')

    manager.dispose()
    await scoped.dispose()
  })
})
