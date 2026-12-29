// #11 P2：list_tickets 瘦身、副作用 hold 精确化、基线同步提示、预览滞后可见、收件箱留言合并。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import { registerAlflowTools, slimTicketForTool, summaryTicket, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { createToolEffectWatcher } from '../src/runtime/effects'
import { RuntimeStore } from '../src/runtime/store'
import { syncBaseBranch } from '../src/git/worktree'
import { createBareRemote, git } from './helpers/git-fixture'
import { FakeRuntime } from './helpers/fake-env-runtime'

const flow: WorkflowDef = {
  templateId: 't-p2',
  name: 'p2 flow',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'qa', title: '功能测试', assigneeRole: 'tester', gate: true, requiresPreview: true },
    { id: 'ship', title: '完成' },
  ],
  edges: [{ from: 'req-review', to: 'qa' }, { from: 'qa', to: 'ship' }],
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as { name: string; execute(args: any, exec: any): Promise<any> }
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-p2-'))
  store = createStore(root)
  service = new WorkbenchService(store, () => clock.t)
  clock = { t: Date.now() }
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-p2' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const exec = (sessionId = 'main-1') => ({ agent: { sessionId }, signal: new AbortController().signal })

describe('P2-9 list_tickets 瘦身', () => {
  it('AC-9-1 10 张各含 200 条执行记录的票：默认摘要 < 100KB；full=true < 300KB 且不含 executionRecords；include executionRecords + recordsLimit=50 返回恰好 50 条并可翻页', async () => {
    for (let i = 0; i < 10; i++) {
      const ticket = await service.createTicket({ projectId, title: `票 ${i}`, description: 'x'.repeat(2000) })
      await store.update((state) => {
        const current = state.tickets.find((t) => t.id === ticket.id)!
        current.executionRecords = Array.from({ length: 200 }, (_, n) => ({
          id: `${ticket.id}-${n}`,
          nodeId: 'req-review',
          round: 1,
          kind: 'text' as const,
          text: `记录 ${n} ${'内容'.repeat(60)}`,
          at: n + 1,
        }))
        current.nodeHistory = Array.from({ length: 20 }, (_, n) => ({ nodeId: 'req-review', agentName: `t-${ticket.number}-req-review-${n}`, sessionId: `s-${n}`, startedAt: n, round: n + 1, summary: 's'.repeat(500) }))
      })
    }
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const tool = tools.registered.get('alflow_list_tickets')!
    const size = (r: unknown) => Buffer.byteLength(JSON.stringify(r), 'utf8')
    const summary = await tool.execute({ projectId }, exec())
    expect(size(summary)).toBeLessThan(100_000)
    const full = await tool.execute({ projectId, full: true }, exec())
    expect(size(full)).toBeLessThan(300_000)
    expect(JSON.stringify(full)).not.toContain('"executionRecords"')
    expect(JSON.stringify(full)).not.toContain('"nodeHistory"')
    const page1 = await tool.execute({ projectId, full: true, include: ['executionRecords'], recordsLimit: 50 }, exec())
    const first = page1.tickets[0]
    expect(first.executionRecords).toHaveLength(50)
    expect(first.executionRecordsTotal).toBe(200)
    // 默认取最新 50 条（offset 0 = 末尾）。
    expect(first.executionRecords[0].id.endsWith('-150')).toBe(true)
    expect(first.executionRecords.at(-1).id.endsWith('-199')).toBe(true)
    const page2 = await tool.execute({ projectId, full: true, include: ['executionRecords', 'rounds'], recordsLimit: 50, recordsOffset: 50 }, exec())
    expect(page2.tickets[0].executionRecords[0].id.endsWith('-100')).toBe(true)
    expect(page2.tickets[0].executionRecords.at(-1).id.endsWith('-149')).toBe(true)
    expect(page2.tickets[0].nodeHistory).toHaveLength(20)
    // 纯函数：heavy 字段默认剥离，remoteExecutionStatus / handoffReadiness 保留。
    const slim = slimTicketForTool({ ...summary.tickets[0], executionRecords: [{ id: 'a' }], nodeHistory: [], handoffReadiness: { ready: true } } as never, { include: new Set(), recordsLimit: 50, recordsOffset: 0 })
    expect(slim).not.toHaveProperty('executionRecords')
    expect(slim).not.toHaveProperty('nodeHistory')
    expect(slim.handoffReadiness).toEqual({ ready: true })
    expect(Object.keys(summaryTicket(summary.tickets[0] as never))).toEqual(['id', 'number', 'title', 'status', 'updatedAt', 'parentId', 'assigneeRole', 'priority'])
  })
})

describe('P2-11 副作用 hold 精确化', () => {
  it('AC-11-2 worktree 内 git commit（exit≠0 且 HEAD 取证失败）→ reconciled / unknown_local，之后同会话 commit / push 不被拦截；git push 的未知结果仍产生 hold', async () => {
    const runtimeStore = new RuntimeStore(await mkdtemp(join(tmpdir(), 'alflow-effects-p2-')))
    // 取证失败：inspectGit 返回 undefined（cd 失败等导致 cwd 解析到错误目录）。
    const watcher = createToolEffectWatcher({ store: runtimeStore, probe: { inspectGit: async () => undefined }, now: () => clock.t })
    const failedCommit = await watcher.wrap({
      name: 'bash',
      callId: 'commit-1',
      arguments: { command: "cd /wrong/path && git commit --amend --no-edit" },
      agent: { id: 's1' },
    }, async () => ({ isError: false, value: { exitCode: 128 }, content: [{ type: 'text', text: 'fatal: not a git repository' }] }))
    expect(failedCommit).toBeDefined()
    const effect = Object.values((await runtimeStore.read()).effects)[0]!
    expect(effect.state).toBe('reconciled')
    expect(effect.confirmation?.outcome).toBe('unknown_local')
    // 之后同会话 commit / push 不被拦截。
    let dispatched = 0
    await watcher.wrap({ name: 'bash', callId: 'commit-2', arguments: { command: 'git commit -m x', workdir: '/repo/a' }, agent: { id: 's1' } }, async () => { dispatched++; return { isError: false, value: { exitCode: 0 } } })
    await watcher.wrap({ name: 'bash', callId: 'push-1', arguments: { command: 'git push origin main', workdir: '/repo/a' }, agent: { id: 's1' } }, async () => { dispatched++; return { isError: false, value: { exitCode: 0 } } })
    expect(dispatched).toBe(2)
    // push 的未知结果（exit≠0 且远端 HEAD 不可读）仍是 hold：同仓库同目标再 push 被拦。
    await watcher.wrap({ name: 'bash', callId: 'push-unknown', arguments: { command: 'git push origin main', workdir: '/repo/a' }, agent: { id: 's1' } }, async () => ({ isError: false, value: { exitCode: 1 }, content: [{ type: 'text', text: 'fatal: unable to access' }] }))
    const effects = Object.values((await runtimeStore.read()).effects)
    expect(effects.find((e) => e.callId === 'push-unknown')?.state).toBe('unknown')
    await expect(watcher.wrap({ name: 'bash', callId: 'push-again', arguments: { command: 'git push origin main', workdir: '/repo/a' }, agent: { id: 's1' } }, async () => ({ isError: false }))).rejects.toThrow(/同.*副作用|结果未确认/)
  })
})

describe('P2-12 基线同步提示', () => {
  it('AC-12-1 无 origin：baseSource=local 且 syncWarning 含原因；本地 main 落后 origin 2 个提交：syncWarning 含「落后 2 个提交」', async () => {
    const noOrigin = join(root, 'no-origin')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    await run('git', ['init', '-q', '-b', 'main'], { cwd: noOrigin }).catch(async () => {
      const { mkdir } = await import('node:fs/promises')
      await mkdir(noOrigin, { recursive: true })
      await run('git', ['init', '-q', '-b', 'main'], { cwd: noOrigin })
    })
    const local = await syncBaseBranch(noOrigin, 'main')
    expect(local.source).toBe('local')
    expect(local.warning).toContain('没有配置 origin')
    // 有 origin，且本地 main 落后 origin 2 个提交。
    const { bare } = await createBareRemote(root, 'behind')
    const checkout = join(root, 'behind-checkout')
    await run('git', ['clone', '-q', bare, checkout])
    const other = join(root, 'behind-other')
    await run('git', ['clone', '-q', bare, other])
    await git(other, ['config', 'user.email', 't@t'])
    await git(other, ['config', 'user.name', 't'])
    for (const n of [1, 2]) {
      await writeFile(join(other, `r${n}.txt`), `release ${n}\n`)
      await git(other, ['add', '.'])
      await git(other, ['commit', '-qm', `release ${n}`])
    }
    await git(other, ['push', '-q', 'origin', 'main'])
    const synced = await syncBaseBranch(checkout, 'main')
    expect(synced.source).toBe('origin')
    expect(synced.remoteAhead).toBe(2)
    expect(synced.warning).toContain('落后 2 个提交')
    // prepareWorktree 把它带到返回与 worktree 引用上。
    const project = await service.createProject({ name: '落后项目', repoPath: checkout, defaultWorkflowId: 't-p2' })
    const ticket = await service.createTicket({ projectId: project.id, title: '基线', creatorSessionId: 'main-1' })
    const r = await service.prepareWorktree(ticket.id, undefined, { syncBase: true })
    expect(r.baseSource).toBe('origin')
    expect(r.syncWarning).toContain('落后 2 个提交')
    expect(r.repositories[0]).toMatchObject({ id: 'primary', baseSource: 'origin', baseBehind: 2 })
    expect(r.repositories[0]!.syncWarning).toContain('落后 2 个提交')
    const current = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(current.worktree).toMatchObject({ baseSource: 'origin', baseBehind: 2 })
    expect(current.worktree?.baseCommit).toMatch(/^[0-9a-f]{7,12}$/)
    // launch prompt 提示子代理先向 main 报告。
    await store.update((state) => { state.obligations = [] })
    const d = await service.dispatch({ ticketId: ticket.id, nodeId: 'req-review', orchestratorSessionId: 'main-1', actor: 'host' })
    expect(d.launch.prompt).toContain('# 基线提示')
    expect(d.launch.prompt).toContain('落后 origin 2 个提交')
    expect(d.task.context.repositories?.[0]).toMatchObject({ id: 'primary', baseCommit: current.worktree!.baseCommit })
  })
})

describe('P2-13 预览 commit 滞后可见', () => {
  it('AC-13-1 HEAD 前进 1 个提交后 alflow_env_status 返回 preview.stale=true 且含 headCommit / previewCommit；deploy_preview 复用时也带 stale', async () => {
    const { bare } = await createBareRemote(root, 'preview')
    const checkout = join(root, 'preview-checkout')
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    await run('git', ['clone', '-q', bare, checkout])
    await git(checkout, ['config', 'user.email', 't@t'])
    await git(checkout, ['config', 'user.name', 't'])
    const project = await service.createProject({ name: '预览项目', repoPath: checkout, defaultWorkflowId: 't-p2' })
    const ticket = await service.createTicket({ projectId: project.id, title: '预览滞后', creatorSessionId: 'main-1' })
    await store.update((state) => {
      state.obligations = []
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'qa'
      current.nodeSessions = {}
      current.worktree = { path: checkout, branch: 'main', base: 'main' }
      const head = state.tickets.find(() => true) // placeholder to keep types simple
      void head
    })
    const head0 = await git(checkout, ['rev-parse', 'HEAD'])
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.env = { status: 'active', requestedAt: 1, services: [], preview: { runId: 'run-1', branch: 'main', commit: head0, startedAt: 1, readyAt: 2 } }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    // deploy_preview 复用现成预览（HEAD 未变）时不重部署，并报告 stale=false。
    service.setEnvRuntime(new FakeRuntime({ t: clock.t }))
    service.setPaths({ root })
    await store.update((state) => {
      state.projects.find((p) => p.id === project.id)!.envTemplate = { portPool: { from: 8700, count: 2 }, services: [{ name: 'site', start: 'serve-out --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health' }] }
    })
    const reusedFresh = await service.deployPreview(ticket.id, { actor: 'main' })
    expect(reusedFresh.reused).toBe(true)
    expect(reusedFresh.stale).toEqual({ runId: 'run-1', previewCommit: head0, headCommit: head0, stale: false, staleRepositories: [] })
    const fresh = await tools.registered.get('alflow_env_status')!.execute({ ticketId: ticket.id }, exec())
    expect(fresh.preview).toEqual({ runId: 'run-1', previewCommit: head0, headCommit: head0, stale: false, staleRepositories: [] })
    // HEAD 前进 1 个提交。
    await writeFile(join(checkout, 'new.txt'), 'new\n')
    await git(checkout, ['add', '.'])
    await git(checkout, ['commit', '-qm', 'feat: after preview'])
    const head1 = await git(checkout, ['rev-parse', 'HEAD'])
    const stale = await tools.registered.get('alflow_env_status')!.execute({ ticketId: ticket.id }, exec())
    expect(stale.preview).toEqual({ runId: 'run-1', previewCommit: head0, headCommit: head1, stale: true, staleRepositories: ['primary'] })
    // 显式 deploy_preview 才重建到新 HEAD；重建后 stale 消失。
    const rebuilt = await service.deployPreview(ticket.id, { actor: 'main' })
    expect(rebuilt.reused).toBe(false)
    expect(rebuilt.waiting).toBe(false)
    const after = await tools.registered.get('alflow_env_status')!.execute({ ticketId: ticket.id }, exec())
    expect(after.preview).toEqual({ runId: expect.any(String), previewCommit: head1, headCommit: head1, stale: false, staleRepositories: [] })
  })
})

describe('P2-14 收件箱留言合并', () => {
  it('AC-14-1（#130）：节点 3 次 review 留言按事实合并进 main.child_question（mergedCount=3、正文为第 3 条）；info 只留 log、逐条不合并', async () => {
    const ticket = await service.createTicket({ projectId, title: '留言合并', creatorSessionId: 'main-1' })
    await store.update((state) => {
      state.obligations = []
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.nodeSessions = { 'req-review': { agentName: 't-1-req-review-1', sessionId: 'pm-session', startedAt: clock.t, round: 1, state: 'running' } }
    })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const notify = tools.registered.get('alflow_notify_user')!
    const nodeReview = (title: string, message: string) => ({
      ticketId: ticket.id, title, message, kind: 'review',
      whatUserMustDo: '查看评审结论并回复', action: { label: '回复', target: { focus: 'reply' } },
    })
    const r1 = await notify.execute(nodeReview('评审进行中', '第一条'), exec('pm-session'))
    expect(r1.inbox).toMatchObject({ messageType: 'main.child_question', recipient: 'main', status: 'pending' })
    clock.t += 5 * 60_000
    const r2 = await notify.execute(nodeReview('评审快好了', '第二条'), exec('pm-session'))
    expect(r2.inbox.id).toBe(r1.inbox.id)
    clock.t += 10 * 60_000
    const r3 = await notify.execute(nodeReview('评审完成', '第三条'), exec('pm-session'))
    expect(r3.inbox.id).toBe(r1.inbox.id)
    const queue = (await service.read()).state.inbox!.filter((e) => e.ticketId === ticket.id && e.messageType === 'main.child_question')
    expect(queue).toHaveLength(1)
    expect(queue[0]).toMatchObject({ mergedCount: 3, revision: 3, title: '评审完成', recipient: 'main' })
    expect(queue[0]!.detail).toContain('第三条')
    expect(queue[0]!.detail).not.toContain('上一条')
    // #130：节点子代理的 review/feedback 都统一进 main.child_question（kind 只作 legacy 兼容标记），同事实继续合并。
    const other = await notify.execute({
      ticketId: ticket.id, title: '请确认方向', message: '另一类', kind: 'feedback',
      whatUserMustDo: '确认方向', action: { label: '去确认', target: { focus: 'confirm' } },
    }, exec('pm-session'))
    expect(other.inbox.messageType).toBe('main.child_question')
    const queueAfter = (await service.read()).state.inbox!.filter((e) => e.ticketId === ticket.id && e.messageType === 'main.child_question')
    expect(queueAfter).toHaveLength(1)
    expect(queueAfter[0]).toMatchObject({ mergedCount: 4 })
    // info 只留 log.progress：逐条留痕，不合并、不进用户收件箱/main 队列。
    const infoArgs = (title: string, message: string) => ({ ticketId: ticket.id, title, message, kind: 'info' })
    await notify.execute(infoArgs('进展一', 'm1'), exec('pm-session'))
    await notify.execute(infoArgs('进展二', 'm2'), exec('pm-session'))
    await notify.execute(infoArgs('main 1', 'm3'), exec('main-1'))
    const logs = (await service.read()).state.inbox!.filter((e) => e.ticketId === ticket.id && e.messageType === 'log.progress')
    expect(logs).toHaveLength(3)
    expect(logs.every((e) => e.recipient === 'log' && e.status === 'resolved')).toBe(true)
    expect(await service.listInbox()).toEqual([])
    expect(await service.listMainQueue({ ticketId: ticket.id })).toHaveLength(1)
  })
})
