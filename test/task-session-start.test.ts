import { afterEach, describe, expect, it, vi } from 'vitest'
import { startTaskSession, type WorkbenchService } from '../client/platform'

afterEach(() => vi.unstubAllGlobals())

describe('工作台新建任务会话', () => {
  it('#162 客户端不再投递 /alflow-role-main 种子，只保留标题与模型 op', async () => {
    const commands: Array<{ op: string; input: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string; input: Record<string, unknown> }
      commands.push(body)
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const newSession = vi.fn(async () => 'main-new')
    const service: WorkbenchService = {
      currentSession: () => 'main-1',
      showSession: vi.fn(),
      newSession,
    }
    const result = await startTaskSession(
      service,
      'ws-a',
      { provider: 'deepseek-official', model: 'deepseek-flash' },
      '新任务标题',
    )
    expect(newSession).toHaveBeenCalledWith('ws-a')
    expect(result.sessionId).toBe('main-new')
    // #162：种子由宿主在 session/created 统一投递；客户端不再调用 platform.promptSession，也不再为种子查项目。
    expect(commands.map((item) => item.op)).toEqual(['platform.renameSession', 'platform.applyModel'])
    expect(commands.some((item) => item.op === 'platform.promptSession')).toBe(false)
    expect(result).not.toHaveProperty('seedResult')
    expect(commands[0]?.input).toMatchObject({ sessionId: 'main-new', title: '新任务标题' })
    expect(commands[1]?.input).toMatchObject({
      sessionId: 'main-new',
      model: { provider: 'deepseek-official', model: 'deepseek-flash' },
    })
  })

  it('未传标题与模型时只新建会话，不发送任何投递命令', async () => {
    const commands: Array<{ op: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      commands.push(JSON.parse(String(init?.body)) as { op: string })
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const result = await startTaskSession({
      currentSession: () => undefined,
      showSession: vi.fn(),
      newSession: async () => 'main-new',
    }, 'ws-a')
    expect(commands).toEqual([])
    expect(result).toEqual({ sessionId: 'main-new' })
  })

  it('标题 / 模型设置失败时保留会话并返回各自错误，不做种子兜底投递', async () => {
    const commands: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string }
      commands.push(body.op)
      if (body.op === 'platform.renameSession' || body.op === 'platform.applyModel') {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'platform_unavailable', message: '平台暂时不可用' },
        }), { status: 503 })
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const result = await startTaskSession({
      currentSession: () => 'main-new',
      showSession: vi.fn(),
      newSession: async () => 'main-new',
    }, 'ws-a', { provider: 'p', model: 'm' }, '标题')
    expect(commands).toEqual(['platform.renameSession', 'platform.applyModel'])
    expect(result).toMatchObject({
      sessionId: 'main-new',
      titleResult: { ok: false, error: '平台暂时不可用' },
      modelResult: { ok: false, error: '平台暂时不可用' },
    })
    expect(result).not.toHaveProperty('seedResult')
  })

  it('#161：流程设计 / 运行中调整入口用自定义初始说明（带 builder skill），不再投递默认 main intake 文本', async () => {
    const commands: Array<{ op: string; input: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string; input: Record<string, unknown> }
      commands.push(body)
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const service: WorkbenchService = {
      currentSession: () => 'main-1',
      showSession: vi.fn(),
      newSession: vi.fn(async () => 'design-1'),
    }
    const seedText = '使用 alflow-workflow-builder：项目「项目一」还没有可用的流程模板。'
    const result = await startTaskSession(service, 'ws-a', undefined, '设计流程 · 做官网', { seedText })
    expect(result.sessionId).toBe('design-1')
    expect(result.seedResult).toEqual({ ok: true })
    expect(commands.map((item) => item.op)).toEqual(['platform.renameSession', 'platform.promptSession'])
    expect(commands[1]?.input).toMatchObject({ sessionId: 'design-1', text: seedText })
    expect(String(commands[1]?.input.text)).not.toContain('/alflow-role-main')
  })
})
