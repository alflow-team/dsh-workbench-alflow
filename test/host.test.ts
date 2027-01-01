// host 层集成：用 mock ctx 把 apply() 注册的路由捞出来，直接发 Request。
// 覆盖 meta / state / command 全部分支，相当于 L2。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../dsh/server'
import { seedLegacyTemplatesForHost } from './helpers/legacy-workflows'

type Route = { path: string; methods?: string[]; fetch(request: Request): Promise<Response> | Response }

let root: string
let routes: Map<string, Route>
let ctx: { connection: { fetch: { register(route: Route): unknown } }; get?(name: string): unknown }

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const route = routes.get(path.split('?')[0]!)
  if (!route) throw new Error(`路由未注册：${path}`)
  const response = await route.fetch(new Request(`http://localhost${path}`, init))
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

const post = (path: string, payload: unknown) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-host-'))
  routes = new Map()
  ctx = {
    connection: {
      fetch: {
        register(route: Route) {
          routes.set(route.path, route)
        },
      },
    },
  }
  apply(ctx as never, { root })
  // 等内置模板异步灌入完成
  await new Promise((r) => setTimeout(r, 50))
  await seedLegacyTemplatesForHost(post)
})

afterEach(async () => {
  // host 重启类用例会留下尚未完成的异步落盘；给 rm 重试次数，避免与写入竞争报 ENOTEMPTY。
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

describe('host 路由', () => {
  it('注册了 meta / state / runtime / export / command 五条路由', () => {
    expect([...routes.keys()].sort()).toEqual([
      '/api/alflow/command',
      '/api/alflow/export',
      '/api/alflow/meta',
      '/api/alflow/runtime',
      '/api/alflow/state',
    ])
  })

  it('GET /export 返回整档，POST store.import 覆盖后可读', async () => {
    const p = await post('/api/alflow/command', { op: 'project.create', input: { name: '导出项目' } })
    const exported = await call('/api/alflow/export')
    expect(exported.status).toBe(200)
    expect((exported.body.state as { projects: unknown[] }).projects.some((x) => (x as { name: string }).name === '导出项目')).toBe(true)
    const doc = { revision: exported.body.revision, state: exported.body.state }
    const imported = await post('/api/alflow/command', { op: 'store.import', input: doc })
    expect(imported.body.ok).toBe(true)
    const again = await call('/api/alflow/state')
    expect((again.body.state as { projects: unknown[] }).projects.length).toBe(1)
  })

  it('GET /meta 返回插件名与计数', async () => {
    const { status, body } = await call('/api/alflow/meta')
    expect(status).toBe(200)
    expect(body.plugin).toBe('dsh-workbench-alflow')
    expect(body.tickets).toBe(0)
  })






  it('GET /runtime 返回空账本；无待确认项时拒绝伪造确认', async () => {
    const runtime = await call('/api/alflow/runtime')
    expect(runtime.status).toBe(200)
    expect(runtime.body).toMatchObject({
      ok: true,
      runs: [],
      effects: [],
      recoveries: null,
      autoUpdate: { phase: 'idle' },
    })
    const bad = await post('/api/alflow/command', {
      op: 'runtime.confirmSideEffect',
      input: { effectId: 'missing', outcome: 'executed', evidence: '' },
    })
    expect(bad.status).toBe(422)
    const missing = await post('/api/alflow/command', {
      op: 'runtime.confirmSideEffect',
      input: { effectId: 'missing', outcome: 'executed', evidence: 'checked' },
    })
    expect(missing.status).toBe(409)
  })



  it('#161 启动不再 seed 内置模板：全新工作区模板数为 0（不预置任何模板）', async () => {
    const freshRoot = await mkdtemp(join(tmpdir(), 'alflow-host-fresh-'))
    const freshRoutes = new Map<string, Route>()
    apply({
      connection: { fetch: { register(route: Route) { freshRoutes.set(route.path, route) } } },
    } as never, { root: freshRoot })
    try {
      const route = freshRoutes.get('/api/alflow/state')!
      const response = await route.fetch(new Request('http://localhost/api/alflow/state'))
      const body = (await response.json()) as { state: { workflows: unknown[] } }
      // 新工作区默认零模板：不 seed software-dev-standard / simple-kanban，也不预置任何模板。
      expect(body.state.workflows).toEqual([])
    } finally {
      await rm(freshRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  it('看板 state 按项目裁剪执行记录和全量活动；revision 未变化时只返回未变化标记', async () => {
    const first = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '性能项目', defaultWorkflowId: 'software-dev-standard' },
    })
    const second = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '另一个项目', defaultWorkflowId: 'software-dev-standard' },
    })
    const firstId = (first.body.result as { id: string }).id
    const secondId = (second.body.result as { id: string }).id
    const firstTicket = await post('/api/alflow/command', {
      op: 'ticket.create',
      input: { projectId: firstId, title: '看板任务', actor: 'user' },
    })
    await post('/api/alflow/command', {
      op: 'ticket.create',
      input: { projectId: secondId, title: '别处任务', actor: 'user' },
    })
    const firstTicketId = (firstTicket.body.result as { id: string }).id
    const exported = await call('/api/alflow/export')
    const doc = {
      revision: exported.body.revision as number,
      state: exported.body.state as {
        tickets: Array<Record<string, unknown>>
        activities: Array<Record<string, unknown>>
      },
    }
    const ticket = doc.state.tickets.find((item) => item.id === firstTicketId)!
    ticket.executionRecords = [{
      id: 'exec-heavy',
      nodeId: 'dev',
      kind: 'text',
      text: '很长的执行记录'.repeat(100),
      at: 1,
    }]
    ticket.nodeHistory = [{ nodeId: 'dev', sessionId: 'old-child', round: 1 }]
    doc.state.activities.push({
      id: 'activity-heavy',
      ticketId: firstTicketId,
      projectId: firstId,
      type: 'comment',
      actor: 'host',
      text: '详情活动'.repeat(100),
      at: 2,
    })
    await post('/api/alflow/command', { op: 'store.import', input: doc })

    const board = await call(`/api/alflow/state?view=board&projectId=${firstId}`)
    const state = board.body.state as {
      tickets: Array<Record<string, unknown>>
      activities: unknown[]
      workflowSnapshots: Record<string, { steps: unknown[]; edges: unknown[] }>
    }
    expect(state.tickets.map((item) => item.id)).toEqual([firstTicketId])
    expect(state.tickets[0]).not.toHaveProperty('executionRecords')
    expect(state.tickets[0]).not.toHaveProperty('nodeHistory')
    expect(state.tickets[0]).not.toHaveProperty('workflowSteps')
    expect(state.tickets[0]).not.toHaveProperty('workflowEdges')
    expect(state.tickets[0]).toHaveProperty('workflowSnapshotId')
    expect(Object.keys(state.workflowSnapshots)).toHaveLength(1)
    expect(state.activities).toEqual([])

    const unchanged = await call(`/api/alflow/state?view=board&projectId=${firstId}&revision=${String(board.body.revision)}`)
    expect(unchanged.body).toMatchObject({ ok: true, unchanged: true, projectId: firstId })
    expect(unchanged.body).not.toHaveProperty('state')
  })

  it('建项目 → 建票落入口节点 → 合法迁移 → 非法迁移 422', async () => {
    const project = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '演示项目', defaultWorkflowId: 'software-dev-standard' },
    })
    expect(project.body.ok).toBe(true)
    const projectId = (project.body.result as { id: string }).id

    const created = await post('/api/alflow/command', {
      op: 'ticket.create',
      input: { projectId, title: '做登录页', actor: 'user' },
    })
    expect(created.body.ok).toBe(true)
    const ticket = created.body.result as { id: string; status: string; number: number }
    expect(ticket.status).toBe('req-review')
    expect(ticket.number).toBe(1)

    const moved = await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'ui-design', actor: 'user', reason: 'PRD 过了' },
    })
    expect(moved.body.ok).toBe(true)
    expect((moved.body.result as { ticket: { status: string } }).ticket.status).toBe('ui-design')

    const illegal = await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'production-deploy', actor: 'user' },
    })
    expect(illegal.status).toBe(422)
    expect((illegal.body.error as { code: string }).code).toBe('no_edge')
  })

  it('未知 op 返回 400', async () => {
    const { status, body } = await post('/api/alflow/command', { op: 'nope' })
    expect(status).toBe(400)
    expect((body.error as { code: string }).code).toBe('unknown_op')
  })

  it('platform.promptSession 直接向新会话投递初始任务说明', async () => {
    const calls: Array<Record<string, unknown>> = []
    ;(ctx as any).get = (name: string) => name === 'sessionController'
      ? {
          prompt: async (request: Record<string, unknown>) => {
            calls.push(request)
            return { accepted: true }
          },
        }
      : undefined
    const { status, body } = await post('/api/alflow/command', {
      op: 'platform.promptSession',
      input: { sessionId: 'main-new', text: '现在只回复：要做什么？' },
    })
    expect(status).toBe(200)
    expect(body).toMatchObject({ ok: true, result: { ok: true, sessionId: 'main-new' } })
    expect(calls).toContainEqual(expect.objectContaining({
      sessionId: 'main-new',
      mode: 'queue',
      content: [{ type: 'text', text: '现在只回复：要做什么？' }],
    }))
  })

  it('settings.update / disk.scan / disk.candidates 走 RPC；非法阈值 422', async () => {
    const bad = await post('/api/alflow/command', { op: 'settings.update', input: { diskWarnBytes: 1024 } })
    expect(bad.status).toBe(422)
    expect((bad.body.error as { code: string }).code).toBe('invalid_threshold')
    const ok = await post('/api/alflow/command', { op: 'settings.update', input: { diskWarnBytes: 2 * 1024 ** 3 } })
    expect(ok.body.result).toMatchObject({ diskWarnBytes: 2 * 1024 ** 3 })
    const state = await call('/api/alflow/state')
    expect((state.body.state as { settings: unknown }).settings).toMatchObject({ diskWarnBytes: 2 * 1024 ** 3 })
    const scan = await post('/api/alflow/command', { op: 'disk.scan', input: {} })
    expect(scan.body.ok).toBe(true)
    expect(scan.body.result).toMatchObject({ projects: [], totalBytes: 0, created: [] })
    const project = await post('/api/alflow/command', { op: 'project.create', input: { name: 'P' } })
    const cands = await post('/api/alflow/command', { op: 'disk.candidates', input: { projectId: (project.body.result as { id: string }).id } })
    expect(cands.body.result).toEqual([])
  })

  it('模板里声明为 gate 的节点（code-review）出边必须带 verdict', async () => {
    const project = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: 'P2', defaultWorkflowId: 'software-dev-standard' },
    })
    const projectId = (project.body.result as { id: string }).id
    const created = await post('/api/alflow/command', {
      op: 'ticket.create',
      input: { projectId, title: '走完整流程' },
    })
    const ticket = created.body.result as { id: string }
    // req-review → dev-backend 是正向边，不要求 verdict
    const toBackend = await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'dev-backend', actor: 'user' },
    })
    expect(toBackend.body.ok).toBe(true)
    // dev-backend → code-review，再从 code-review 出去必须带 verdict
    await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'code-review', actor: 'user' },
    })
    const noVerdict = await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'qa-testing', actor: 'orchestrator' },
    })
    expect(noVerdict.status).toBe(422)
    expect((noVerdict.body.error as { code: string }).code).toBe('verdict_required')
    const withVerdict = await post('/api/alflow/command', {
      op: 'ticket.move',
      input: { ticketId: ticket.id, to: 'qa-testing', actor: 'orchestrator', verdict: 'pass' },
    })
    expect(withVerdict.body.ok).toBe(true)
  })

  it('非法 JSON 返回 400', async () => {
    const { status } = await call('/api/alflow/command', { method: 'POST', body: '{bad' })
    expect(status).toBe(400)
  })

  it('platform.renameSession 调用宿主的真实会话服务并保留标题', async () => {
    const calls: Array<{ sessionId: string; title: string }> = []
    ctx.get = (name: string) =>
      name === 'sessionController'
        ? { rename: async (input: { sessionId: string; title: string }) => calls.push(input) }
        : undefined
    const r = await post('/api/alflow/command', {
      op: 'platform.renameSession',
      input: { sessionId: 'session-new', title: '  修复登录失败  ' },
    })
    expect(r.status).toBe(200)
    expect(r.body.result).toEqual({ ok: true, sessionId: 'session-new', title: '修复登录失败' })
    expect(calls).toEqual([{ sessionId: 'session-new', title: '修复登录失败' }])
  })

  it('数据落在 root/index.json + tickets/，与插件目录无关', async () => {
    await post('/api/alflow/command', { op: 'project.create', input: { name: 'P' } })
    const { readFile } = await import('node:fs/promises')
    const doc = JSON.parse(await readFile(join(root, 'index.json'), 'utf8')) as { revision: number; format: number }
    expect(doc.revision).toBeGreaterThan(0)
    expect(doc.format).toBe(2)
  })

  it('快照备份 / 列表 / 恢复：restore 必须 confirm=true，恢复后数据回到快照', async () => {
    await post('/api/alflow/command', { op: 'project.create', input: { name: 'P1' } })
    const snap = await post('/api/alflow/command', { op: 'store.backup', input: { label: 'first' } })
    expect(snap.body.ok).toBe(true)
    const id = (snap.body.result as { id: string }).id
    await post('/api/alflow/command', { op: 'project.create', input: { name: 'P2' } })
    const list = await post('/api/alflow/command', { op: 'store.backups', input: {} })
    expect((list.body.result as { id: string }[]).map((b) => b.id)).toContain(id)
    const denied = await post('/api/alflow/command', { op: 'store.restore', input: { id, confirm: false } })
    expect(denied.status).toBe(428)
    expect((denied.body.error as { code: string }).code).toBe('confirm_required')
    const restored = await post('/api/alflow/command', { op: 'store.restore', input: { id, confirm: true } })
    expect(restored.body.ok).toBe(true)
    const state = (await call('/api/alflow/state')).body.state as { projects: { name: string }[] }
    expect(state.projects.map((p) => p.name)).toEqual(['P1'])
    const meta = (await call('/api/alflow/meta')).body as { platform?: unknown; backups?: number }
    expect(meta.backups).toBeGreaterThanOrEqual(2) // 快照本身 + pre-restore
  })

  it('导出写到 <root>/exports/：文件可解析且含整档（Desktop 里浏览器下载不可用，走这个）', async () => {
    await post('/api/alflow/command', { op: 'project.create', input: { name: 'P' } })
    const r = await post('/api/alflow/command', { op: 'store.exportFile', input: {} })
    expect(r.body.ok).toBe(true)
    const { file, bytes } = r.body.result as { file: string; bytes: number }
    expect(file.startsWith(join(root, 'exports'))).toBe(true)
    expect(bytes).toBeGreaterThan(0)
    const { readFile } = await import('node:fs/promises')
    const doc = JSON.parse(await readFile(file, 'utf8')) as { ok: boolean; revision: number; state: { projects: { name: string }[] } }
    expect(doc.ok).toBe(true)
    expect(doc.revision).toBeGreaterThan(0)
    expect(doc.state.projects.map((p) => p.name)).toEqual(['P'])
  })

  it('节点子代理输出：readNodeSession 返回可读 transcript（默认不带 surface）；liveNodes 只读运行中的节点', async () => {
    const project = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '输出项目', defaultWorkflowId: 'software-dev-standard' },
    })
    const projectId = (project.body.result as { id: string }).id
    const created = await post('/api/alflow/command', { op: 'ticket.create', input: { projectId, title: '看子代理输出', actor: 'user' } })
    const ticketId = (created.body.result as { id: string }).id
    const runningId = '11111111-1111-1111-1111-111111111111'
    const finishedId = '22222222-2222-2222-2222-222222222222'
    const rec = (nodeId: string, sessionId: string, extra: Record<string, unknown> = {}) =>
      post('/api/alflow/command', { op: 'node.record', input: { ticketId, nodeId, agentName: `${nodeId}-agent`, sessionId, round: 1, ...extra } })
    expect((await rec('req-review', runningId)).body.ok).toBe(true)
    expect((await rec('dev-frontend', finishedId, { finishedAt: Date.now() })).body.ok).toBe(true)

    const reads: string[] = []
    ctx.get = (name: string) =>
      name === 'sessionQuery'
        ? {
            readSurface: async (id: string) => {
              reads.push(id)
              return {
                events: [
                  { type: 'user/message', time: 1, data: { content: [{ type: 'text', text: '# 任务\n做审查' }] } },
                  {
                    type: 'assistant/message',
                    time: 2,
                    data: {
                      message: {
                        role: 'assistant',
                        content: [
                          { type: 'text', text: '我先看 worktree' },
                          { type: 'tool-call', name: 'run_code', arguments: JSON.stringify({ code: 'await tools.bash({ description: "看状态" })' }) },
                        ],
                      },
                    },
                  },
                  {
                    type: 'tool/result',
                    time: 3,
                    data: { message: { role: 'tool', content: [{ type: 'text', text: '{"exitCode":0,"stdout":{"text":"clean"}}' }], isError: false } },
                  },
                ],
              }
            },
          }
        : undefined

    const read = await post('/api/alflow/command', { op: 'ticket.readNodeSession', input: { ticketId, nodeId: 'req-review' } })
    expect(read.body.ok).toBe(true)
    const result = read.body.result as { sessionId: string; transcript: { items: { kind: string }[]; lastLine: string; lastText: string }; surface?: unknown }
    expect(result.sessionId).toBe(runningId)
    expect(result.transcript.items.map((i) => i.kind)).toEqual(['task', 'text', 'tool', 'result'])
    expect(result.transcript.lastLine).toBe('run_code · 看状态')
    expect(result.transcript.lastText).toBe('我先看 worktree')
    expect(result.surface).toBeUndefined()
    const raw = await post('/api/alflow/command', { op: 'ticket.readNodeSession', input: { ticketId, nodeId: 'req-review', raw: true } })
    expect((raw.body.result as { surface?: unknown }).surface).toBeDefined()

    const live = await post('/api/alflow/command', { op: 'tickets.liveNodes', input: { ticketIds: [ticketId] } })
    expect(live.body.ok).toBe(true)
    const nodes = (live.body.result as Record<string, Record<string, { sessionId: string; running: boolean; lastLine: string }>>)[ticketId]!
    expect(Object.keys(nodes)).toEqual(['req-review'])
    expect(nodes['req-review']).toMatchObject({ sessionId: runningId, running: true, lastLine: 'run_code · 看状态' })
    expect(reads).not.toContain(finishedId)
  })

  it('会话已经不在宿主里的一轮：liveNodes 标 running=false、nodeRounds 标 live=false，可手动标记结束（幂等）', async () => {
    const project = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '死轮次项目', defaultWorkflowId: 'software-dev-standard' },
    })
    const projectId = (project.body.result as { id: string }).id
    const created = await post('/api/alflow/command', { op: 'ticket.create', input: { projectId, title: '子代理早没了', actor: 'user' } })
    const ticketId = (created.body.result as { id: string }).id
    const deadId = '33333333-3333-3333-3333-333333333333'
    expect((await post('/api/alflow/command', { op: 'node.record', input: { ticketId, nodeId: 'req-review', agentName: 'cr-dead', sessionId: deadId, round: 1 } })).body.ok).toBe(true)
    // 宿主 agents 里没有这个会话：Harness 重启过 / 一次性子代理跑完被释放。
    ctx.get = (name: string) => (name === 'agents' ? { get: () => undefined } : undefined)

    const live = await post('/api/alflow/command', { op: 'tickets.liveNodes', input: { ticketIds: [ticketId] } })
    const nodes = (live.body.result as Record<string, Record<string, { sessionId: string; running: boolean; lastLine: string }>>)[ticketId]!
    expect(nodes['req-review']).toMatchObject({ sessionId: deadId, running: false, stopKind: 'stopped', stopLabel: '已停止' })

    const rounds = await post('/api/alflow/command', { op: 'ticket.nodeRounds', input: { ticketId } })
    expect((rounds.body.result as { rounds: Array<{ sessionId: string; live?: boolean }> }).rounds[0]).toMatchObject({ sessionId: deadId, live: false })

    const finished = await post('/api/alflow/command', { op: 'ticket.finishNode', input: { ticketId, nodeId: 'req-review' } })
    expect(finished.body.ok).toBe(true)
    const after = (await call('/api/alflow/state')).body.state as {
      tickets: Array<{ id: string; nodeSessions: Record<string, { finishedAt?: number; summary?: string }> }>
      activities: Array<{ type: string; text: string }>
    }
    expect(after.tickets.find((t) => t.id === ticketId)!.nodeSessions['req-review']!.finishedAt).toBeTruthy()
    expect(after.activities.some((a) => a.type === 'comment' && a.text.includes('手动标记节点「req-review」第 1 轮结束'))).toBe(true)
    // 再标一次不改时间、不重复写活动。
    const again = await post('/api/alflow/command', { op: 'ticket.finishNode', input: { ticketId, nodeId: 'req-review' } })
    expect(again.body.ok).toBe(true)
    const after2 = (await call('/api/alflow/state')).body.state as { activities: Array<{ type: string; text: string }> }
    expect(after2.activities.filter((a) => a.type === 'comment' && a.text.includes('手动标记节点'))).toHaveLength(1)
    // 没派发过的节点：404。
    const missing = await post('/api/alflow/command', { op: 'ticket.finishNode', input: { ticketId, nodeId: 'dev-frontend' } })
    expect(missing.status).toBeGreaterThanOrEqual(400)
  })


  it('执行记录：nodeRounds 返回历史 + 最新；老票丢的轮次按活动流找回（catalog 解析 sessionId），持久化且可按轮回放', async () => {
    const project = await post('/api/alflow/command', {
      op: 'project.create',
      input: { name: '轮次项目', defaultWorkflowId: 'software-dev-standard' },
    })
    const projectId = (project.body.result as { id: string }).id
    const created = await post('/api/alflow/command', { op: 'ticket.create', input: { projectId, title: '两轮', actor: 'user' } })
    const ticketId = (created.body.result as { id: string }).id

    // 老票形状（nodeHistory 出现之前）：第 1 轮已被第 2 轮覆盖，票里只剩 r2；活动流里两条派发记录都在。
    const exported = await call('/api/alflow/export')
    const doc = exported.body as { revision: number; state: { tickets: Array<Record<string, unknown>>; activities: unknown[] } }
    const ticket = doc.state.tickets.find((t) => t.id === ticketId)!
    ticket.sessionId = 'parent-1'
    ticket.nodeSessions = { 'req-review': { agentName: 't-1-req-review-2', sessionId: 'new-session', startedAt: 2000, round: 2 } }
    doc.state.activities.push(
      { id: 'act-d1', ticketId, type: 'dispatch', to: 'req-review', actor: 'main', text: '派发节点 req-review 第 1 轮（t-1-req-review-1）', at: 1000 },
      { id: 'act-r1', ticketId, type: 'result', from: 'req-review', actor: 't-1-req-review-1', text: '[completed] 第一轮：需求基本清楚', at: 1500 },
      { id: 'act-d2', ticketId, type: 'dispatch', to: 'req-review', actor: 'main', text: '派发节点 req-review 第 2 轮（t-1-req-review-2）', at: 2000 },
    )
    const imported = await post('/api/alflow/command', { op: 'store.import', input: { revision: doc.revision, state: doc.state } })
    expect(imported.body.ok).toBe(true)

    ctx.get = (name: string) =>
      name === 'sessionQuery'
        ? {
            // 父会话的原始日志里有 subagent/catalog：真实 sessionId + 子会话创建时间（派发后 8ms）
            readSession: async (id: string) => ({
              events: id === 'parent-1' ? [{ type: 'subagent/catalog', time: 1008, data: { childId: 'old-session', name: 'req-node' } }] : [],
            }),
            readSurface: async (id: string) => ({
              events: [{ type: 'user/message', time: 1, data: { content: [{ type: 'text', text: `# 任务\n${id}` }] } }],
            }),
          }
        : undefined

    const rounds = await post('/api/alflow/command', { op: 'ticket.nodeRounds', input: { ticketId } })
    expect(rounds.body.ok).toBe(true)
    const result = rounds.body.result as {
      backfilled: number
      rounds: Array<{ nodeId: string; round: number; sessionId: string; latest: boolean; finishedAt?: number; summary?: string }>
    }
    expect(result.backfilled).toBe(1)
    expect(result.rounds.map((r) => [r.nodeId, r.round, r.sessionId, r.latest])).toEqual([
      ['req-review', 1, 'old-session', false],
      ['req-review', 2, 'new-session', true],
    ])
    expect(result.rounds[0]).toMatchObject({ finishedAt: 1500, summary: '第一轮：需求基本清楚' })

    // 再调一次幂等（已写进 nodeHistory，不再算缺失）
    const again = await post('/api/alflow/command', { op: 'ticket.nodeRounds', input: { ticketId } })
    expect((again.body.result as { backfilled: number }).backfilled).toBe(0)
    const state = await call('/api/alflow/state')
    const saved = (state.body.state as { tickets: Array<{ id: string; nodeHistory?: unknown[] }> }).tickets.find((t) => t.id === ticketId)!
    expect(saved.nodeHistory).toHaveLength(1)

    // 按轮回放第 1 轮（不传 round 读最新一轮）
    const r1 = await post('/api/alflow/command', { op: 'ticket.readNodeSession', input: { ticketId, nodeId: 'req-review', round: 1 } })
    expect(r1.body.result).toMatchObject({ round: 1, sessionId: 'old-session' })
    const latest = await post('/api/alflow/command', { op: 'ticket.readNodeSession', input: { ticketId, nodeId: 'req-review' } })
    expect(latest.body.result).toMatchObject({ round: 2, sessionId: 'new-session' })
    const missing = await post('/api/alflow/command', { op: 'ticket.readNodeSession', input: { ticketId, nodeId: 'req-review', round: 7 } })
    expect(missing.status).toBe(404)
    expect((missing.body.error as { message: string }).message).toMatch(/第 7 轮/)

    // 重启（新的 store 实例从磁盘读）后历史还在：加载时的字段白名单不能把 nodeHistory 过滤掉
    apply(ctx as never, { root })
    await new Promise((r) => setTimeout(r, 50))
    const afterRestart = await call('/api/alflow/state')
    const reloaded = (afterRestart.body.state as { tickets: Array<{ id: string; nodeHistory?: unknown[] }> }).tickets.find((t) => t.id === ticketId)!
    expect(reloaded.nodeHistory).toHaveLength(1)
  })

  it('automation.bind 命令入口从 schedule 目录取 target.sessionId（#163 §4.4 ③，不新增 UI）', async () => {
    const project = await post('/api/alflow/command', { op: 'project.create', input: { name: '自动化登记' } })
    const projectId = (project.body.result as { id: string }).id
    const target = 'session-11111111-2222-4333-8444-555555555555'
    ctx.get = (name: string) =>
      name === 'schedule'
        ? { catalog: async () => [{ id: 'sch-host-auto', target: { kind: 'new_once', sessionId: target } }] }
        : undefined
    const bound = await post('/api/alflow/command', {
      op: 'automation.bind',
      input: { projectId, scheduleId: 'sch-host-auto', workflowId: undefined },
    })
    expect(bound.body.ok).toBe(true)
    const state = (await call('/api/alflow/state')).body.state as {
      projects: Array<{ id: string; automations?: Array<{ scheduleId: string; sessionId?: string }> }>
    }
    expect(
      state.projects.find((p) => p.id === projectId)?.automations?.find((a) => a.scheduleId === 'sch-host-auto')?.sessionId,
    ).toBe(target)
    // automation.list 暴露登记状态 + targetSessionId
    const listed = await post('/api/alflow/command', { op: 'automation.list', input: { projectId } })
    const item = (listed.body.result as { automations: Array<Record<string, unknown>> }).automations.find((a) => a.id === 'sch-host-auto')!
    expect(item.sessionRegistered).toBe(true)
    expect(item.sessionPending).toBe(false)
    expect(item.sessionId).toBe(target)
    expect(item.targetSessionId).toBe(target)
    // 目录没给出 target.sessionId → 绑定照存，sessionPending=true
    ctx.get = (name: string) => (name === 'schedule' ? { catalog: async () => [] } : undefined)
    const pending = await post('/api/alflow/command', {
      op: 'automation.bind',
      input: { projectId, scheduleId: 'sch-host-pending' },
    })
    expect(pending.body.ok).toBe(true)
    ctx.get = (name: string) =>
      name === 'schedule' ? { catalog: async () => [{ id: 'sch-host-pending', title: '待登记会话' }] } : undefined
    const listed2 = await post('/api/alflow/command', { op: 'automation.list', input: { projectId } })
    const item2 = (listed2.body.result as { automations: Array<Record<string, unknown>> }).automations.find((a) => a.id === 'sch-host-pending')!
    expect(item2.bound).toBe(true)
    expect(item2.sessionRegistered).toBe(false)
    expect(item2.sessionPending).toBe(true)
  })

  it('automation.bind 命令入口校验 sessionId：非字符串 / 与目录不一致 / 认不出 → 422，不落库', async () => {
    const project = await post('/api/alflow/command', { op: 'project.create', input: { name: '自动化校验' } })
    const projectId = (project.body.result as { id: string }).id
    const target = 'session-11111111-2222-4333-8444-555555555555'
    const wrong = 'session-22222222-3333-4444-8555-666666666666'
    ctx.get = (name: string) =>
      name === 'schedule'
        ? { catalog: async () => [{ id: 'sch-host-r3', target: { kind: 'new_once', sessionId: target } }] }
        : undefined
    for (const bad of [12345, { a: 1 }, true, [target]]) {
      const r = await post('/api/alflow/command', {
        op: 'automation.bind',
        input: { projectId, scheduleId: 'sch-host-r3', sessionId: bad },
      })
      expect(r.status).toBe(422)
      expect((r.body.error as { code: string }).code).toBe('invalid_session_id')
    }
    const mismatch = await post('/api/alflow/command', {
      op: 'automation.bind',
      input: { projectId, scheduleId: 'sch-host-r3', sessionId: wrong },
    })
    expect(mismatch.status).toBe(422)
    expect((mismatch.body.error as { code: string }).code).toBe('automation_session_mismatch')
    const unknown = await post('/api/alflow/command', {
      op: 'automation.bind',
      input: { projectId, scheduleId: 'sch-host-other', sessionId: 'not-a-session' },
    })
    expect(unknown.status).toBe(422)
    expect((unknown.body.error as { code: string }).code).toBe('automation_session_unverifiable')
    const state = (await call('/api/alflow/state')).body.state as {
      projects: Array<{ id: string; automations?: unknown[] }>
    }
    expect(state.projects.find((p) => p.id === projectId)?.automations).toBeUndefined()
    const accepted = await post('/api/alflow/command', {
      op: 'automation.bind',
      input: { projectId, scheduleId: 'sch-host-r3', sessionId: target },
    })
    expect(accepted.body.ok).toBe(true)
  })

})
