import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Project } from '../src/domain/types'
import { newTaskSeedText, startTaskSession, type WorkbenchService } from '../client/platform'

const project: Project = {
  id: 'p1',
  name: '项目一',
  createdAt: 1,
  archived: false,
  workspaceId: 'ws-a',
}

afterEach(() => vi.unstubAllGlobals())

describe('工作台新建任务会话', () => {
  it('新会话创建后由 host 直接投递初始任务说明，不依赖 DOM 输入框', async () => {
    const commands: Array<{ op: string; input: Record<string, unknown> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string; input: Record<string, unknown> }
      commands.push(body)
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const service: WorkbenchService = {
      currentSession: () => 'main-1',
      showSession: vi.fn(),
      newSession: vi.fn(async () => 'main-new'),
    }
    const result = await startTaskSession(service, 'ws-a', project)
    expect(result.sessionId).toBe('main-new')
    expect(result.seedResult).toEqual({ ok: true })
    // #142：不再登记项目 main；只投递初始任务说明（建票时自动绑定该票 owner）。
    expect(commands.map((item) => item.op)).toEqual(['platform.promptSession'])
    expect(commands[0]?.input).toMatchObject({ sessionId: 'main-new' })
    expect(commands[0]?.input.text).toBe(newTaskSeedText('项目一'))
    expect(String(commands[0]?.input.text)).toMatch(/^\/alflow-role-main\b/)
    expect(String(commands[0]?.input.text)).not.toContain('不要连续追问')
  })

  it('初始说明投递失败时保留会话并返回明确错误', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { op: string }
      if (body.op === 'platform.promptSession') {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'session_prompt_failed', message: '会话还没准备好' },
        }), { status: 503 })
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }), { status: 200 })
    }))
    const result = await startTaskSession({
      currentSession: () => 'main-new',
      showSession: vi.fn(),
      newSession: async () => 'main-new',
    }, 'ws-a', project)
    expect(result).toMatchObject({
      sessionId: 'main-new',
      seedResult: { ok: false, error: '会话还没准备好' },
    })
  })
})
