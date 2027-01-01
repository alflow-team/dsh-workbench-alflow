// #59：worktree 磁盘治理 —— 终态票保留期自动 GC / 可清理清单 payload / alflow_gc_worktrees / 项目级配置。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { dirDiskUsage, excludePaths } from '../src/git/worktree'
import {
  ALFLOW_TOOLS,
  isIntakeBlockedTool,
  OPEN_TO_ALL,
  registerAlflowTools,
  type GuardExecution,
  type ToolRuntimeLike,
} from '../src/tools'
import { MIN_DISK_WARN_BYTES, type DiskUsagePayload } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

const T0 = 1_800_000_000_000
const DAY = 86_400_000

let tmp: string
let repo: string
let subRepo: string | undefined
let root: string
let worktreesRoot: string
let clock: number
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string

async function initRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.email', 't@t'])
  await git(dir, ['config', 'user.name', 't'])
  await writeFile(join(dir, 'a.txt'), 'hello\n')
  await git(dir, ['add', '.'])
  await git(dir, ['commit', '-q', '-m', 'init'])
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-gc-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'data')
  worktreesRoot = join(root, 'worktrees')
  await initRepo(repo)
  clock = T0
  store = createStore(root)
  service = new WorkbenchService(store, () => clock)
  service.setPaths({ root })
  await service.seedBuiltinTemplates([
    JSON.parse(await readFile(new URL('../templates/simple-kanban.json', import.meta.url), 'utf8')),
  ])
  const project = await service.createProject({
    name: 'P',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'simple-kanban',
  })
  projectId = project.id
  await service.updateProject({ id: projectId, worktreesRoot })
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

async function newTicket(title: string, pid = projectId) {
  const t = await service.createTicket({ projectId: pid, title })
  return (await service.prepareWorktree(t.id, undefined, { syncBase: false })).ticket
}

async function finish(id: string): Promise<void> {
  await service.moveTicket({ ticketId: id, to: 'executing', actor: 'u' })
  await service.moveTicket({ ticketId: id, to: 'done', actor: 'u', skipRemaining: true, skipReason: '测试' })
}

async function doneTicket(title: string): Promise<Awaited<ReturnType<typeof newTicket>>> {
  const t = await newTicket(title)
  await finish(t.id)
  return t
}

async function addSubRepo(): Promise<string> {
  subRepo = join(tmp, 'sub')
  await initRepo(subRepo)
  await store.update((s) => {
    const p = s.projects.find((x) => x.id === projectId)!
    p.repositories = [{ id: 'sub', name: 'sub-repo', relativePath: 'sub-repo', repoPath: subRepo, baseBranch: 'main' }]
  })
  return subRepo
}

async function ticketOf(id: string) {
  return (await service.read()).state.tickets.find((t) => t.id === id)!
}

async function bigFile(path: string, bytes: number): Promise<void> {
  await writeFile(path, '')
  await truncate(path, bytes)
}

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  guardFn?: (e: any) => string | undefined
  register(d: unknown) {
    const t = d as { name: string; execute: any }
    this.registered.set(t.name, t as never)
  }
  guard(g: (e: any) => string | undefined) {
    this.guardFn = g
    return () => undefined
  }
}

describe('#59 保留期自动 GC', () => {
  it('T2 策略 GC：超保留期 done 票的 worktree 被删、分支保留、记录清掉、活动 host', async () => {
    const t = await doneTicket('超期 done 票')
    const wt = t.worktree!
    clock += 8 * DAY
    const r = await service.gcWorktrees({ now: clock })
    expect(r.mode).toBe('policy')
    expect(r.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(r.cleaned[0]).toMatchObject({ number: t.number, projectId, droppedChanges: false })
    expect(r.freedBytes).toBeGreaterThan(0)
    expect(r.cleaned[0]!.freedBytes).toBe(r.freedBytes)
    expect(existsSync(wt.path)).toBe(false)
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(wt.path)
    expect(await git(repo, ['rev-parse', '--verify', `refs/heads/${wt.branch}`])).toBeTruthy()
    const after = await ticketOf(t.id)
    expect(after.worktree).toBeUndefined()
    const state = (await service.read()).state
    const activity = state.activities.filter((a) => a.ticketId === t.id && a.type === 'worktree').at(-1)!
    expect(activity.actor).toBe('host')
    expect(activity.text).toContain('保留')
    expect(activity.text).toContain(wt.branch)
  })

  it('T3 未超保留期与在途票都不动', async () => {
    const pending = await newTicket('在途票')
    clock += 27 * DAY
    const done = await doneTicket('刚完成 3 天')
    clock += 3 * DAY
    const r = await service.gcWorktrees({ now: clock })
    expect(r.cleaned).toEqual([])
    expect(r.skipped.find((x) => x.ticketId === pending.id)?.reason).toBe('not_final')
    expect(r.skipped.find((x) => x.ticketId === done.id)?.reason).toBe('not_retention')
    expect(existsSync(pending.worktree!.path)).toBe(true)
    expect(existsSync(done.worktree!.path)).toBe(true)
    expect(existsSync((await ticketOf(done.id)).worktree!.path)).toBe(true)
  })

  it('T4 有未跟踪文件：策略与定向默认跳过；force 才删并留痕', async () => {
    const t = await doneTicket('脏票')
    const wt = t.worktree!
    await writeFile(join(wt.path, 'uncommitted.txt'), 'x')
    clock += 8 * DAY
    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned).toEqual([])
    expect(policy.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('dirty')
    expect(existsSync(wt.path)).toBe(true)

    const targeted = await service.gcWorktrees({ ticketIds: [t.id], now: clock })
    expect(targeted.cleaned).toEqual([])
    expect(targeted.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('dirty')

    const forced = await service.gcWorktrees({ ticketIds: [t.id], force: true, now: clock })
    expect(forced.cleaned).toHaveLength(1)
    expect(forced.cleaned[0]!.droppedChanges).toBe(true)
    expect(existsSync(wt.path)).toBe(false)
    const activity = (await service.read()).state.activities.filter((a) => a.ticketId === t.id && a.type === 'worktree').at(-1)!
    expect(activity.text).toContain('已放弃未提交改动')
    // 分支还在（force 也不删）。
    expect(await git(repo, ['rev-parse', '--verify', `refs/heads/${wt.branch}`])).toBeTruthy()
  })

  it('T8 目录被手工删除：只 prune + 清记录 + 活动，不报错、分支保留', async () => {
    const t = await doneTicket('失踪的目录')
    const wt = t.worktree!
    await rm(wt.path, { recursive: true, force: true })
    clock += 8 * DAY
    const r = await service.gcWorktrees({ now: clock })
    expect(r.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(await git(repo, ['worktree', 'list', '--porcelain'])).not.toContain(wt.path)
    expect(await git(repo, ['rev-parse', '--verify', `refs/heads/${wt.branch}`])).toBeTruthy()
    expect((await ticketOf(t.id)).worktree).toBeUndefined()
    const activity = (await service.read()).state.activities.filter((a) => a.ticketId === t.id && a.type === 'worktree').at(-1)!
    expect(activity.text).toContain('目录已不存在')
  })
})

describe('#59 多仓库 GC', () => {
  it('T5 主 + 嵌套关联仓：先关联合主仓，两仓无残留无 prunable，两仓分支都保留', async () => {
    const sub = await addSubRepo()
    const t = await newTicket('多仓库票')
    const prepared = await ticketOf(t.id)
    const mainPath = prepared.worktree!.path
    const subPath = prepared.repositoryWorktrees!.sub!.path
    expect(subPath).toBe(join(mainPath, 'sub-repo'))
    await finish(t.id)
    clock += 8 * DAY
    const r = await service.gcWorktrees({ now: clock })
    expect(r.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(r.cleaned[0]!.repositories).toEqual(['sub'])
    const after = await ticketOf(t.id)
    expect(after.worktree).toBeUndefined()
    expect(after.repositoryWorktrees).toBeUndefined()
    for (const repoPath of [repo, sub]) {
      const list = await git(repoPath, ['worktree', 'list', '--porcelain'])
      expect(list).not.toContain(mainPath)
      expect(list).not.toContain(subPath)
      expect(list).not.toContain('prunable')
      expect(await git(repoPath, ['rev-parse', '--verify', `refs/heads/alflow/t-${t.number}`])).toBeTruthy()
    }
    expect(existsSync(mainPath)).toBe(false)
    expect(existsSync(subPath)).toBe(false)
  })

  it('T6 关联仓未绑定 repoPath：整票 skip related_repo_unbound，主 worktree 仍在', async () => {
    await addSubRepo()
    const t = await newTicket('关联仓未绑定')
    const prepared = await ticketOf(t.id)
    await finish(t.id)
    clock += 8 * DAY
    await store.update((s) => {
      const p = s.projects.find((x) => x.id === projectId)!
      p.repositories![0]!.repoPath = undefined
    })
    const r = await service.gcWorktrees({ now: clock })
    expect(r.cleaned).toEqual([])
    expect(r.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('related_repo_unbound')
    expect(existsSync(prepared.worktree!.path)).toBe(true)
    expect(existsSync(prepared.repositoryWorktrees!.sub!.path)).toBe(true)
    expect((await ticketOf(t.id)).worktree).toBeDefined()
    expect((await ticketOf(t.id)).repositoryWorktrees?.sub).toBeDefined()
  })

  it('T7 关联仓 remove 失败：整票 skip git_failed，主 worktree 不动、记录不清', async () => {
    await addSubRepo()
    const t = await newTicket('关联仓 git 失败')
    const prepared = await ticketOf(t.id)
    await finish(t.id)
    clock += 8 * DAY
    const moved = `${subRepo}.moved`
    await rename(subRepo!, moved) // 绑定还在原路径 → 关联仓 git 调用失败
    const r = await service.gcWorktrees({ now: clock })
    await rename(moved, subRepo!)
    expect(r.cleaned).toEqual([])
    const skip = r.skipped.find((x) => x.ticketId === t.id)
    expect(skip?.reason).toBe('git_failed')
    expect(skip?.detail).toBeTruthy()
    expect(existsSync(prepared.worktree!.path)).toBe(true)
    const after = await ticketOf(t.id)
    expect(after.worktree).toBeDefined()
    expect(after.repositoryWorktrees?.sub).toBeDefined()
  })

  it('F2 关联仓 prepare 前 prune 悬空登记：手工删目录后可原路径重建', async () => {
    const sub = await addSubRepo()
    const t = await newTicket('重建')
    const prepared = await ticketOf(t.id)
    const subPath = prepared.repositoryWorktrees!.sub!.path
    await finish(t.id)
    clock += 8 * DAY
    const r = await service.gcWorktrees({ now: clock })
    expect(r.cleaned).toHaveLength(1)
    // 手工删关联仓登记（模拟旧版本直接 remove 主 worktree 留下的悬空 prunable 状态）。
    await rm(subPath, { recursive: true, force: true })
    await git(sub, ['worktree', 'prune'])
    await store.update((s) => {
      const cur = s.tickets.find((x) => x.id === t.id)!
      delete cur.worktree
      delete cur.repositoryWorktrees
    })
    // 重新 prepare：同票 branch 还在，重新 worktree add 不应报 already used。
    const again = await service.prepareWorktree(t.id, undefined, { syncBase: false })
    expect(again.ticket.worktree?.path).toBe(prepared.worktree!.path)
    expect(again.ticket.repositoryWorktrees?.sub?.path).toBe(subPath)
  })

  it('历史遗留：repositoryWorktrees 没记录的嵌套关联仓 worktree 仍先于主仓清理，并参与 dirty 保护', async () => {
    const sub = await addSubRepo()
    const t = await newTicket('旧记录缺失的关联仓')
    const prepared = await ticketOf(t.id)
    const subPath = prepared.repositoryWorktrees!.sub!.path
    // 模拟旧版本 / 旧 mountPath 留下的状态：票面没有这条 repositoryWorktrees 记录。
    await store.update((s) => {
      delete s.tickets.find((x) => x.id === t.id)!.repositoryWorktrees
    })
    await finish(t.id)
    await writeFile(join(subPath, 'untracked.txt'), 'x')
    clock += 8 * DAY
    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned).toEqual([])
    expect(policy.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('dirty')

    const forced = await service.gcWorktrees({ ticketIds: [t.id], force: true, now: clock })
    expect(forced.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(forced.cleaned[0]!.droppedChanges).toBe(true)
    expect(existsSync(prepared.worktree!.path)).toBe(false)
    expect(existsSync(subPath)).toBe(false)
    expect(await git(sub, ['worktree', 'list', '--porcelain'])).not.toContain('prunable')
    expect(await git(sub, ['rev-parse', '--verify', `refs/heads/alflow/t-${t.number}`])).toBeTruthy()
    expect((await ticketOf(t.id)).worktree).toBeUndefined()
  })
})

describe('#59 保护态与父子任务', () => {
  it('T9 running / node running / env_active / locked 全部 skip，force 也不能越过', async () => {
    const running = await doneTicket('executionState running')
    const nodeRunning = await doneTicket('node running')
    const envTicket = await doneTicket('env active')
    const locked = await doneTicket('locked')
    clock += 8 * DAY
    await store.update((s) => {
      const a = s.tickets.find((x) => x.id === running.id)!
      a.executionState = 'running'
      const b = s.tickets.find((x) => x.id === nodeRunning.id)!
      b.nodeSessions = {
        dev: { agentName: 'x', sessionId: 's', startedAt: clock, round: 1, state: 'running' },
      }
      const c = s.tickets.find((x) => x.id === envTicket.id)!
      c.env = { status: 'active', requestedAt: clock }
    })
    await writeFile(join(locked.worktree!.path, '.alflow-lock'), JSON.stringify({ owner: 'other', pid: process.ppid, at: clock }))

    for (const force of [false, true]) {
      const r = await service.gcWorktrees({ now: clock, force })
      expect(r.cleaned).toEqual([])
      const reason = (id: string) => r.skipped.find((x) => x.ticketId === id)?.reason
      expect(reason(running.id)).toBe('running')
      expect(reason(nodeRunning.id)).toBe('running')
      expect(reason(envTicket.id)).toBe('env_active')
      expect(reason(locked.id)).toBe('locked')
    }
    for (const t of [running, nodeRunning, envTicket, locked]) {
      expect(existsSync(t.worktree!.path)).toBe(true)
    }
  })

  it('T10 子任务 done 但父任务在途：skip parent_in_flight（force 也不行）；父任务 done 后可清', async () => {
    const parent = await newTicket('父任务在途')
    const child = await doneTicket('子任务 done')
    await store.update((s) => {
      s.tickets.find((x) => x.id === child.id)!.parentId = parent.id
    })
    clock += 8 * DAY
    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned.map((c) => c.ticketId)).not.toContain(child.id)
    expect(policy.skipped.find((x) => x.ticketId === child.id)?.reason).toBe('parent_in_flight')
    const forced = await service.gcWorktrees({ now: clock, ticketIds: [child.id], force: true })
    expect(forced.cleaned).toEqual([])
    expect(forced.skipped.find((x) => x.ticketId === child.id)?.reason).toBe('parent_in_flight')
    expect(existsSync(child.worktree!.path)).toBe(true)

    await store.update((s) => {
      s.tickets.find((x) => x.id === parent.id)!.status = 'done'
    })
    const after = await service.gcWorktrees({ now: clock, ticketIds: [child.id] })
    expect(after.cleaned.map((c) => c.ticketId)).toEqual([child.id])
    expect(existsSync(child.worktree!.path)).toBe(false)
  })
})

describe('#59 scanDisk payload 与配置', () => {
  it('T1 sanitizer 往返：disk_usage.payload 与 Project 新字段落盘重读仍在；其它类型 payload 被剔除；detail 截断 1000', async () => {
    await service.updateProject({ id: projectId, worktreeRetentionDays: 5, diskThresholdBytes: 2 * MIN_DISK_WARN_BYTES })
    const payload: DiskUsagePayload = {
      scannedAt: clock,
      totalBytes: 123_456_789,
      thresholdBytes: MIN_DISK_WARN_BYTES,
      rule: 'total',
      projectBytes: 123_456_789,
      retentionDays: 5,
      candidates: [
        {
          ticketId: 't-1',
          number: 1,
          status: 'done',
          archived: false,
          path: '/tmp/wt-1',
          sizeBytes: 100,
          idleDays: 8,
          dirty: true,
          ignored: false,
          merged: 'merged',
          pastRetention: true,
          repositories: [{ id: 'sub', path: '/tmp/wt-1/sub', sizeBytes: 50, dirty: false, ignored: false, merged: 'unmerged' }],
        },
      ],
      totalCandidates: 1,
      candidatesBytes: 100,
      orphans: [{ path: '/tmp/orphan', bytes: 5 }],
    }
    await store.update((s) => {
      s.inbox = [
        {
          id: 'disk-1',
          type: 'disk_usage',
          projectId,
          actor: 'host',
          detail: 'x'.repeat(1500),
          createdAt: clock,
          read: false,
          payload,
        },
        {
          id: 'other-1',
          type: 'user_action_required',
          projectId,
          actor: 'host',
          detail: 'y'.repeat(1500),
          createdAt: clock,
          read: false,
          payload,
        },
      ]
    })
    const reloaded = await createStore(root).read()
    const project = reloaded.state.projects.find((p) => p.id === projectId)!
    expect(project.worktreeRetentionDays).toBe(5)
    expect(project.diskThresholdBytes).toBe(2 * MIN_DISK_WARN_BYTES)
    const reloadedInbox = reloaded.state.inbox ?? []
    const disk = reloadedInbox.find((e) => e.id === 'disk-1')!
    expect(disk.payload).toEqual(payload)
    expect(disk.detail.length).toBe(1000)
    expect(reloadedInbox.find((e) => e.id === 'other-1')!.payload).toBeUndefined()
  })

  it('T11 scanDisk 按票归属：只列终态票，尺寸为主 + 关联仓合计；orphans 单列；未读原地刷新；已读后再新建', async () => {
    const a = await doneTicket('done A')
    const b = await doneTicket('done B')
    const live = await newTicket('在途票')
    await bigFile(join(a.worktree!.path, 'big-a.bin'), 60 * 1024 * 1024)
    await bigFile(join(b.worktree!.path, 'big-b.bin'), 60 * 1024 * 1024)
    await bigFile(join(live.worktree!.path, 'big-live.bin'), 60 * 1024 * 1024)
    const orphanDir = join(worktreesRoot, 'primary', 't-2')
    await mkdir(orphanDir, { recursive: true })
    await bigFile(join(orphanDir, 'orphan.bin'), 1024 * 1024)
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    clock += 8 * DAY

    const first = await service.scanDisk()
    expect(first.created).toHaveLength(1)
    const event = first.created[0]!
    expect(event).toMatchObject({ type: 'disk_usage', projectId, actor: 'host', read: false })
    expect(event.ticketId).toBeUndefined()
    const payload = event.payload!
    expect(payload.rule).toBe('total')
    expect(payload.thresholdBytes).toBe(MIN_DISK_WARN_BYTES)
    expect(payload.retentionDays).toBe(7)
    expect(payload.totalCandidates).toBe(2)
    expect(payload.candidates.map((c) => c.ticketId).sort()).toEqual([a.id, b.id].sort())
    expect(payload.candidates.map((c) => c.ticketId)).not.toContain(live.id)
    const ca = payload.candidates.find((c) => c.ticketId === a.id)!
    expect(ca.sizeBytes).toBe(await dirDiskUsage(a.worktree!.path))
    expect(ca).toMatchObject({ status: 'done', archived: false, pastRetention: true, dirty: true, merged: 'merged', idleDays: 8 })
    expect(ca.path).toBe(a.worktree!.path)
    expect(payload.candidatesBytes).toBe(payload.candidates.reduce((sum, c) => sum + c.sizeBytes, 0))
    expect(payload.orphans.some((o) => o.path === orphanDir)).toBe(true)
    expect(payload.totalBytes).toBe(first.totalBytes)
    expect(payload.projectBytes).toBe(first.projects.find((p) => p.projectId === projectId)!.bytes)
    expect(event.detail.length).toBeLessThanOrEqual(1000)
    expect(event.detail).toContain(`#${a.number}`)
    expect(event.detail).toContain('alflow_gc_worktrees')

    // #130：磁盘告警归 main 队列（main.disk_usage），不再是用户收件箱。
    const mainInbox = () => service.listInbox({ recipient: 'main', scope: 'pending', unreadOnly: false })
    const inboxBefore = await mainInbox()
    clock += 1000
    const second = await service.scanDisk()
    expect(second.created).toEqual([])
    expect(second.refreshed.map((e) => e.id)).toEqual([event.id])
    expect((await mainInbox()).length).toBe(inboxBefore.length)
    const refreshed = (await mainInbox()).find((e) => e.id === event.id)!
    expect(refreshed.payload?.scannedAt).toBe(clock)

    await service.markInboxRead([event.id])
    const third = await service.scanDisk()
    // #130：main 已读是本地记账，不隐藏 pending、也不重复生成新提醒。
    expect(third.created).toEqual([])
    expect((await mainInbox()).length).toBe(inboxBefore.length)
  })

  it('T12 项目阈值与保留期覆盖：只该项目出事件、rule=project、retentionDays 反映覆盖；非法值 422', async () => {
    const p2 = await service.createProject({
      name: 'P2',
      repoPath: repo,
      baseBranch: 'main',
      defaultWorkflowId: 'simple-kanban',
    })
    await service.updateProject({ id: p2.id, worktreesRoot })
    const small = await service.createTicket({ projectId: p2.id, title: 'p2 小票' })
    await service.prepareWorktree(small.id, undefined, { syncBase: false })
    await finish(small.id)
    const a = await doneTicket('p1 超项目阈值')
    await bigFile(join(a.worktree!.path, 'big.bin'), 110 * 1024 * 1024)
    await service.updateProject({ id: projectId, diskThresholdBytes: MIN_DISK_WARN_BYTES, worktreeRetentionDays: 3 })

    const r = await service.scanDisk()
    expect(r.created).toHaveLength(1)
    const payload = r.created[0]!.payload!
    expect(r.created[0]!.projectId).toBe(projectId)
    expect(payload.rule).toBe('project')
    expect(payload.thresholdBytes).toBe(MIN_DISK_WARN_BYTES)
    expect(payload.retentionDays).toBe(3)

    await expect(service.updateProject({ id: projectId, worktreeRetentionDays: 0 })).rejects.toMatchObject({
      code: 'invalid_threshold',
      status: 422,
    })
    await expect(service.updateProject({ id: projectId, diskThresholdBytes: 1024 })).rejects.toMatchObject({
      code: 'invalid_threshold',
      status: 422,
    })

    // #161：本工作区项目配置写工具直接执行（不再 host_confirmation_required），带 actorSessionId 留痕。
    const ownerTicket = await service.createTicket({ projectId, title: '配置 owner 夹具', creatorSessionId: 'main-1' })
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    const setRepo = tools.registered.get('alflow_set_project_repo')!
    const allowed = await setRepo.execute(
      { projectId, worktreeRetentionDays: 4, diskThresholdGiB: 0.5 },
      { agent: { sessionId: 'main-1' }, signal: new AbortController().signal },
    )
    expect(allowed).toMatchObject({ ok: true })
    const updated = (await service.read()).state.projects.find((project) => project.id === projectId)!
    expect(updated.worktreeRetentionDays).toBe(4)
    expect(updated.diskThresholdBytes).toBe(Math.round(0.5 * 1024 ** 3))
    expect(ownerTicket.id).toBeTruthy()
    // 未识别的会话仍被拒（零写入）。
    const denied = await setRepo.execute({ projectId, worktreeRetentionDays: 9 }, {})
    expect(denied).toMatchObject({ ok: false })
    expect(denied.error.code).not.toBe('host_confirmation_required')
    expect((await service.read()).state.projects.find((project) => project.id === projectId)!.worktreeRetentionDays).toBe(4)
    const reset = await service.updateProject({ id: projectId, worktreeRetentionDays: null, diskThresholdBytes: null })
    expect(reset.worktreeRetentionDays).toBeUndefined()
    expect(reset.diskThresholdBytes).toBeUndefined()
  })

  it('T13 告警自愈：GC 后回到阈值以下 → 未读 disk_usage 自动标已读，不新增事件', async () => {
    const t = await doneTicket('占空间后清掉')
    await bigFile(join(t.worktree!.path, 'big.bin'), 110 * 1024 * 1024)
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    const first = await service.scanDisk()
    expect(first.created).toHaveLength(1)
    const eventId = first.created[0]!.id
    const inboxLen = (await service.listInbox({ recipient: 'main', scope: 'pending' })).length

    const r = await service.gcWorktrees({ ticketIds: [t.id], force: true, now: clock })
    expect(r.cleaned).toHaveLength(1)
    // #130：告警自愈是「条件关闭 main.disk_usage（status=resolved）」，不代用户改 read、不新增事件。
    const all = await service.listInbox({ recipient: 'main', scope: 'all' })
    expect(all.filter((e) => e.id !== eventId)).toHaveLength(inboxLen - 1)
    expect(all.find((e) => e.id === eventId)!.status).toBe('resolved')
    expect(await service.listMainQueue()).toHaveLength(0)
  })

  it('T14 守卫：非 main 被拒；澄清期被拒；在 ALFLOW_TOOLS / INTAKE_BLOCKED 名单中，不在 OPEN_TO_ALL', async () => {
    expect(ALFLOW_TOOLS).toContain('alflow_gc_worktrees')
    expect(OPEN_TO_ALL.has('alflow_gc_worktrees')).toBe(false)
    expect(isIntakeBlockedTool('alflow_gc_worktrees')).toBe(true)

    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']))
    // #142：普通会话 guard 放行，由 handler 按归属 / 权限拒绝。
    expect(tools.guardFn!({ name: 'alflow_gc_worktrees', agent: { sessionId: 'stranger' } } as GuardExecution))
      .toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_gc_worktrees', agent: { sessionId: 'main-1' } } as GuardExecution))
      .toBeUndefined()

    const intakeTools = new FakeTools()
    registerAlflowTools(intakeTools, service, new Set(['main-1']), undefined, {
      intakeSessions: new Set(['main-1']),
    })
    expect(intakeTools.guardFn!({ name: 'alflow_gc_worktrees', agent: { sessionId: 'main-1' } } as GuardExecution))
      .toMatch(/需求澄清阶段/)

    const t = await doneTicket('main 可查 dryRun')
    clock += 8 * DAY
    const result = await intakeTools.registered
      .get('alflow_gc_worktrees')!
      .execute({ dryRun: true }, { agent: { sessionId: 'main-1' } })
    expect(result.ok).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.candidates.map((c: any) => c.ticketId)).toContain(t.id)
  })
})

describe('#59 每轮上限', () => {
  it('T15 25 张可清理票：本轮 20 张 remaining=5，再跑清 5 张 remaining=0', async () => {
    const ids: string[] = []
    for (let i = 0; i < 25; i++) {
      const t = await newTicket(`批量票 ${i}`)
      await finish(t.id)
      ids.push(t.id)
    }
    clock += 8 * DAY
    const first = await service.gcWorktrees({ now: clock })
    expect(first.cleaned).toHaveLength(20)
    expect(first.remaining).toBe(5)
    expect(first.skipped.filter((s) => s.reason === 'limit')).toHaveLength(5)
    const cleanedIds = new Set(first.cleaned.map((c) => c.ticketId))
    for (const id of cleanedIds) expect((await ticketOf(id)).worktree).toBeUndefined()

    const second = await service.gcWorktrees({ now: clock })
    expect(second.cleaned).toHaveLength(5)
    expect(second.remaining).toBe(0)
    expect(second.skipped.filter((s) => s.reason === 'limit')).toHaveLength(0)
    expect(new Set([...cleanedIds, ...second.cleaned.map((c) => c.ticketId)]).size).toBe(25)
    expect(ids.every(Boolean)).toBe(true)
  }, 120_000)
})

describe('#59 审查 r2 阻断项回归（B1–B4 + 同批加固）', () => {
  it('B1 被 git 忽略的文件按 dirty 保护：策略 / 定向默认 skip ignored_files，定向 force 才删并留痕', async () => {
    const t = await doneTicket('ignored-only 票')
    const wt = t.worktree!
    await excludePaths(repo, ['.env', 'node_modules'])
    await writeFile(join(wt.path, '.env'), 'TOKEN=x\n')
    await mkdir(join(wt.path, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(wt.path, 'node_modules', 'pkg', 'index.js'), '1\n')
    clock += 8 * DAY

    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned).toEqual([])
    expect(policy.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('ignored_files')
    expect(existsSync(wt.path)).toBe(true)

    const targeted = await service.gcWorktrees({ ticketIds: [t.id], now: clock })
    expect(targeted.cleaned).toEqual([])
    expect(targeted.skipped.find((x) => x.ticketId === t.id)?.reason).toBe('ignored_files')
    expect(existsSync(wt.path)).toBe(true)

    const dry = await service.gcWorktrees({ ticketIds: [t.id], now: clock, dryRun: true })
    expect(dry.candidates?.[0]).toMatchObject({ ticketId: t.id, dirty: false, ignored: true })
    expect(existsSync(wt.path)).toBe(true)

    const forced = await service.gcWorktrees({ ticketIds: [t.id], force: true, now: clock })
    expect(forced.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(forced.cleaned[0]).toMatchObject({ droppedChanges: true, droppedIgnored: true })
    expect(existsSync(wt.path)).toBe(false)
    const activity = (await service.read()).state.activities.filter((a) => a.ticketId === t.id && a.type === 'worktree').at(-1)!
    expect(activity.text).toContain('已放弃未提交改动')
    expect(activity.text).toContain('被忽略文件')
    expect(await git(repo, ['rev-parse', '--verify', `refs/heads/${wt.branch}`])).toBeTruthy()
  })

  it('B2 定向 projectId：dryRun 与真实执行都不处理其它项目的票（skipped project_mismatch）', async () => {
    const otherRepo = join(tmp, 'other-repo')
    await initRepo(otherRepo)
    const p2 = await service.createProject({
      name: 'P2',
      repoPath: otherRepo,
      baseBranch: 'main',
      defaultWorkflowId: 'simple-kanban',
    })
    await service.updateProject({ id: p2.id, worktreesRoot })
    const mine = await doneTicket('mine')
    const t2 = await service.createTicket({ projectId: p2.id, title: 'other project' })
    const other = (await service.prepareWorktree(t2.id, undefined, { syncBase: false })).ticket
    await finish(other.id)
    clock += 8 * DAY

    const dry = await service.gcWorktrees({ ticketIds: [mine.id, other.id], projectId, dryRun: true, now: clock })
    expect(dry.candidates?.map((c) => c.ticketId)).toEqual([mine.id])
    expect(dry.skipped.find((s) => s.ticketId === other.id)?.reason).toBe('project_mismatch')
    expect(existsSync(other.worktree!.path)).toBe(true)

    const real = await service.gcWorktrees({ ticketIds: [mine.id, other.id], projectId, now: clock })
    expect(real.cleaned.map((c) => c.ticketId)).toEqual([mine.id])
    expect(real.skipped.find((s) => s.ticketId === other.id)?.reason).toBe('project_mismatch')
    expect(existsSync(other.worktree!.path)).toBe(true)
    expect((await ticketOf(other.id)).worktree).toBeDefined()
    expect(existsSync(mine.worktree!.path)).toBe(false)
  })

  it('B3 删除前复核：评估后迁回在途 → skipped state_changed，worktree 不动', async () => {
    const a = await doneTicket('A 先清')
    const b = await doneTicket('B 评估后迁回在途')
    clock += 8 * DAY

    const originalUpdate = store.update.bind(store)
    let flipped = false
    store.update = (async (mutator: Parameters<typeof originalUpdate>[0]) => {
      const result = await originalUpdate(mutator)
      if (!flipped) {
        flipped = true
        await originalUpdate((s) => {
          const bt = s.tickets.find((x) => x.id === b.id)!
          bt.status = 'executing'
          bt.executionState = 'running'
        })
      }
      return result
    }) as typeof store.update
    let result: Awaited<ReturnType<typeof service.gcWorktrees>>
    try {
      result = await service.gcWorktrees({ now: clock })
    } finally {
      store.update = originalUpdate
    }
    expect(result.cleaned.map((c) => c.ticketId)).toEqual([a.id])
    const skippedB = result.skipped.find((s) => s.ticketId === b.id)!
    expect(skippedB.reason).toBe('state_changed')
    expect(skippedB.detail).toContain('复核未通过')
    expect(skippedB.detail).toContain('not_final')
    expect(existsSync(b.worktree!.path)).toBe(true)
    expect((await ticketOf(b.id)).worktree).toBeDefined()
  })

  it('B3 同进程持锁（pid === process.pid 且新鲜）→ locked；陈旧同进程锁不挡 GC', async () => {
    const t = await doneTicket('同进程锁')
    const wt = t.worktree!
    await writeFile(join(wt.path, '.alflow-lock'), JSON.stringify({ owner: 't-1', pid: process.pid, at: clock }))
    const held = await service.gcWorktrees({ ticketIds: [t.id], now: clock })
    expect(held.cleaned).toEqual([])
    expect(held.skipped.find((s) => s.ticketId === t.id)?.reason).toBe('locked')
    expect(existsSync(wt.path)).toBe(true)

    // 陈旧同进程锁（prepare 时写的 at 早已过期）不再挡住 GC。
    await writeFile(join(wt.path, '.alflow-lock'), JSON.stringify({ owner: 't-1', pid: process.pid, at: clock - 8 * DAY }))
    const stale = await service.gcWorktrees({ ticketIds: [t.id], now: clock })
    expect(stale.cleaned.map((c) => c.ticketId)).toEqual([t.id])
    expect(existsSync(wt.path)).toBe(false)
  })

  it('B4 共享路径：两项目共用同一仓库、同票号按分支复用目录 → 终态票 GC skip shared_with_ticket，在途票目录不动', async () => {
    const p2 = await service.createProject({
      name: 'P2 共享仓库',
      repoPath: repo,
      baseBranch: 'main',
      defaultWorkflowId: 'simple-kanban',
    })
    await service.updateProject({ id: p2.id, worktreesRoot })
    const first = await doneTicket('P1 票 1')
    const c2 = await service.createTicket({ projectId: p2.id, title: 'P2 票 1' })
    const live = (await service.prepareWorktree(c2.id, undefined, { syncBase: false })).ticket
    expect(live.number).toBe(first.number)
    expect(await realpath(live.worktree!.path)).toBe(await realpath(first.worktree!.path))
    clock += 8 * DAY

    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned).toEqual([])
    expect(policy.skipped.find((s) => s.ticketId === first.id)?.reason).toBe('shared_with_ticket')
    expect(policy.skipped.find((s) => s.ticketId === live.id)?.reason).toBe('not_final')
    expect(existsSync(first.worktree!.path)).toBe(true)

    const forced = await service.gcWorktrees({ ticketIds: [first.id], force: true, now: clock })
    expect(forced.cleaned).toEqual([])
    expect(forced.skipped.find((s) => s.ticketId === first.id)?.reason).toBe('shared_with_ticket')
    expect(existsSync(first.worktree!.path)).toBe(true)
  })

  it('B4 嵌套路径：关联仓 worktree 被另一项目同号票复用为主 worktree → 终态票 skip shared_with_ticket', async () => {
    await addSubRepo()
    const first = await doneTicket('P1 带关联仓')
    const subPath = first.repositoryWorktrees!.sub!.path
    const p2 = await service.createProject({
      name: 'P2 直连子仓',
      repoPath: subRepo!,
      baseBranch: 'main',
      defaultWorkflowId: 'simple-kanban',
    })
    await service.updateProject({ id: p2.id, worktreesRoot })
    const c2 = await service.createTicket({ projectId: p2.id, title: 'P2 同号票' })
    const live = (await service.prepareWorktree(c2.id, undefined, { syncBase: false })).ticket
    expect(await realpath(live.worktree!.path)).toBe(await realpath(subPath))
    clock += 8 * DAY

    const policy = await service.gcWorktrees({ now: clock })
    expect(policy.cleaned).toEqual([])
    expect(policy.skipped.find((s) => s.ticketId === first.id)?.reason).toBe('shared_with_ticket')
    expect(existsSync(first.worktree!.path)).toBe(true)
    expect(existsSync(subPath)).toBe(true)

    const forced = await service.gcWorktrees({ ticketIds: [first.id], force: true, now: clock })
    expect(forced.cleaned).toEqual([])
    expect(forced.skipped.find((s) => s.ticketId === first.id)?.reason).toBe('shared_with_ticket')
    expect(existsSync(subPath)).toBe(true)
  })

  it('S5 / S8：策略模式忽略 force（脏票不批量丢弃）；detached HEAD 跳过', async () => {
    const dirty = await doneTicket('policy force 无效')
    await writeFile(join(dirty.worktree!.path, 'wip.txt'), 'x')
    const detached = await doneTicket('detached HEAD')
    await git(detached.worktree!.path, ['checkout', '--quiet', '--detach', 'HEAD'])
    clock += 8 * DAY
    const r = await service.gcWorktrees({ now: clock, force: true })
    expect(r.cleaned.map((c) => c.ticketId)).not.toContain(dirty.id)
    expect(r.cleaned.map((c) => c.ticketId)).not.toContain(detached.id)
    expect(r.skipped.find((s) => s.ticketId === dirty.id)?.reason).toBe('dirty')
    expect(r.skipped.find((s) => s.ticketId === detached.id)?.reason).toBe('detached_head')
    expect(existsSync(dirty.worktree!.path)).toBe(true)
    expect(existsSync(detached.worktree!.path)).toBe(true)

    // 定向 force 仍然可以删脏票（force 只在定向模式生效）。
    const targeted = await service.gcWorktrees({ ticketIds: [dirty.id], force: true, now: clock })
    expect(targeted.cleaned.map((c) => c.ticketId)).toEqual([dirty.id])
  })
})
