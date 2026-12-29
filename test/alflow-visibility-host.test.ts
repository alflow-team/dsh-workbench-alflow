import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { ALFLOW_TOOLS, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { RuntimeSkillProviderLike, RuntimeSkillRegistryLike } from '../src/host/role-skills'

type Route = { path: string; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let provider: RuntimeSkillProviderLike | undefined
let invalidateSkillCatalog: ReturnType<typeof vi.fn<() => void>>
let restrict: ReturnType<typeof vi.fn>
let disposeRestriction: ReturnType<typeof vi.fn>
let agent: {
  id: string
  session: { id: string; header: { id: string; cwd: string } }
  ctx: { tools: { restrict: ReturnType<typeof vi.fn> } }
}

async function post(payload: unknown): Promise<Record<string, unknown>> {
  const route = routes.get('/api/alflow/command')
  if (!route) throw new Error('command route missing')
  const response = await route.fetch(new Request('http://localhost/api/alflow/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  return (await response.json()) as Record<string, unknown>
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-visibility-host-'))
  routes = new Map()
  provider = undefined
  invalidateSkillCatalog = vi.fn()
  disposeRestriction = vi.fn()
  restrict = vi.fn(() => disposeRestriction)
  agent = {
    id: 'ordinary',
    session: { id: 'ordinary', header: { id: 'ordinary', cwd: '/work/other' } },
    ctx: { tools: { restrict } },
  }
  const tools: ToolRuntimeLike = {
    register: vi.fn(),
    guard: vi.fn(() => () => undefined),
  }
  const skills: RuntimeSkillRegistryLike = {
    registerProvider(create) {
      provider = create({ invalidate: invalidateSkillCatalog })
      return vi.fn()
    },
  }
  const services: Record<string, unknown> = {
    tools,
    skills,
    agents: {
      get: (id: string) => id === agent.id ? agent : undefined,
      list: () => [agent],
    },
    sessionController: {
      resolveAgent: async (id: string) => id === agent.id ? { agent } : undefined,
    },
  }
  const ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
    get(name: string) {
      return services[name]
    },
    inject(_deps: string[], callback: (scoped: Record<string, unknown>) => void) {
      callback({
        tools,
        skills,
        get: (name: string) => services[name],
      })
    },
  }
  apply(ctx as never, { root })
  await new Promise((resolve) => setTimeout(resolve, 80))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('host 会话可见性联动', () => {
  it('普通会话启动即隐藏；session.claimMain 命令内恢复工具并刷新角色 skill provider', async () => {
    expect(restrict).toHaveBeenCalledWith({ deny: [...ALFLOW_TOOLS] })
    expect(await provider?.list({ scope: agent, cwd: '/work/other' })).toEqual([])
    const invalidationsBeforeClaim = invalidateSkillCatalog.mock.calls.length

    const project = await post({
      op: 'project.create',
      input: { name: '新项目', workspaceId: 'ws-new' },
    })
    const projectId = (project.result as { id: string }).id
    const claimed = await post({
      op: 'session.claimMain',
      input: { projectId, sessionId: agent.id },
    })
    expect(claimed.ok).toBe(true)
    expect(disposeRestriction).toHaveBeenCalledTimes(1)
    expect(invalidateSkillCatalog.mock.calls.length).toBeGreaterThan(invalidationsBeforeClaim)
    // 命令返回前已完成 syncAll + skill invalidate，客户端随后发 /alflow-role-main 不会打到旧状态。
    const skills = await provider?.list({ scope: agent, cwd: '/work/other' })
    expect(skills?.some((skill) => skill.name === 'alflow-role-main')).toBe(true)
  })
})
