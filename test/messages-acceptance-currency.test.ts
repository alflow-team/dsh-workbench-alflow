// #130 审查 r3 F6：用户验收 gate 的可操作判定必须与 decideUserAcceptance 的预览 / 功能测试时效一致。
// 真实临时仓库：验收 gate 停留期间新 commit → 旧 user.acceptance 关闭；重新构建当前预览 + 功能测试通过 → 同 fact 重开。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

const flow: WorkflowDef = {
  templateId: 't-acceptance-currency',
  name: 'acceptance-currency',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'review', title: '验收', approvalBy: 'user', requiresPreview: true },
    { id: 'shipped', title: '完成' },
  ],
  edges: [{ from: 'spec', to: 'review' }, { from: 'review', to: 'shipped' }],
}

let tmp: string
let repo: string
let wtRoot: string
let clock: number
let service: WorkbenchService
let projectId: string
let ticketId: string
let sessionId: string

const ticketOf = async (id: string): Promise<Ticket> => (await service.read()).state.tickets.find((t) => t.id === id)!
const storeOf = () => (service as any).store as ReturnType<typeof createStore>
const allInbox = () => service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
const acceptanceOf = async () => (await allInbox()).filter((e) => e.ticketId === ticketId && e.messageType === 'user.acceptance')

/** 把票面预览 / 功能测试绑定到当前 HEAD（模拟预览构建 + QA 重新通过）。 */
async function bindCurrentEvidence(runId: string): Promise<void> {
  const ticket = await ticketOf(ticketId)
  const head = await git(ticket.worktree!.path, ['rev-parse', 'HEAD'])
  await storeOf().update((state) => {
    const current = state.tickets.find((item) => item.id === ticketId)!
    current.env = {
      status: 'active', requestedAt: clock, acquiredAt: clock,
      preview: {
        runId, branch: current.worktree!.branch, commit: head, commits: { primary: head },
        startedAt: clock, readyAt: clock,
      },
    } as never
    current.functionalTest = {
      runId, commit: head, commits: { primary: head }, verdict: 'pass', summary: 'QA 通过',
      actor: 'qa', testedAt: clock + 1,
    }
  })
}

async function newCommit(message: string): Promise<string> {
  clock += 1000
  const ticket = await ticketOf(ticketId)
  const path = ticket.worktree!.path
  await writeFile(join(path, `change-${clock}.txt`), `${message}\n`)
  await service.commitWorktree(ticketId, { message })
  return git(path, ['rev-parse', 'HEAD'])
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-acceptance-currency-'))
  repo = join(tmp, 'repo')
  wtRoot = join(tmp, 'worktrees')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'base\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  clock = 3_000_000
  service = new WorkbenchService(createStore(join(tmp, 'data')), () => clock)
  service.setPaths({ root: join(tmp, 'data') })
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: flow.templateId })
  projectId = project.id
  sessionId = 'main-f6'
  await service.setMainSession(projectId, sessionId, { hostAuthorized: true })
  const ticket = await service.createTicket({ projectId, title: '验收时效票' })
  ticketId = ticket.id
  await service.prepareWorktree(ticketId, wtRoot)
  await service.bindSession(ticketId, sessionId, { hostAuthorized: true })
  // 直接放到验收节点（流程门禁会要求测试通过；这里先构造「验收停留期间」的场景，再绑定当前证据）。
  await storeOf().update((state) => {
    const current = state.tickets.find((item) => item.id === ticketId)!
    current.status = 'review'
    current.updatedAt = clock
  })
  await bindCurrentEvidence('run-1')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('#130 审查 r3 F6：验收 gate 可操作性与预览 / 功能测试 commit 时效', () => {
  it('当前预览 + 功能测试对应当前 HEAD → 生成 user.acceptance；新 commit → 关闭（preview_not_current）；重建预览 + 测试通过 → 同 fact 重开', async () => {
    await service.reconcileMessages()
    let acc = await acceptanceOf()
    expect(acc).toHaveLength(1)
    expect(acc[0]!.status).toBe('pending')
    expect(acc[0]!.recipient).toBe('user')
    const factId = acc[0]!.id
    // 用户已读后新 commit 关闭；重开后应重新未读（同 id、不产生第二条）。
    await service.markUserInboxRead([factId])

    await newCommit('feat: 新提交使预览过期')
    acc = await acceptanceOf()
    expect(acc).toHaveLength(1)
    expect(acc[0]!.id).toBe(factId)
    expect(acc[0]!.status).toBe('resolved')
    expect(acc[0]!.resolutionReason).toBe('preview_not_current')
    expect(await service.listInbox()).toEqual([])

    // 用旧预览 / 旧测试重跑 reconcile 也不得重开（HEAD 已前进）。
    await service.reconcileMessages()
    expect((await acceptanceOf())[0]!.status).toBe('resolved')

    // 重新构建预览 + QA 对当前 HEAD 通过 → 同一 fact 重开，read=false。
    clock += 1000
    await bindCurrentEvidence('run-2')
    await service.reconcileMessages()
    acc = await acceptanceOf()
    expect(acc).toHaveLength(1)
    expect(acc[0]!.id).toBe(factId)
    expect(acc[0]!.status).toBe('pending')
    expect(acc[0]!.read).toBe(false)
    expect(acc[0]!.revision).toBeGreaterThan(1)
  })

  it('预览已按新 HEAD 重建但功能测试仍是旧 commit → 关闭为 functional_test_not_current', async () => {
    await service.reconcileMessages()
    expect((await acceptanceOf())[0]!.status).toBe('pending')
    // 直接 git commit（不触发 commitWorktree 的即时对账），再只重建预览：此时预览 current、测试 stale。
    const ticket = await ticketOf(ticketId)
    const path = ticket.worktree!.path
    clock += 1000
    await writeFile(join(path, 'direct-change.txt'), 'direct commit\n')
    await git(path, ['add', '.'])
    await git(path, ['commit', '-q', '-m', 'feat: 需要重新测试'])
    const head = await git(path, ['rev-parse', 'HEAD'])
    clock += 1000
    await storeOf().update((state) => {
      const current = state.tickets.find((item) => item.id === ticketId)!
      // 预览已按新 HEAD 重建，但功能测试仍绑定旧 commit / 旧 runId。
      current.env = {
        status: 'active', requestedAt: clock, acquiredAt: clock,
        preview: { runId: 'run-2', branch: ticket.worktree!.branch, commit: head, commits: { primary: head }, startedAt: clock, readyAt: clock },
      } as never
    })
    await service.reconcileMessages()
    const acc = await acceptanceOf()
    expect(acc).toHaveLength(1)
    expect(acc[0]!.status).toBe('resolved')
    expect(acc[0]!.resolutionReason).toBe('functional_test_not_current')
    expect(await service.listInbox()).toEqual([])
  })

  it('stale 期间 main 调 notifyUser(review/feedback) 不并入旧 pending，落 log.progress + note', async () => {
    await service.reconcileMessages()
    expect((await acceptanceOf())[0]!.status).toBe('pending')
    await newCommit('feat: 留言前出现新提交')
    expect((await acceptanceOf())[0]!.status).toBe('resolved')

    const review = await service.notifyUser(ticketId, {
      title: '请验收新版本',
      message: '预览已更新，请验收。',
      kind: 'review',
      whatUserMustDo: '查看并回复',
      action: { label: '回复', target: { focus: 'reply' } },
    }, sessionId)
    expect(review.inbox.recipient).toBe('log')
    expect(review.inbox.messageType).toBe('log.progress')
    expect(review.inbox.factKey).toContain('gate-not-actionable')
    expect(review.note).toContain('预览')

    const feedback = await service.notifyUser(ticketId, {
      title: '请确认新版本',
      message: '请确认是否按新版本继续。',
      kind: 'feedback',
      whatUserMustDo: '查看并确认',
      action: { label: '去确认', target: { focus: 'confirm' } },
    }, sessionId)
    expect(feedback.inbox.recipient).toBe('log')
    expect(feedback.inbox.messageType).toBe('log.progress')

    const acc = await acceptanceOf()
    expect(acc).toHaveLength(1)
    expect(acc[0]!.status).toBe('resolved')
    expect(await service.listInbox()).toEqual([])
  })
})

describe('#130 审查 r3 F6：无实时 HEAD 的同步兜底（活动时间线）', () => {
  it('无 worktree 的验收票：追加 commit 活动后旧 user.acceptance 关闭为 preview_not_current（复现 r3 探针）', async () => {
    const store = storeOf()
    const t = await service.createTicket({ projectId, title: '无代码探针票' })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === t.id)!
      current.status = 'review'
      current.env = { status: 'active', requestedAt: clock, acquiredAt: clock } as never
    })
    await service.reconcileMessages()
    let acc = (await allInbox()).filter((e) => e.ticketId === t.id && e.messageType === 'user.acceptance')
    expect(acc).toHaveLength(1)
    expect(acc[0]!.status).toBe('pending')

    await store.update((state) => {
      state.activities.push({
        id: 'commit-probe', ticketId: t.id, type: 'commit', actor: 'host',
        text: '提交 主仓库 alflow/t-130 abcdef123456（1 个文件）', at: clock,
      })
    })
    await service.reconcileMessages()
    acc = (await allInbox()).filter((e) => e.ticketId === t.id && e.messageType === 'user.acceptance')
    expect(acc).toHaveLength(1)
    expect(acc[0]!.status).toBe('resolved')
    expect(acc[0]!.resolutionReason).toBe('preview_not_current')
  })
})
