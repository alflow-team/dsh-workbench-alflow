// #102 · C：发版事实对账（只读 + 自动 record_release） + persistCheck 持久化回读。
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'
import { RELEASE_FACTS_INTERVAL_MS, releaseMemberTicketIds, runReleaseFactsReconciliation } from '../src/host/release-facts'
import { createPersistCheckScheduler, PERSIST_CHECK_AFTER_MS } from '../src/domain/persist-check'
import { expectedReleaseVersion } from '../src/domain/release-verification'

const releaseFlow: WorkflowDef = {
  templateId: 'release-flow',
  name: '发版流程',
  version: '2',
  kind: 'release',
  steps: [
    { id: 'stocking', title: '备货', isStart: true },
    { id: 'release-plan', title: '发布准备' },
    { id: 'release-approval', title: '发布审批', gate: true, approvalBy: 'user', approvalKind: 'release', skippable: false },
    { id: 'production-deploy', title: '上线部署' },
    { id: 'production-smoke', title: '正式环境验证', gate: true, assigneeRole: 'tester', skippable: false },
  ],
  edges: [
    { from: 'stocking', to: 'release-plan' },
    { from: 'release-plan', to: 'release-approval' },
    { from: 'release-approval', to: 'production-deploy' },
    { from: 'production-deploy', to: 'production-smoke' },
    { from: 'production-smoke', to: 'done' },
  ],
  completionModes: [{ id: 'published', name: '已发布', requiresVersion: true }],
}

const memberFlow: WorkflowDef = {
  templateId: 't-member',
  name: '成员流程',
  version: '1',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'release-wait', title: '待发版', awaitingRelease: true },
  ],
  edges: [{ from: 'dev', to: 'release-wait' }],
  completionModes: [
    { id: 'released', name: '已上线', requiresVersion: true },
    { id: 'unreleased', name: '未发布' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-release-facts-'))
  store = createStore(root)
  clock = 1_000
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(memberFlow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-member' })
  projectId = project.id
  await service.setProjectWorkflows({ projectId, workflowIds: ['t-member', 'release-flow'] })
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

const getTicket = async (id: string): Promise<Ticket> =>
  (await service.read()).state.tickets.find((item) => item.id === id)!

async function setupRelease(version: string) {
  // 成员先进「待发版」（时间早于发版票上线），再让发版票完成 —— 这才是一班车的装车成员。
  const member = await service.createTicket({
    projectId,
    title: '待发版成员票',
    workflowId: 't-member',
    creatorSessionId: 'main-1',
    autoDispatch: false,
  })
  await service.moveTicket({ ticketId: member.id, to: 'release-wait', actor: 'main' })
  const release = await service.createTicket({
    projectId,
    title: `发版 ${version}：对账测试`,
    workflowId: 'release-flow',
    releaseVersion: version,
    creatorSessionId: 'main-1',
    autoDispatch: false,
  })
  await store.update((state) => {
    const t = state.tickets.find((item) => item.id === release.id)!
    // #114 B1：终态票不再对账 → #102 旧用例改用「在途发版票」形态（production-smoke）。
    t.status = 'production-smoke'
    t.completion = { modeId: 'published', modeName: '已发布', version, at: clock++ }
    t.deployedRev = 'abc123'
    t.deployedAt = clock++
  })
  return { releaseId: release.id, memberId: member.id }
}

const jsonFetch = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch

describe('#102 · C 发版事实对账', () => {
  it('公网版本匹配 → 写 releaseVerification 并自动 record_release，成员票 done', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    const summary = await runReleaseFactsReconciliation({
      service,
      fetchImpl: jsonFetch({ version: '1.36.99', sha256: 'a'.repeat(64) }),
      now: () => clock++,
      feedUrl: 'https://feed.test/update.json',
    })
    expect(summary.matched).toBe(1)
    expect(summary.autoRecorded).toBe(1)
    const release = await getTicket(releaseId)
    expect(release.releaseVerification).toMatchObject({
      expectedVersion: '1.36.99',
      observedVersion: '1.36.99',
      observedSha: 'a'.repeat(64),
    })
    expect(release.releaseVerification?.mismatch).not.toBe(true)
    expect(release.releaseVerification?.matchedAt).toBeDefined()
    expect(release.releaseVerification?.autoRecordedAt).toBeDefined()
    const member = await getTicket(memberId)
    expect(member.status).toBe('done')
    expect(member.releaseRecord?.version).toBe('1.36.99')
    expect(member.completion?.version).toBe('1.36.99')
  })

  it('公网版本不匹配 → mismatch + 活动流 warning，不回写成员票', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    const summary = await runReleaseFactsReconciliation({
      service,
      fetchImpl: jsonFetch({ version: '1.36.98', sha256: 'b'.repeat(64) }),
      now: () => clock++,
      feedUrl: 'https://feed.test/update.json',
    })
    expect(summary.mismatch).toBe(1)
    expect(summary.autoRecorded).toBe(0)
    const release = await getTicket(releaseId)
    expect(release.releaseVerification?.mismatch).toBe(true)
    expect(release.releaseVerification?.observedVersion).toBe('1.36.98')
    expect(release.releaseVerification?.matchedAt).toBeUndefined()
    const member = await getTicket(memberId)
    expect(member.status).toBe('release-wait')
    expect(member.releaseRecord).toBeUndefined()
    const activities = (await service.read()).state.activities.filter((a) => a.ticketId === releaseId)
    expect(activities.some((a) => a.text.includes('发版对账 warning') && a.text.includes('mismatch'))).toBe(true)
    // 下一轮仍不匹配：不重复堆 warning
    const before = activities.length
    await runReleaseFactsReconciliation({
      service, fetchImpl: jsonFetch({ version: '1.36.98' }), now: () => clock++, feedUrl: 'https://feed.test/update.json',
    })
    const after = (await service.read()).state.activities.filter((a) => a.ticketId === releaseId).length
    expect(after).toBe(before)
  })

  it('文档票只记 docs-only 无公网产物，跳过版本比对', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    await store.update((state) => {
      state.tickets.find((item) => item.id === releaseId)!.description = 'docs-only 文档票：无公网产物'
    })
    const summary = await runReleaseFactsReconciliation({ service, fetchImpl: jsonFetch({ version: 'x' }), now: () => clock++ })
    expect(summary.skipped).toBe(1)
    const release = await getTicket(releaseId)
    expect(release.releaseVerification?.docsOnly).toBe(true)
    expect((await getTicket(memberId)).status).toBe('release-wait')
  })
})

describe('#102 · C persistCheck 持久化回读', () => {
  it('move_ticket 返回 persistCheck；30s 后回读不一致 → persist_lost + 重放后状态正确', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const scheduler = createPersistCheckScheduler({
      readStatus: async (ticketId) => (await service.read()).state.tickets.find((t) => t.id === ticketId)?.status,
      onPersistLost: (hint, actual) => service.recordPersistLost(hint, actual),
    })
    service.setPersistCheckScheduler((task) => scheduler.schedule(task))
    const t = await service.createTicket({ projectId, title: '回读测试', workflowId: 't-member', creatorSessionId: 'main-1', autoDispatch: false })
    await service.dispatch({ ticketId: t.id, nodeId: 'dev', orchestratorSessionId: 'main-1' })
    await service.bindNodeChild(t.id, 'dev', 'child-1')
    const moved = await service.moveTicket({ ticketId: t.id, to: 'done', actor: 'main', skipRemaining: true, skipReason: '收口' })
    expect(moved.persistCheck).toEqual({ afterMs: PERSIST_CHECK_AFTER_MS, ticketId: t.id, expectedStatus: 'done', fromStatus: 'dev' })
    // 模拟同步旧值把状态覆盖回迁出前
    await store.update((state) => { state.tickets.find((x) => x.id === t.id)!.status = 'dev' })
    await vi.advanceTimersByTimeAsync(PERSIST_CHECK_AFTER_MS)
    await scheduler.waitForIdle()
    const state = (await service.read()).state
    expect(state.tickets.find((x) => x.id === t.id)!.status).toBe('done')
    expect(state.activities.some((a) => a.ticketId === t.id && a.text.includes('persist_lost'))).toBe(true)
    scheduler.dispose()
  })

  it('回读一致时什么都不做（不写 persist_lost）', async () => {
    vi.useFakeTimers()
    const lost: unknown[] = []
    const scheduler = createPersistCheckScheduler({
      readStatus: async (ticketId) => (await service.read()).state.tickets.find((t) => t.id === ticketId)?.status,
      onPersistLost: (hint, actual) => { lost.push([hint, actual]) },
    })
    service.setPersistCheckScheduler((task) => scheduler.schedule(task))
    const t = await service.createTicket({ projectId, title: '回读一致', workflowId: 't-member', creatorSessionId: 'main-1', autoDispatch: false })
    await service.moveTicket({ ticketId: t.id, to: 'release-wait', actor: 'main' })
    await vi.advanceTimersByTimeAsync(PERSIST_CHECK_AFTER_MS)
    await scheduler.waitForIdle()
    expect(lost).toHaveLength(0)
    expect((await getTicket(t.id)).status).toBe('release-wait')
    scheduler.dispose()
  })

  it('回读已被合法后续流转推进 → 不 persist_lost、不重放，记 persist_superseded info（M1）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const scheduler = createPersistCheckScheduler({
      readStatus: async (ticketId) => (await service.read()).state.tickets.find((t) => t.id === ticketId)?.status,
      onPersistLost: (hint, actual) => service.recordPersistLost(hint, actual),
      onPersistSuperseded: (hint, actual) => service.recordPersistSuperseded(hint, actual),
    })
    service.setPersistCheckScheduler((task) => scheduler.schedule(task))
    const t = await service.createTicket({ projectId, title: '被后续推进', workflowId: 't-member', creatorSessionId: 'main-1', autoDispatch: false })
    const moved = await service.moveTicket({ ticketId: t.id, to: 'release-wait', actor: 'main' })
    expect(moved.persistCheck).toMatchObject({ expectedStatus: 'release-wait', fromStatus: 'dev' })
    // 30s 内被另一台设备合法推进到 done（既不是 fromStatus，也不是 expectedStatus）
    await store.update((state) => { state.tickets.find((x) => x.id === t.id)!.status = 'done' })
    await vi.advanceTimersByTimeAsync(PERSIST_CHECK_AFTER_MS)
    await scheduler.waitForIdle()
    const state = (await service.read()).state
    expect(state.tickets.find((x) => x.id === t.id)!.status).toBe('done')
    expect(state.activities.some((a) => a.ticketId === t.id && a.text.includes('persist_lost'))).toBe(false)
    expect(state.activities.some((a) => a.ticketId === t.id && a.text.includes('persist_superseded'))).toBe(true)
    scheduler.dispose()
  })
})

describe('#102 · C 审查 B1 回归 · 对账幂等与成员收窄', () => {
  it('连续 3 轮对账只自动回写 1 次：autoRecordedAt 不被清、评论只 1 条', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    const spy = vi.spyOn(service, 'recordReleaseCompletion')
    for (let i = 0; i < 3; i += 1) {
      await runReleaseFactsReconciliation({
        service,
        fetchImpl: jsonFetch({ version: '1.36.99' }),
        now: () => clock++,
        feedUrl: 'https://feed.test/update.json',
      })
    }
    expect(spy).toHaveBeenCalledTimes(1)
    const release = await getTicket(releaseId)
    expect(release.releaseVerification?.autoRecordedAt).toBeDefined()
    const comments = (await service.read()).state.activities.filter((a) => a.ticketId === releaseId && a.text.includes('发版回写'))
    expect(comments).toHaveLength(1)
    expect((await getTicket(memberId)).status).toBe('done')
    spy.mockRestore()
  })

  it('匹配后新进「待发版」的票（下一班车）不会被旧发版票回写', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    const { state: before } = await service.read()
    expect(releaseMemberTicketIds(before, before.tickets.find((t) => t.id === releaseId)!)).toContain(memberId)

    const late = await service.createTicket({ projectId, title: '下一班车', workflowId: 't-member', creatorSessionId: 'main-1', autoDispatch: false })
    await service.moveTicket({ ticketId: late.id, to: 'release-wait', actor: 'main' })
    const { state: after } = await service.read()
    expect(releaseMemberTicketIds(after, after.tickets.find((t) => t.id === releaseId)!)).not.toContain(late.id)

    await runReleaseFactsReconciliation({
      service,
      fetchImpl: jsonFetch({ version: '1.36.99' }),
      now: () => clock++,
      feedUrl: 'https://feed.test/update.json',
    })
    expect((await getTicket(memberId)).status).toBe('done')
    const lateTicket = await getTicket(late.id)
    expect(lateTicket.status).toBe('release-wait')
    expect(lateTicket.releaseRecord).toBeUndefined()
  })

  it('完整结果替换不丢 autoRecordedAt，并清掉旧的 mismatch', async () => {
    const { releaseId, memberId } = await setupRelease('1.36.99')
    await runReleaseFactsReconciliation({
      service, fetchImpl: jsonFetch({ version: '1.36.98' }), now: () => clock++, feedUrl: 'https://feed.test/update.json',
    })
    expect((await getTicket(releaseId)).releaseVerification?.mismatch).toBe(true)
    await runReleaseFactsReconciliation({
      service, fetchImpl: jsonFetch({ version: '1.36.99' }), now: () => clock++, feedUrl: 'https://feed.test/update.json',
    })
    const after = await getTicket(releaseId)
    expect(after.releaseVerification?.mismatch).toBeUndefined()
    expect(after.releaseVerification?.autoRecordedAt).toBeDefined()
    expect((await getTicket(memberId)).status).toBe('done')
    // 再写一次完整结果（不带 autoRecordedAt）也不会把守卫清掉
    await service.recordReleaseVerification(releaseId, {
      expectedVersion: '1.36.99',
      observedVersion: '1.36.99',
      matchedAt: 1,
      checkedAt: clock++,
      source: 'https://feed.test/update.json',
    }, { replaceOutcome: true })
    const again = await getTicket(releaseId)
    expect(again.releaseVerification?.autoRecordedAt).toBeDefined()
    expect(again.releaseVerification?.matchedAt).toBe(after.releaseVerification?.matchedAt)
  })

  it('M2：同一轮多张插件票只拉一次 feed', async () => {
    await setupRelease('1.36.99')
    // #158：同项目同时只能有一张在途发版票；第二张放到另一个项目（同一账号仍只拉一次 feed）。
    const otherProject = await service.createProject({ name: 'P2', defaultWorkflowId: 't-member' })
    await service.setProjectWorkflows({ projectId: otherProject.id, workflowIds: ['t-member', 'release-flow'] })
    const release2 = await service.createTicket({
      projectId: otherProject.id, title: '发版 1.36.99：第二张', workflowId: 'release-flow', releaseVersion: '1.36.99', creatorSessionId: 'main-1', autoDispatch: false,
    })
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === release2.id)!
      t.status = 'production-smoke'
      t.completion = { modeId: 'published', modeName: '已发布', version: '1.36.99', at: clock++ }
      t.deployedRev = 'abc123'
      t.deployedAt = clock++
    })
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response(JSON.stringify({ version: '1.36.99' }), { status: 200 })
    }) as unknown as typeof fetch
    const summary = await runReleaseFactsReconciliation({
      service, fetchImpl, now: () => clock++, feedUrl: 'https://feed.test/update.json', autoRecordRelease: false,
    })
    expect(summary.matched).toBe(2)
    expect(calls).toBe(1)
  })

  it('S1（安全审查 r1）：fetchJson 带 redirect:"manual"，不跟随重定向', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = []
    const spyFetch = (async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init })
      return new Response(JSON.stringify({ version: '1.36.99', sha256: 'a'.repeat(64) }), { status: 200 })
    }) as unknown as typeof fetch
    await setupRelease('1.36.99')
    await runReleaseFactsReconciliation({ service, fetchImpl: spyFetch, now: () => clock++, feedUrl: 'https://feed.test/update.json' })
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((c) => (c.init as RequestInit | undefined)?.redirect === 'manual')).toBe(true)
  })
})

describe('#70 R6-1（顺手修，非阻断）：版本派生去掉前导 v', () => {
  it('标题「发版 v1.2.3」→ 1.2.3；描述「版本号：v2.0.0」→ 2.0.0；completion 仍优先', () => {
    expect(expectedReleaseVersion({ title: '发版 v1.2.3：修复', description: '' })).toBe('1.2.3')
    expect(expectedReleaseVersion({ title: '某标题', description: '版本号：v2.0.0' })).toBe('2.0.0')
    expect(expectedReleaseVersion({
      title: '发版 v1.2.3：修复',
      description: '',
      completion: { modeId: 'published', modeName: '已发布', version: 'v9.9.9', at: 1 },
    })).toBe('9.9.9')
  })
})
describe('#114 B · 终态票不再对账 / 结果全同不写票 / 5min 间隔', () => {
  it('B4：14 张 done 票 + 1 张在途票，连续 3 轮对账：done updatedAt 不变、outbox 不增长', async () => {
    const doneIds: string[] = []
    for (let i = 0; i < 14; i += 1) {
      const { releaseId } = await setupRelease(`1.36.${38 + i}`)
      // #158：本地预检不允许同项目同时两张在途发版票；本用例要的是 14 张 done 票，逐张收口后再建下一张。
      await store.update((state) => {
        state.tickets.find((item) => item.id === releaseId)!.status = 'done'
      })
      doneIds.push(releaseId)
    }
    // setupRelease 现在造的是在途票；这 14 张改回终态 done（B4 场景）。
    await store.update((state) => {
      for (const id of doneIds) state.tickets.find((item) => item.id === id)!.status = 'done'
    })
    // 1 张在途发版票（stocking）：预置成与下一轮观测完全一致的对账结果 → same → 不写票。
    const inflight = await service.createTicket({
      projectId, title: '发版 9.9.9：在途发版票', workflowId: 'release-flow', releaseVersion: '9.9.9', creatorSessionId: 'main-1', autoDispatch: false,
    })
    expect((await getTicket(inflight.id)).status).toBe('stocking')
    await store.update((state) => {
      const t = state.tickets.find((item) => item.id === inflight.id)!
      t.releaseVerification = {
        expectedVersion: '9.9.9', observedVersion: '1.36.98', observedSha: 'b'.repeat(64),
        source: 'https://feed.test/update.json', checkedAt: 1, mismatch: true,
      }
      t.updatedAt = 12_345
    })
    const updatedBefore = await Promise.all(doneIds.map(async (id) => (await getTicket(id)).updatedAt))
    let storeChanges = 0
    const off = store.onChange((list) => { storeChanges += list.length })
    try {
      for (let round = 0; round < 3; round += 1) {
        const summary = await runReleaseFactsReconciliation({
          service,
          fetchImpl: jsonFetch({ version: '1.36.98', sha256: 'b'.repeat(64) }),
          now: () => clock++,
          feedUrl: 'https://feed.test/update.json',
        })
        expect(summary.checked).toBe(1) // 只对 1 张在途票；14 张 done 被跳过
        expect(summary.mismatch).toBe(1)
      }
    } finally {
      off()
    }
    const updatedAfter = await Promise.all(doneIds.map(async (id) => (await getTicket(id)).updatedAt))
    expect(updatedAfter).toEqual(updatedBefore)
    expect(storeChanges).toBe(0) // 无 store 变更 → 同步引擎 store.onChange 不入队 → outbox 不增长
  })

  it('B2：mismatch 结果全同 → 不写票面、不刷新 checkedAt（updatedAt 不变）', async () => {
    const { releaseId } = await setupRelease('1.36.99')
    const input = {
      expectedVersion: '1.36.99', observedVersion: '1.36.98', observedSha: 'c'.repeat(64),
      source: 'https://feed.test/update.json', checkedAt: 1_000, mismatch: true,
    }
    await service.recordReleaseVerification(releaseId, input, { replaceOutcome: true })
    const once = await getTicket(releaseId)
    expect(once.releaseVerification?.checkedAt).toBe(1_000)
    const updatedOnce = once.updatedAt
    await service.recordReleaseVerification(releaseId, { ...input, checkedAt: 9_999 }, { replaceOutcome: true })
    const twice = await getTicket(releaseId)
    expect(twice.updatedAt).toBe(updatedOnce)
    expect(twice.releaseVerification?.checkedAt).toBe(1_000)
    // 结果真的变了（observed 变了）→ 照常写。
    await service.recordReleaseVerification(releaseId, { ...input, observedVersion: '1.36.97', checkedAt: 10_000 }, { replaceOutcome: true })
    const changed = await getTicket(releaseId)
    expect(changed.updatedAt).toBeGreaterThan(updatedOnce)
    expect(changed.releaseVerification?.observedVersion).toBe('1.36.97')
  })

  it('B3：对账间隔常量 5min；没有在途发版票时直接 return，不发网络请求', async () => {
    expect(RELEASE_FACTS_INTERVAL_MS).toBe(5 * 60_000)
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ version: '1.36.99' }), { status: 200 }))
    const empty = await runReleaseFactsReconciliation({ service, fetchImpl: fetchSpy as unknown as typeof fetch })
    expect(empty.checked).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    // 只有 done 票 → 仍无候选，不探测。
    await setupRelease('1.36.99')
    await store.update((state) => {
      for (const item of state.tickets) if (item.workflowId === 'release-flow') item.status = 'done'
    })
    const afterDone = await runReleaseFactsReconciliation({ service, fetchImpl: fetchSpy as unknown as typeof fetch, now: () => clock++ })
    expect(afterDone.checked).toBe(0)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
