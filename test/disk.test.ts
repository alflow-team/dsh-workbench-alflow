// M12-D / M26：磁盘水位告警（阈值 / 去重 / 再提醒 / 归档项目跳过）与可配天数清理（只列终态 / 脏工作区保护 / 真实删除）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { CLEANUP_IDLE_MS, MIN_DISK_WARN_BYTES } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let root: string
let clock: number
let service: WorkbenchService
let projectId: string

const DAY = 86_400_000
const T0 = Date.now()

async function newTicket(title: string) {
  const t = await service.createTicket({ projectId, title })
  return (await service.prepareWorktree(t.id, join(root, 'worktrees'))).ticket
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-disk-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'data')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'a.txt'), 'hello\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  clock = T0
  service = new WorkbenchService(createStore(root), () => clock)
  service.setPaths({ root })
  await service.seedBuiltinTemplates([JSON.parse(await readFile(new URL('../templates/simple-kanban.json', import.meta.url), 'utf8'))])
  const p = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'simple-kanban' })
  projectId = p.id
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('settings.update / scanDisk', () => {
  it('阈值：默认空、可设、非法 422、null 恢复默认', async () => {
    expect(await service.getSettings()).toEqual({})
    expect(await service.updateSettings({ diskWarnBytes: 6 * 1024 ** 3 })).toEqual({ diskWarnBytes: 6 * 1024 ** 3 })
    expect((await service.read()).state.settings).toEqual({ diskWarnBytes: 6 * 1024 ** 3 })
    await expect(service.updateSettings({ diskWarnBytes: 1024 })).rejects.toMatchObject({ code: 'invalid_threshold', status: 422 })
    expect(await service.updateSettings({ diskWarnBytes: null })).toEqual({})
    expect((await service.read()).state.settings).toBeUndefined()
  })

  it('M26 清理天数：默认 7 天、可设 1–365、非法 422、null 恢复默认', async () => {
    expect(await service.getSettings()).toEqual({})
    expect(await service.updateSettings({ cleanupAfterDays: 3 })).toEqual({ cleanupAfterDays: 3 })
    await expect(service.updateSettings({ cleanupAfterDays: 0 })).rejects.toMatchObject({ code: 'invalid_threshold' })
    await expect(service.updateSettings({ cleanupAfterDays: 366 })).rejects.toMatchObject({ code: 'invalid_threshold' })
    await expect(service.updateSettings({ cleanupAfterDays: 1.5 })).rejects.toMatchObject({ code: 'invalid_threshold' })
    expect(await service.updateSettings({ cleanupAfterDays: null })).toEqual({})
  })

  it('没有数据目录（纯领域）时 scanDisk 返回空', async () => {
    const bare = new WorkbenchService(createStore(join(tmp, 'bare')))
    expect(await bare.scanDisk()).toMatchObject({ projects: [], totalBytes: 0, created: [] })
  })

  it('项目级 worktreesRoot：磁盘水位扫描自定义目录', async () => {
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    const customRoot = join(tmp, 'DS', 'worktrees')
    await service.updateProject({ id: projectId, worktreesRoot: customRoot })
    const t = await newTicket('自定义盘上的票')
    expect(t.worktree?.path.startsWith(join(customRoot, projectId))).toBe(true)
    const big = join(t.worktree!.path, 'big.bin')
    await writeFile(big, '')
    await truncate(big, 110 * 1024 * 1024)
    const r = await service.scanDisk()
    expect(r.projects).toContainEqual({ projectId, bytes: r.totalBytes })
    expect(r.totalBytes).toBeGreaterThanOrEqual(110 * 1024 * 1024)
  })

  it('超阈值：每个项目一条 main.disk_usage（pending 去重，读不隐藏）；阈值调高后条件关闭、再调低重开', async () => {
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    const t = await newTicket('占空间的票')
    // 稀疏文件：逻辑大小 110 MiB，不真的写盘
    const big = join(t.worktree!.path, 'big.bin')
    await writeFile(big, '')
    await truncate(big, 110 * 1024 * 1024)
    expect((await stat(big)).size).toBe(110 * 1024 * 1024)

    const first = await service.scanDisk()
    expect(first.thresholdBytes).toBe(MIN_DISK_WARN_BYTES)
    expect(first.totalBytes).toBeGreaterThanOrEqual(110 * 1024 * 1024)
    expect(first.projects).toEqual([{ projectId, bytes: first.totalBytes }])
    expect(first.created).toHaveLength(1)
    expect(first.created[0]).toMatchObject({
      type: 'disk_usage', messageType: 'main.disk_usage', recipient: 'main', status: 'pending',
      projectId, actor: 'host', read: false,
    })
    expect(first.created[0]!.ticketId).toBeUndefined()
    expect(first.created[0]!.detail).toMatch(/超过阈值/)
    // #130：磁盘告警归 main 队列，不再进用户收件箱。
    expect(await service.listInbox()).toEqual([])
    expect(await service.listMainQueue()).toHaveLength(1)

    // 同项目已有 pending → 不重复
    expect((await service.scanDisk()).created).toEqual([])
    expect(await service.listMainQueue()).toHaveLength(1)

    // main 本地记已读不隐藏 pending，也不会重复生成新提醒。
    expect(await service.markInboxRead([first.created[0]!.id])).toMatchObject({ marked: 1 })
    expect((await service.scanDisk()).created).toEqual([])
    expect(await service.listMainQueue()).toHaveLength(1)

    // 阈值调到 1 GiB → 不再生成，并按条件关闭已有告警。
    await service.updateSettings({ diskWarnBytes: 1024 ** 3 })
    expect((await service.scanDisk()).created).toEqual([])
    expect(await service.listMainQueue()).toEqual([])
    const closed = (await service.listInbox({ recipient: 'main', scope: 'all' })).find((e) => e.id === first.created[0]!.id)
    expect(closed).toMatchObject({ status: 'resolved', read: true })

    // 再调低阈值 → 同一 fact 重开（新周期未读），不新增第二条。
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    const again = await service.scanDisk()
    expect(again.created).toHaveLength(1)
    expect(again.created[0]!.id).toBe(first.created[0]!.id)
    expect(again.created[0]).toMatchObject({ status: 'pending', read: false })
    expect((await service.listMainQueue())).toHaveLength(1)
  })

  it('未超阈值不生成事件', async () => {
    await newTicket('小票')
    const r = await service.scanDisk()
    expect(r.totalBytes).toBeGreaterThan(0)
    expect(r.created).toEqual([])
  })

  it('M26 归档项目不计入磁盘水位', async () => {
    await service.updateSettings({ diskWarnBytes: MIN_DISK_WARN_BYTES })
    const p2 = await service.createProject({ name: '归档项目', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'simple-kanban' })
    const t = await service.createTicket({ projectId: p2.id, title: '归档项目的票' })
    const prepared = await service.prepareWorktree(t.id, join(root, 'worktrees'))
    const big = join(prepared.ticket.worktree!.path, 'big.bin')
    await writeFile(big, '')
    await truncate(big, 110 * 1024 * 1024)
    await service.setProjectArchived(p2.id, true)
    const r = await service.scanDisk()
    expect(r.projects).toEqual([])
    expect(r.totalBytes).toBe(0)
    expect(r.created).toEqual([])
  })
})

describe('listCleanupCandidates / cleanupWorktrees', () => {
  async function fixture() {
    const a = await newTicket('A 完成 31 天且有改动')
    const b = await newTicket('B 刚完成')
    const c = await newTicket('C 老但未完成')
    const d = await newTicket('D 已归档，目录被手工删')
    const e = await newTicket('E 已归档，干净')
    // simple-kanban：todo → executing → done，沿着边走
    const finish = async (id: string) => {
      await service.moveTicket({ ticketId: id, to: 'executing', actor: 'u' })
      await service.moveTicket({ ticketId: id, to: 'done', actor: 'u', skipRemaining: true, skipReason: '测试' })
    }
    await finish(a.id)
    await service.setTicketArchived(d.id, true)
    await service.setTicketArchived(e.id, true)
    await writeFile(join(a.worktree!.path, 'uncommitted.txt'), 'x')
    await rm(d.worktree!.path, { recursive: true, force: true })
    clock += CLEANUP_IDLE_MS + DAY
    await finish(b.id) // 刚完成 → 不该列
    return { a, b, c, d, e }
  }

  it('只列终态 / 归档且达到清理天数（默认 7 天）的；脏工作区与目录缺失要标出来', async () => {
    const { a, b, c, d, e } = await fixture()
    const list = await service.listCleanupCandidates(projectId)
    expect(list.map((x) => x.ticket.id)).toEqual([a.id, d.id, e.id])
    expect(list.map((x) => x.ticket.id)).not.toContain(b.id)
    expect(list.map((x) => x.ticket.id)).not.toContain(c.id)
    const byId = Object.fromEntries(list.map((x) => [x.ticket.id, x]))
    expect(byId[a.id]).toMatchObject({ dirty: true, missing: false, idleDays: 8 })
    expect(byId[d.id]).toMatchObject({ dirty: false, missing: true })
    expect(byId[e.id]).toMatchObject({ dirty: false, missing: false })
    expect((await service.listCleanupCandidates('other-project'))).toEqual([])
  })

  it('脏工作区默认跳过、force 才删；非终态 / 未满清理天数拒绝；目录已不存在直接清记录', async () => {
    const { a, b, c, d, e } = await fixture()

    expect((await service.cleanupWorktrees({ ticketIds: [a.id] })).skipped).toEqual([{ ticketId: a.id, reason: 'dirty' }])
    expect(existsSync(a.worktree!.path)).toBe(true)
    expect((await service.cleanupWorktrees({ ticketIds: [b.id] })).skipped[0]!.reason).toBe('not_eligible')
    expect((await service.cleanupWorktrees({ ticketIds: [c.id] })).skipped[0]!.reason).toBe('not_eligible')
    expect((await service.cleanupWorktrees({ ticketIds: ['nope'] })).skipped).toEqual([{ ticketId: 'nope', reason: 'no_worktree' }])

    // 干净的：目录 + 分支都删，票保留，活动记录
    const eRes = await service.cleanupWorktrees({ ticketIds: [e.id] })
    expect(eRes.cleaned.map((t) => t.id)).toEqual([e.id])
    expect(existsSync(e.worktree!.path)).toBe(false)
    expect(await git(repo, ['branch', '--list', e.worktree!.branch])).toBe('')
    const after = (await service.read()).state
    expect(after.tickets.find((t) => t.id === e.id)!.worktree).toBeUndefined()
    expect(after.activities.at(-1)).toMatchObject({ type: 'worktree', ticketId: e.id })
    expect(after.activities.at(-1)!.text).toContain('清理 worktree')

    // 目录已不在：prune 登记 + 删分支 + 清记录
    const dRes = await service.cleanupWorktrees({ ticketIds: [d.id] })
    expect(dRes.cleaned).toHaveLength(1)
    expect(await git(repo, ['branch', '--list', d.worktree!.branch])).toBe('')
    expect((await git(repo, ['worktree', 'list'])).includes(d.worktree!.path)).toBe(false)
    expect((await service.read()).state.tickets.find((t) => t.id === d.id)!.worktree).toBeUndefined()

    // 脏的：勾选放弃改动后才删
    const aRes = await service.cleanupWorktrees({ ticketIds: [a.id], force: true })
    expect(aRes.cleaned).toHaveLength(1)
    expect(existsSync(a.worktree!.path)).toBe(false)
    const aAct = (await service.read()).state.activities.filter((x) => x.ticketId === a.id && x.type === 'worktree').at(-1)!
    expect(aAct.text).toContain('已放弃未提交改动')
  })

  it('M26 cleanupAll：一次清掉所有可清理的，脏工作区跳过；天数设置生效', async () => {
    const { a, d, e } = await fixture()
    const r = await service.cleanupAllWorktrees({ projectId })
    expect(new Set(r.cleaned.map((t) => t.id))).toEqual(new Set([d.id, e.id]))
    expect(r.skipped).toEqual([{ ticketId: a.id, reason: 'dirty' }])
    // 改成 60 天：所有票都不再够格
    await service.updateSettings({ cleanupAfterDays: 60 })
    expect(await service.listCleanupCandidates(projectId)).toEqual([])
    expect((await service.cleanupAllWorktrees({ projectId })).cleaned).toEqual([])
  })
})
