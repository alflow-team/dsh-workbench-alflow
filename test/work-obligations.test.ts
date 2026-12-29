import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { ServiceError, WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import { shouldBlockDirectSubagentCall } from '../src/host/subagent-dispatch-context'
import { startNodeSubagent } from '../src/host/subagent-dispatch'

const flow: WorkflowDef = {
  templateId: 't-obligation',
  name: 'obligation',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa-testing', title: '质量验收', assigneeRole: 'tester', gate: true },
    { id: 'review', title: '代码审查', assigneeRole: 'code_reviewer' },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
    { id: 'merge', title: '代码合并', assigneeRole: 'developer', opens_pr: true },
  ],
  edges: [
    { from: 'dev', to: 'qa-testing' },
    { from: 'qa-testing', to: 'review' },
    { from: 'review', to: 'user-acceptance' },
    { from: 'user-acceptance', to: 'merge' },
    { from: 'merge', to: 'done' },
  ],
}

const reviewFlow: WorkflowDef = {
  templateId: 't-obligation-review',
  name: 'review obligation',
  version: '1',
  steps: [
    { id: 'req-review', title: '需求评审', assigneeRole: 'product_manager' },
    { id: 'delivered', title: '完成' },
  ],
  edges: [{ from: 'req-review', to: 'delivered' }],
}

const git = async (cwd: string, args: string[]) => (
  await promisify(execFile)('git', args, { cwd })
).stdout.trim()

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-obligation-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-obligation' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('宿主持久工作项', () => {
  it('首次启动恢复钩子失败后，后续 worker 周期会继续重试，不会永久跳过恢复', async () => {
    let calls = 0
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => undefined,
      bootAfterMs: null,
      intervalMs: null,
      beforeFirstRun: async () => {
        calls++
        if (calls === 1) throw new Error('运行状态锁等待超时。')
      },
      log: () => undefined,
      warn: () => undefined,
    })
    await expect(worker.runOnce(1)).rejects.toThrow(/锁等待超时/)
    await expect(worker.runOnce(1)).resolves.toBeDefined()
    expect(calls).toBe(2)
    worker.dispose()
  })

  it('main 绕过宿主直接启动 AlFlow 子代理会被拦截；无关 helper 在没有待派发项时仍可使用', () => {
    expect(shouldBlockDirectSubagentCall({
      toolName: 'subagent',
      args: { name: 't-113-req-review-1' },
      hasPendingHostDispatch: false,
    })).toBe(true)
    expect(shouldBlockDirectSubagentCall({
      toolName: 'subagent',
      args: { name: 'generic-helper' },
      hasPendingHostDispatch: true,
    })).toBe(true)
    expect(shouldBlockDirectSubagentCall({
      toolName: 'subagent',
      args: { name: 'generic-helper' },
      hasPendingHostDispatch: false,
    })).toBe(false)
  })

  it('新建任务与 dispatch 工作项在同一次 Store 写里落盘，重启后仍存在', async () => {
    const created = await service.createTicket({
      projectId,
      title: '自动开工',
      creatorSessionId: 'session-main',
    })
    const first = await store.read()
    const item = first.state.obligations?.find((entry) => entry.ticketId === created.id && entry.kind === 'dispatch')
    expect(item).toMatchObject({
      nodeId: 'dev',
      state: 'pending',
      orchestratorSessionId: 'session-main',
    })

    const reopened = new WorkbenchService(createStore(root))
    const second = await reopened.read()
    expect(second.state.obligations?.find((entry) => entry.id === item!.id)).toMatchObject({
      ticketId: created.id,
      state: 'pending',
    })
  })

  it('worktree 初始化待确认会保持唯一人工阻塞，不会每 4 秒重复写同一条活动', async () => {
    let now = Date.now() + 1_000
    const project = await service.createProject({
      name: '需要确认初始化',
      repoPath: root,
      defaultWorkflowId: 't-obligation',
    })
    await store.update((state) => {
      state.projects.find((item) => item.id === project.id)!.setupCommands = ['echo setup']
    })
    const ticket = await service.createTicket({
      projectId: project.id,
      title: '等待用户确认环境命令',
      creatorSessionId: 'session-main',
    })
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => undefined,
      now: () => now,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    const matchingComments = async () => (
      (await service.read()).state.activities.filter((activity) => (
        activity.ticketId === ticket.id
        && activity.type === 'comment'
        && activity.text.startsWith('派发前需要处理环境：')
      ))
    )
    const matchingInbox = async () => (
      (await service.read()).state.inbox?.filter((event) => (
        event.ticketId === ticket.id
        && event.messageType === 'main.result_missing'
        && event.detail?.startsWith('派发前无法准备 worktree：')
      )) ?? []
    )

    await worker.runOnce(2)
    expect(await matchingComments()).toHaveLength(1)
    const inbox = await matchingInbox()
    expect(inbox).toHaveLength(1)
    expect(inbox[0]).toMatchObject({ recipient: 'main', status: 'pending' })
    expect(inbox[0]?.read).toBe(false)
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.waitReason).toBe('waiting_human')

    await service.markInboxRead([inbox[0]!.id])
    now += 4_000
    await worker.runOnce(2)
    now += 4_000
    await worker.runOnce(2)

    expect(await matchingComments()).toHaveLength(1)
    // #130：main 本地已读不回隐藏 pending；重复派发不新增同 fact 记录。
    expect((await matchingInbox())[0]).toMatchObject({ read: true, status: 'pending', recipient: 'main' })
    expect(await service.listMainQueue()).toHaveLength(1)
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.waitReason).toBe('waiting_human')
    worker.dispose()
  })

  it('周期对账无变化时不递增 store revision，也不会触发看板全量刷新', async () => {
    await service.createTicket({ projectId, title: '已排队', creatorSessionId: 'session-main' })
    await service.syncWorkObligations()
    const before = await store.snapshot()
    const result = await service.syncWorkObligations()
    const after = await store.snapshot()
    expect(result).toEqual({ created: 0, closed: 0 })
    expect(after.revision).toBe(before.revision)
    expect(after.state).toBe(before.state)
  })

  it('非执行设备不会为本机没有会话的远端任务补建工作项，也不会执行本地残留副本', async () => {
    const ticket = await service.createTicket({ projectId, title: '由 Mac 执行的任务' })
    await store.update((state) => {
      state.obligations = []
      const current = state.tickets.find((item) => item.id === ticket.id)!
      current.status = 'dev'
      current.nodeSessions = {}
      current.sessionId = undefined
      current.executionDeviceId = 'device-owner'
      current.executionState = 'idle'
    })

    const owner = await service.syncWorkObligations({ localDeviceId: 'device-owner' })
    expect(owner.created).toBeGreaterThan(0)
    expect((await service.read()).state.obligations?.some((item) => (
      item.ticketId === ticket.id && item.state === 'pending'
    ))).toBe(true)

    const follower = await service.syncWorkObligations({ localDeviceId: 'device-follower' })
    expect(follower.closed).toBeGreaterThan(0)
    const after = (await service.read()).state
    expect(after.obligations?.filter((item) => item.ticketId === ticket.id && item.state !== 'done')).toEqual([])
    expect(after.tickets.find((item) => item.id === ticket.id)?.waitReason).toBeUndefined()

    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => undefined,
      getLocalDeviceId: () => 'device-follower',
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await expect(worker.runOnce(1)).resolves.toEqual({ processed: 0, pending: 0 })
    expect((await service.read()).state.tickets.find((item) => item.id === ticket.id)?.waitReason).toBeUndefined()
    worker.dispose()
  })

  it('requiresEnv 节点等待环境时会冻结历史 pending/leased 工作项，避免旧副本继续重复建库', async () => {
    const ticket = await service.createTicket({
      projectId,
      title: '环境失败不再自动重试',
      creatorSessionId: 'session-main',
    })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticket.id)!
      // P0-2：只有 requiresPreview / requiresEnv 的节点才受环境闸门约束。
      for (const t of state.tickets) {
        const step = t.workflowSteps.find((s) => s.id === 'dev')
        if (step) step.requiresEnv = true
      }
      current.waitReason = undefined
      current.env = { status: 'provisioning', requestedAt: 1 }
      state.obligations ??= []
      const base = state.obligations[0]!
      state.obligations.push(
        {
          ...base,
          id: 'pending-env-retry',
          dedupeKey: 'pending-env-retry',
          state: 'pending',
          availableAt: 0,
        },
        {
          ...base,
          id: 'leased-env-retry',
          dedupeKey: 'leased-env-retry',
          state: 'leased',
          leasedBy: 'old-worker',
          leaseUntil: 0,
          availableAt: 0,
        },
      )
    })

    await service.syncWorkObligations({ now: 10_000 })
    const frozen = (await service.read()).state.obligations ?? []
    expect(frozen.filter((item) => item.ticketId === ticket.id).every((item) => item.state === 'waiting_user')).toBe(true)
    expect(frozen.filter((item) => item.ticketId === ticket.id).every((item) => item.manualOnly === true)).toBe(true)
    await expect(service.claimWorkObligation('new-worker', { now: 10_000 })).resolves.toBeUndefined()
  })

  it('自动建票与 main 的 alflow_dispatch 共用同一 dedupeKey，重复请求不会生成第二个派发工作项', async () => {
    const ticket = await service.createTicket({ projectId, title: '不重复派发', creatorSessionId: 'session-main' })
    const first = await service.queueDispatch({
      ticketId: ticket.id,
      nodeId: 'dev',
      orchestratorSessionId: 'session-main',
      actor: 'main',
    })
    const second = await service.queueDispatch({
      ticketId: ticket.id,
      nodeId: 'dev',
      orchestratorSessionId: 'session-main',
      actor: 'main',
    })
    const items = ((await service.read()).state.obligations ?? [])
      .filter((item) => item.ticketId === ticket.id && item.nodeId === 'dev')
    expect(first.queued).toBe(false)
    expect(second.queued).toBe(false)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      dedupeKey: first.dedupeKey,
      kind: 'dispatch',
      state: 'pending',
    })
  })

  it('历史票同步只从当前节点/当前轮次生成工作项：未派发→dispatch、未绑定→recover、pass→advance、缺验收的 merge 归入 waiting_user（零动作）', async () => {
    const created = await Promise.all([
      service.createTicket({ projectId, title: '#113 未派发', creatorSessionId: 'session-main' }),
      service.createTicket({ projectId, title: '#111 未绑定', creatorSessionId: 'session-main' }),
      service.createTicket({ projectId, title: '#79 QA pass', creatorSessionId: 'session-main' }),
      service.createTicket({ projectId, title: '#100 缺验收 merge', creatorSessionId: 'session-main' }),
      service.createTicket({ projectId, title: '#85 用户验收', creatorSessionId: 'session-main' }),
      service.createTicket({ projectId, title: '#87 正在跑', creatorSessionId: 'session-main' }),
    ])
    const [unstarted, unbound, passed, merge, userGate, running] = created as [
      typeof created[0], typeof created[0], typeof created[0], typeof created[0], typeof created[0], typeof created[0],
    ]
    await store.update((state) => {
      state.obligations = []
      const update = (id: string, patch: (ticket: (typeof state.tickets)[number]) => void) => {
        const ticket = state.tickets.find((entry) => entry.id === id)!
        patch(ticket)
      }
      update(unstarted.id, (ticket) => {
        ticket.status = 'dev'
        ticket.nodeSessions = {}
      })
      update(unbound.id, (ticket) => {
        ticket.status = 'dev'
        ticket.nodeSessions = {
          dev: { agentName: 't-unbound-dev-1', sessionId: '', bindPending: true, startedAt: 1000, round: 1, state: 'running' },
        }
      })
      update(passed.id, (ticket) => {
        ticket.status = 'qa-testing'
        ticket.nodeSessions = {
          'qa-testing': {
            agentName: 't-pass-qa-1', sessionId: 'child-pass', startedAt: 1000, finishedAt: 2000,
            round: 1, state: 'settled', verdict: 'pass',
          },
        }
      })
      update(merge.id, (ticket) => {
        ticket.status = 'merge'
        ticket.nodeSessions = {}
        ticket.acceptance = undefined
        ticket.mergedAt = undefined
      })
      update(userGate.id, (ticket) => {
        ticket.status = 'user-acceptance'
        ticket.nodeSessions = {}
      })
      update(running.id, (ticket) => {
        ticket.status = 'dev'
        ticket.nodeSessions = {
          dev: { agentName: 't-run-dev-1', sessionId: 'child-running', startedAt: 1000, round: 1, state: 'running' },
        }
      })
      for (const ticket of state.tickets) ticket.createdAt = 500
    })

    const result = await service.syncWorkObligations({ isRunning: (sessionId) => sessionId === 'child-running' })
    // #112 §2.5：缺用户验收的 merge 是不可逆人工门禁——对账零动作（不建 decision），只归入 waiting_user。
    expect(result.created).toBe(3)
    const obligations = (await service.read()).state.obligations ?? []
    const byTicket = (id: string) => obligations.find((item) => item.ticketId === id)
    expect(byTicket(unstarted.id)).toMatchObject({ kind: 'dispatch', nodeId: 'dev' })
    expect(byTicket(unbound.id)).toMatchObject({ kind: 'recover', nodeId: 'dev' })
    expect(byTicket(passed.id)).toMatchObject({ kind: 'advance', targetNodeId: 'review', verdict: 'pass' })
    expect(byTicket(merge.id)).toBeUndefined()
    expect(byTicket(userGate.id)).toBeUndefined()
    expect(byTicket(running.id)).toBeUndefined()
    const snapshot = await service.orchestrationSnapshot()
    expect(snapshot.waiting_user).toEqual(expect.arrayContaining([
      expect.objectContaining({ ticketId: merge.id, gateKind: 'acceptance' }),
      expect.objectContaining({ ticketId: userGate.id, gateKind: 'acceptance' }),
    ]))
    expect(snapshot.stalled.some((item) => item.ticketId === merge.id)).toBe(false)
  })

  it('执行器升级后，旧版本普通工作项的 terminal failure 会自动重评一次；真正的用户决策不重跑', async () => {
    const retryable = await service.createTicket({ projectId, title: '代码升级后重试', creatorSessionId: 'session-main' })
    const decision = await service.createTicket({ projectId, title: '用户决策', creatorSessionId: 'session-main' })
    await store.update((state) => {
      state.obligations = [
        {
          id: 'old-failed',
          dedupeKey: 'old-failed',
          engineVersion: 2,
          ticketId: retryable.id,
          projectId,
          nodeId: 'dev',
          kind: 'dispatch',
          state: 'failed',
          reason: '旧执行器失败',
          attempts: 3,
          availableAt: 0,
          createdAt: 1,
          updatedAt: 1,
          lastError: 'unknown tool "subagent"',
        },
        {
          id: 'user-decision',
          dedupeKey: 'user-decision',
          engineVersion: 1,
          ticketId: decision.id,
          projectId,
          nodeId: 'dev',
          kind: 'decision',
          state: 'failed',
          reason: '必须用户处理',
          attempts: 3,
          availableAt: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ]
      const ticket = state.tickets.find((entry) => entry.id === retryable.id)!
      ticket.waitReason = 'waiting_human'
    })
    await service.syncWorkObligations()
    const after = (await service.read()).state
    expect(after.obligations?.find((entry) => entry.id === 'old-failed')).toMatchObject({
      state: 'pending',
      engineVersion: 5,
      attempts: 0,
    })
    expect(after.tickets.find((entry) => entry.id === retryable.id)?.waitReason).toBeUndefined()
    expect(after.obligations?.find((entry) => entry.id === 'user-decision')).toMatchObject({ state: 'failed' })
  })

  it('worker 直接调用 startActivation、以 parent delivery 通知原 main，并立即回填真实 sessionId', async () => {
    const ticket = await service.createTicket({ projectId, title: '宿主直接派发', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.waitReason = 'waiting_human'
      current.executionState = 'waiting_human'
      state.inbox ??= []
      state.inbox.push({
        id: 'old-dispatch-failure',
        type: 'agent_message',
        messageType: 'main.result_missing',
        recipient: 'main',
        status: 'pending',
        factKey: 'old-dispatch-failure',
        ticketId: ticket.id,
        ticketNumber: ticket.number,
        projectId,
        actor: 'host',
        detail: '自动执行连续失败 3 次：旧执行器错误',
        nodeId: 'dev',
        createdAt: 1,
        read: false,
      })
    })
    expect(await service.hasPendingHostDispatch('session-main')).toBe(true)
    const parent = {
      id: 'session-main',
      status: 'idle' as const,
      steer() {},
      followup() {},
    } as AgentLike
    const activations: Parameters<NonNullable<SubagentsLike['startActivation']>>[0][] = []
    const subagents: SubagentsLike = {
      async startActivation(spec) {
        activations.push(spec)
        return {
          childId: 'child-started-by-host',
          name: spec.name ?? 'unnamed',
          messageId: 'msg-1',
          result: Promise.resolve({ ok: true }),
          dispose: async () => undefined,
        }
      },
    }
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => id === 'session-main' ? parent : undefined }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parent }) }),
      getSubagents: () => subagents,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    const result = await worker.runOnce(1)
    worker.dispose()
    expect(result.processed).toBe(1)
    expect(activations).toHaveLength(1)
    expect(activations[0]).toMatchObject({
      provider: 'spawn',
      parent,
      name: 't-1-dev-1',
      delivery: 'parent',
      prompt: [{ type: 'text', text: expect.stringContaining('宿主直接派发') }],
    })
    const after = await service.read()
    const current = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.nodeSessions?.dev?.sessionId).toBe('child-started-by-host')
    expect(current.waitReason).toBeUndefined()
    expect(current.executionState).toBe('running')
    // #130：宿主对账按条件关闭旧提醒（status），不改 read。
    expect(after.state.inbox?.find((event) => event.id === 'old-dispatch-failure')).toMatchObject({ status: 'resolved', read: false })
    expect(after.state.obligations?.find((entry) => entry.ticketId === ticket.id)).toMatchObject({ state: 'done' })
    expect(await service.hasPendingHostDispatch('session-main')).toBe(false)
  })

  it('需求评审等自定义写文件节点也在 ticket worktree 内启动，且默认 worktree 位于仓库 workspace 内', async () => {
    const repo = join(root, 'repo-with-docs')
    await mkdir(repo, { recursive: true })
    await git(repo, ['init', '-q', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'test@example.com'])
    await git(repo, ['config', 'user.name', 'Test'])
    await writeFile(join(repo, 'README.md'), '# test\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'init'])
    await service.importWorkflow(reviewFlow)
    const project = await service.createProject({
      name: '带文档交付的项目',
      repoPath: repo,
      defaultWorkflowId: reviewFlow.templateId,
    })
    const ticket = await service.createTicket({ projectId: project.id, title: 'PRD 落入任务分支', creatorSessionId: 'session-main' })
    await expect(startNodeSubagent({
      service,
      ticketId: ticket.id,
      nodeId: 'req-review',
    })).rejects.toThrow(/ticket worktree/)
    const parent = {
      id: 'session-main',
      status: 'idle' as const,
      steer() {},
      followup() {},
    } as AgentLike
    const activations: Parameters<NonNullable<SubagentsLike['startActivation']>>[0][] = []
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => id === 'session-main' ? parent : undefined }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parent }) }),
      getSubagents: () => ({
        async startActivation(spec) {
          activations.push(spec)
          return {
            childId: 'child-review-in-worktree',
            name: spec.name ?? 'unnamed',
            result: Promise.resolve({ ok: true }),
            dispose: async () => undefined,
          }
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    worker.dispose()

    const updated = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(updated.worktree?.path).toBe(join(repo, '.dsh-worktrees', 'alflow-workbench', project.id, `t-${ticket.number}`))
    expect(activations).toHaveLength(1)
    expect(activations[0]?.cwd).toBe(updated.worktree?.path)
    expect(await git(repo, ['status', '--short'])).toBe('')
  })

  it('当前节点只剩 superseded 旧轮时，worker 必须真正启动新一代而不是把工作项当成已完成', async () => {
    const ticket = await service.createTicket({ projectId, title: '取代旧轮后重新派发', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.nodeSessions = {
        dev: {
          agentName: 't-1-dev-1',
          sessionId: 'child-superseded',
          startedAt: 1000,
          round: 1,
          state: 'superseded',
          supersededAt: 1100,
        },
      }
    })
    const parent = {
      id: 'session-main',
      status: 'idle' as const,
      steer() {},
      followup() {},
    } as AgentLike
    let activations = 0
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => id === 'session-main' ? parent : undefined }),
      getSessionController: () => ({ resolveAgent: async () => ({ agent: parent }) }),
      getSubagents: () => ({
        async startActivation(spec) {
          activations += 1
          return {
            childId: 'child-new-round',
            name: spec.name ?? 'unnamed',
            result: Promise.resolve({ ok: true }),
            dispose: async () => undefined,
          }
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    worker.dispose()
    const after = (await service.read()).state
    expect(activations).toBe(1)
    expect(after.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions?.dev).toMatchObject({
      sessionId: 'child-new-round',
      round: 2,
      state: 'running',
    })
  })

  it('启动对账自愈：已绑定且运行中的当前轮次会收口旧派发失败提醒并清除 stale waiting_human', async () => {
    const ticket = await service.createTicket({ projectId, title: '旧等待态自愈', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.waitReason = 'waiting_human'
      current.executionState = 'waiting_human'
      current.nodeSessions = {
        dev: {
          agentName: 't-1-dev-1',
          sessionId: 'child-running',
          startedAt: 1000,
          round: 1,
          state: 'running',
        },
      }
      state.obligations = []
      state.inbox = [{
        id: 'stale-failure',
        type: 'agent_message',
        messageType: 'main.result_missing',
        recipient: 'main',
        status: 'pending',
        factKey: 'stale-failure',
        ticketId: ticket.id,
        ticketNumber: ticket.number,
        projectId,
        actor: 'host',
        detail: '自动执行连续失败 3 次：旧执行器损坏了 main session',
        nodeId: 'dev',
        createdAt: 1,
        read: false,
      }]
    })

    await service.syncWorkObligations({ isRunning: (sessionId) => sessionId === 'child-running' })
    const after = (await service.read()).state
    expect(after.tickets.find((entry) => entry.id === ticket.id)).toMatchObject({
      executionState: 'running',
      waitReason: undefined,
    })
    expect(after.inbox?.find((event) => event.id === 'stale-failure')).toMatchObject({ status: 'resolved', read: false })
  })

  it('周期对账会为被取代的旧轮生成新一代 dispatch，不被历史 done 工作项挡住', async () => {
    const ticket = await service.createTicket({ projectId, title: '旧轮死亡重派', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.nodeSessions = {
        dev: {
          agentName: 't-1-dev-1',
          sessionId: 'old-child',
          startedAt: current.createdAt,
          round: 1,
          state: 'superseded',
          supersededAt: current.createdAt + 10,
        },
      }
      const old = state.obligations?.find((entry) => entry.ticketId === ticket.id && entry.nodeId === 'dev')!
      old.state = 'done'
      old.attempts = 1
      old.dedupeKey = `dispatch:${ticket.id}:dev:${current.createdAt}:1:${current.createdAt}:superseded:${current.createdAt + 10}`
    })

    await service.syncWorkObligations()
    let pending = (await service.read()).state.obligations?.filter((entry) =>
      entry.ticketId === ticket.id && entry.kind === 'dispatch' && entry.state === 'pending') ?? []
    expect(pending).toHaveLength(1)
    expect(pending[0]?.dedupeKey).toContain(':1:')
    await service.syncWorkObligations()
    pending = (await service.read()).state.obligations?.filter((entry) =>
      entry.ticketId === ticket.id && entry.kind === 'dispatch' && entry.state === 'pending') ?? []
    expect(pending).toHaveLength(1)
  })

  it('流程升级后清理已失效的 merge-revert waiting_user 决策并重新派发', async () => {
    await service.importWorkflow({
      templateId: 't-recovery-flow',
      name: '恢复流程',
      version: '1',
      steps: [
        { id: 'merge-revert', title: '合并失败恢复', assigneeRole: 'ops' },
        { id: 'staging-deploy', title: '预发布部署', assigneeRole: 'developer' },
      ],
      edges: [{ from: 'merge-revert', to: 'staging-deploy' }],
    })
    const project = await service.createProject({ name: '恢复项目', defaultWorkflowId: 't-recovery-flow' })
    const ticket = await service.createTicket({ projectId: project.id, title: '恢复旧等待', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'merge-revert'
      current.waitReason = 'waiting_human'
      current.executionState = 'waiting_human'
      state.obligations = [{
        id: 'stale-recovery-decision',
        dedupeKey: 'decision:legacy',
        engineVersion: 0,
        ticketId: current.id,
        projectId: current.projectId,
        nodeId: 'merge-revert',
        kind: 'decision',
        state: 'waiting_user',
        reason: '合并前缺少绑定当前 commit 的用户验收记录',
        attempts: 1,
        availableAt: 0,
        createdAt: 1,
        updatedAt: 1,
      }]
      state.inbox = [{
        id: 'stale-recovery-action',
        type: 'user_action_required',
        messageType: 'main.result_missing',
        recipient: 'main',
        status: 'pending',
        factKey: 'stale-recovery-action',
        ticketId: current.id,
        ticketNumber: current.number,
        projectId: current.projectId,
        actor: 'host',
        detail: '需要处理：合并前缺少绑定当前 commit 的用户验收记录',
        nodeId: 'merge-revert',
        createdAt: 1,
        read: false,
      }]
    })

    await service.syncWorkObligations()
    const after = (await service.read()).state
    expect(after.tickets.find((entry) => entry.id === ticket.id)?.waitReason).toBeUndefined()
    // #130：决策提醒已归 main 队列；旧语义清理按条件关闭（status），不改 read，工作项恢复派发。
    expect(after.inbox?.find((event) => event.id === 'stale-recovery-action')).toMatchObject({ status: 'resolved', read: false })
    expect(after.obligations?.find((entry) => entry.id === 'stale-recovery-decision')?.state).toBe('done')
    expect(after.obligations?.some((entry) =>
      entry.ticketId === ticket.id && entry.kind === 'dispatch' && entry.state === 'pending')).toBe(true)
  })

  it('runtime recovery failure不再让票面轮次假装 running，重新交付后可恢复 running', async () => {
    const ticket = await service.createTicket({ projectId, title: '恢复状态同步', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.executionState = 'running'
      current.nodeSessions = {
        dev: {
          agentName: 't-1-dev-1',
          sessionId: 'child-recover',
          startedAt: 1000,
          round: 1,
          state: 'running',
        },
      }
    })
    const failed = await service.markNodeRecoveryInterrupted(ticket.id, 'dev', {
      round: 1,
      sessionId: 'child-recover',
      reason: '恢复预检失败：SessionFormatError',
      now: 2000,
    })
    expect(failed).toEqual({ marked: true, round: 1 })
    let current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.executionState).toBe('idle')
    expect(current.nodeSessions?.dev).toMatchObject({
      state: 'interrupted',
      interruptedAt: 2000,
      hostDispatchError: expect.stringContaining('SessionFormatError'),
    })

    await service.markNodeRunning(ticket.id, 'dev', 'child-recover')
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.executionState).toBe('running')
    expect(current.nodeSessions?.dev).toMatchObject({ state: 'running' })
    expect(current.nodeSessions?.dev?.interruptedAt).toBeUndefined()
    expect(current.nodeSessions?.dev?.hostDispatchError).toBeUndefined()
  })

  it('崩溃重试幂等：子代理已经创建但 worker 没来得及绑定，先从 catalog 找回，不再启动第二个', async () => {
    const ticket = await service.createTicket({ projectId, title: '派发后崩溃', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.nodeSessions = {
        dev: {
          agentName: 't-crash-dev-1',
          sessionId: '',
          startedAt: 1000,
          round: 1,
          state: 'running',
        },
      }
      const obligation = state.obligations?.find((entry) => entry.ticketId === ticket.id)!
      obligation.nodeId = 'dev'
      obligation.availableAt = 0
    })
    let activationCalls = 0
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => ({
        async startActivation() {
          activationCalls++
          throw new Error('不应启动第二个子代理')
        },
        listDescendants: async () => [{ id: 'child-already-created', kind: 'child', name: 't-crash-dev-1' }],
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(activationCalls).toBe(0)
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions?.dev?.sessionId).toBe('child-already-created')
    expect(after.state.obligations?.find((entry) => entry.ticketId === ticket.id)).toMatchObject({ state: 'done' })
  })

  it('startActivation 失败后重试沿用同一 round / agentName，不把一次派发变成两轮', async () => {
    const ticket = await service.createTicket({ projectId, title: '启动失败重试', creatorSessionId: 'session-main' })
    const parent = {
      id: 'session-main',
      status: 'idle' as const,
      steer() {},
      followup() {},
    } as AgentLike
    const names: string[] = []
    let calls = 0
    let clock = Date.now()
    const worker = createWorkObligationWorker({
      service,
      now: () => clock,
      getAgents: () => ({ get: (id) => id === 'session-main' ? parent : undefined }),
      getSessionController: () => undefined,
      getSubagents: () => ({
        async startActivation(spec) {
          names.push(spec.name ?? '')
          calls++
          if (calls === 1) throw new Error('temporary startup failure')
          return {
            childId: 'child-after-retry',
            name: spec.name ?? 'unnamed',
            result: Promise.resolve({ ok: true }),
            dispose: async () => undefined,
          }
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })

    await worker.runOnce(1)
    let after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions?.dev).toMatchObject({
      agentName: 't-1-dev-1',
      round: 1,
      sessionId: '',
    })
    expect(after.state.obligations?.find((entry) => entry.ticketId === ticket.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
    })

    clock += 60_000
    await worker.runOnce(1)
    worker.dispose()
    after = await service.read()
    expect(names).toEqual(['t-1-dev-1', 't-1-dev-1'])
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions?.dev).toMatchObject({
      agentName: 't-1-dev-1',
      round: 1,
      sessionId: 'child-after-retry',
    })
    expect(after.state.obligations?.find((entry) => entry.ticketId === ticket.id)).toMatchObject({ state: 'done' })
  })

  it('同名 child 已存在但首轮 catalog 读取滞后时，平台 DUPLICATE_AGENT_NAME 后找回原会话', async () => {
    const ticket = await service.createTicket({ projectId, title: '同名幂等找回', creatorSessionId: 'session-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.status = 'dev'
      current.nodeSessions = {
        dev: {
          agentName: 't-1-dev-1',
          sessionId: '',
          startedAt: 1000,
          round: 1,
          state: 'running',
        },
      }
      const obligation = state.obligations?.find((entry) => entry.ticketId === ticket.id)!
      obligation.nodeId = 'dev'
      obligation.availableAt = 0
    })
    const parent = {
      id: 'session-main',
      status: 'idle' as const,
      steer() {},
      followup() {},
    } as AgentLike
    let catalogReads = 0
    let activationCalls = 0
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => id === 'session-main' ? parent : undefined }),
      getSessionController: () => undefined,
      getSubagents: () => ({
        async startActivation() {
          activationCalls++
          throw new Error('DUPLICATE_AGENT_NAME: agent name is already used')
        },
        async listDescendants() {
          catalogReads++
          return catalogReads === 1
            ? []
            : [{ id: 'child-existing', kind: 'child' as const, name: 't-1-dev-1' }]
        },
      }),
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })

    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(activationCalls).toBe(1)
    // P1-8 派发前认领多读一次目录：首次派发 1 次 + DUPLICATE 后找回 1 次 + 下一轮认领 1 次。
    expect(catalogReads).toBe(3)
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)?.nodeSessions?.dev).toMatchObject({
      agentName: 't-1-dev-1',
      round: 1,
      sessionId: 'child-existing',
    })
    expect(after.state.obligations?.find((entry) => entry.ticketId === ticket.id)).toMatchObject({ state: 'done' })
  })

  it('worker 执行 advance 并自动落下下一节点的 dispatch 工作项；决策项只进入用户待办，不调模型或工具', async () => {
    const passed = await service.createTicket({ projectId, title: 'QA 通过待推进', creatorSessionId: 'session-main' })
    await store.update((state) => {
      state.obligations = [{
        id: 'advance-1',
        dedupeKey: 'advance-1',
        engineVersion: 3,
        ticketId: passed.id,
        projectId,
        nodeId: 'qa-testing',
        kind: 'advance',
        state: 'pending',
        reason: 'QA 通过',
        targetNodeId: 'review',
        verdict: 'pass',
        attempts: 0,
        availableAt: 0,
        createdAt: 1,
        updatedAt: 1,
      }]
      const ticket = state.tickets.find((entry) => entry.id === passed.id)!
      ticket.status = 'qa-testing'
      ticket.nodeSessions = {
        'qa-testing': {
          agentName: 'qa-pass', sessionId: 'qa-child', startedAt: 1, finishedAt: 2,
          round: 1, state: 'settled', verdict: 'pass',
        },
      }
    })
    const warnings: string[] = []
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => undefined,
      getSubagents: () => undefined,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: (message) => warnings.push(message),
    })
    await worker.runOnce(1)
    let state = (await service.read()).state
    expect(warnings).toEqual([])
    expect(state.tickets.find((entry) => entry.id === passed.id)?.status).toBe('review')
    expect(state.obligations?.find((entry) => entry.id === 'advance-1')?.state).toBe('done')
    expect(state.obligations?.some((entry) => entry.ticketId === passed.id && entry.nodeId === 'review' && entry.kind === 'dispatch')).toBe(true)

    const decisionTicket = await service.createTicket({ projectId, title: '需要用户决定', creatorSessionId: 'session-main' })
    await store.update((current) => {
      current.obligations = [{
        id: 'decision-1',
        dedupeKey: 'decision-1',
        engineVersion: 3,
        ticketId: decisionTicket.id,
        projectId,
        nodeId: 'merge',
        kind: 'decision',
        state: 'pending',
        reason: '合并前缺少用户验收',
        attempts: 0,
        availableAt: 0,
        createdAt: 1,
        updatedAt: 1,
      }]
      const ticket = current.tickets.find((entry) => entry.id === decisionTicket.id)!
      ticket.status = 'merge'
      ticket.nodeSessions = {}
      // 周期对账会重新发现仍可执行的任务；先把上一段已断言过的票收口，
      // 让本轮只观察人工决策项。
      const previous = current.tickets.find((entry) => entry.id === passed.id)!
      previous.status = 'done'
    })
    await worker.runOnce(1)
    worker.dispose()
    state = (await service.read()).state
    expect(state.tickets.find((entry) => entry.id === decisionTicket.id)?.waitReason).toBe('waiting_human')
    expect(state.inbox?.some((event) => event.ticketId === decisionTicket.id && /合并前缺少用户验收/u.test(event.detail))).toBe(true)
    expect(state.obligations?.find((entry) => entry.id === 'decision-1')?.state).toBe('waiting_user')
  })
})

describe('#41 B2 非当前节点派发', () => {
  /** 把票直接挪到 review 节点（不走门禁记录），模拟「票停在别的节点」。 */
  async function parkAt(ticketId: string, status: string): Promise<void> {
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === ticketId)!
      ticket.status = status
      // 原节点的自动派发项一并收掉，避免它干扰计数。
      for (const item of state.obligations ?? []) {
        if (item.ticketId === ticketId && item.state === 'pending') { item.state = 'done'; item.completedAt = Date.now() }
      }
    })
  }

  it('AC-B2-1 票在 review，对 dev 调 queueDispatch：抛 422 node_not_current（含当前 / 目标节点与打回提示），不入队；force=true 结果相同', async () => {
    const ticket = await service.createTicket({ projectId, title: '非当前节点', creatorSessionId: 'session-main' })
    await parkAt(ticket.id, 'review')
    const before = (await service.read()).state.obligations?.length ?? 0
    for (const force of [false, true]) {
      const error = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'dev', orchestratorSessionId: 'main-1', force }).catch((e) => e)
      expect(error).toBeInstanceOf(ServiceError)
      expect(error.code).toBe('node_not_current')
      expect(error.status).toBe(422)
      expect(error.message).toContain('review')
      expect(error.message).toContain('dev')
      expect(error.message).toContain('alflow_move_ticket')
      expect(error.message).toContain(`to=dev`)
      expect(error.message).toContain('alflow_reply_ticket')
    }
    const after = (await service.read()).state.obligations ?? []
    expect(after).toHaveLength(before)
    expect(after.filter((item) => item.ticketId === ticket.id && item.nodeId === 'dev' && item.state !== 'done')).toEqual([])
    // 没有写入派发事件 / 活动
    const { state } = await service.read()
    expect(state.activities.filter((activity) => activity.ticketId === ticket.id && activity.type === 'dispatch')).toEqual([])
  })

  it('AC-B2-2 对当前节点派发：照常入队并返回 queued，不误伤', async () => {
    const ticket = await service.createTicket({ projectId, title: '当前节点', creatorSessionId: 'session-main' })
    await parkAt(ticket.id, 'review')
    const queued = await service.queueDispatch({ ticketId: ticket.id, nodeId: 'review', orchestratorSessionId: 'main-1', extraBrief: '补一段' })
    expect(queued.queued).toBe(true)
    expect(queued).toMatchObject({ kind: 'dispatch', state: 'pending' })
    const item = (await service.read()).state.obligations!.find((entry) => entry.id === queued.itemId)
    expect(item).toMatchObject({ nodeId: 'review', extraBrief: '补一段', state: 'pending' })
  })

  it('AC-B2-3 遗留 pending dispatch / recover 项属于非当前节点：worker 一次处理后 done + closedReason=node_not_current + 票评论；不启动子代理、attempts 不变', async () => {
    const ticket = await service.createTicket({ projectId, title: '遗留项收口', creatorSessionId: 'session-main' })
    await parkAt(ticket.id, 'review')
    await store.update((state) => {
      const base = {
        engineVersion: 5, ticketId: ticket.id, projectId, nodeId: 'dev', state: 'pending', attempts: 0,
        availableAt: 0, createdAt: 1, updatedAt: 1, extraBrief: '给 dev 的补充要求',
      } as const
      state.obligations!.push(
        { ...base, id: 'legacy-dispatch', dedupeKey: 'dispatch:legacy:1', kind: 'dispatch', reason: '修复前入队' },
        { ...base, id: 'legacy-recover', dedupeKey: 'recover:legacy:2', kind: 'recover', reason: '修复前 force 重派', force: true },
      )
    })
    let started = 0
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => undefined,
      getSessionController: () => ({ start: async () => { started++; return { sessionId: 'x' } } }) as never,
      getSubagents: () => ({ start: async () => { started++; return { id: 'child' } } }) as never,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(1)
    worker.dispose()
    const { state } = await service.read()
    const items = state.obligations!.filter((item) => ['legacy-dispatch', 'legacy-recover'].includes(item.id))
    expect(items).toHaveLength(2)
    for (const item of items) {
      expect(item).toMatchObject({ state: 'done', closedReason: 'node_not_current', attempts: 0 })
      expect(item.state).not.toBe('pending')
    }
    expect(started).toBe(0)
    const comments = state.activities.filter((activity) => activity.ticketId === ticket.id && activity.type === 'comment' && activity.actor === 'host')
    expect(comments).toHaveLength(2)
    for (const comment of comments) expect(comment.text).toContain('当前 review')
    expect(comments.map((comment) => comment.nodeId).sort()).toEqual(['dev', 'dev'])
    // 再跑一次不重复写评论（幂等）
    const again = createWorkObligationWorker({
      service, getAgents: () => undefined, getSessionController: () => undefined, getSubagents: () => undefined,
      bootAfterMs: null, intervalMs: null, log: () => undefined, warn: () => undefined,
    })
    await again.runOnce(1)
    again.dispose()
    expect((await service.read()).state.activities.filter((activity) => activity.ticketId === ticket.id && activity.type === 'comment')).toHaveLength(2)
  })
})
