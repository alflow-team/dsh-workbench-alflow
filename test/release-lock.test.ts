// #158（#57 有效部分重新实现）：workbench 侧发版票版本硬检查、项目级发版锁本地预检、生命周期释放与防绕过入口。
// #57 的 main 租约 / claim_main / 心跳 / mainSessions 用例不移植（#142 已废除）；本文件只覆盖 PRD AC-12 ~ AC-29。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import { localReleaseLockHolders } from '../src/domain/release-lock'
import { isReleaseTicket } from '../src/domain/completion'
import { RELEASE_FEED_MAX_BYTES, checkReleaseVersionHigher, compareVersions, isReleaseVersionFormat, runReleaseVersionCheck } from '../src/domain/release-version'
import type { WorkflowDef } from '../src/domain/types'

const releaseFlow: WorkflowDef = {
  templateId: 'release-flow-test',
  name: '发版流程',
  version: '1',
  kind: 'release',
  steps: [{ id: 'stocking', title: '备货' }, { id: 'shipped', title: '完成' }],
  edges: [{ from: 'stocking', to: 'shipped' }],
}

const normalFlow: WorkflowDef = {
  templateId: 'normal-flow-test',
  name: '普通流程',
  version: '1',
  steps: [{ id: 'a', title: '入口' }, { id: 'b', title: '结束' }],
  edges: [{ from: 'a', to: 'b' }],
}

const ROUTE = { uiDesign: false, devKind: 'backend' } as const
const exec = (sessionId = 's1') => ({ agent: { sessionId }, signal: new AbortController().signal })
const feedUrl = (version: string) => `data:application/json,${encodeURIComponent(JSON.stringify({ version }))}`

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
  guardFn?: (e: GuardExecution) => string | undefined
  register(d: unknown) {
    const t = d as { name: string; execute: any }
    this.registered.set(t.name, t as never)
  }
  guard(g: (e: GuardExecution) => string | undefined) {
    this.guardFn = g
    return () => undefined
  }
}

function makeTools(options: Record<string, unknown> = {}) {
  const tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(), undefined, options as never)
  return tools
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-release-lock-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(releaseFlow)
  await service.importWorkflow(normalFlow)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** 建一个带 origin/main 的真 git 仓（不发外网）：origin 版本固定为传入版本。 */
async function setupProjectWithRepo(originVersion = '1.0.0', publicVersion = '1.0.0') {
  const base = await mkdtemp(join(tmpdir(), 'alflow-release-repo-'))
  const bare = join(base, 'origin.git')
  const repo = join(base, 'repo')
  execFileSync('git', ['init', '--bare', '-b', 'main', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, repo], { stdio: 'ignore' })
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: originVersion }))
  execFileSync('git', ['-C', repo, 'add', 'package.json'])
  execFileSync('git', ['-C', repo, '-c', 'user.email=test@example.test', '-c', 'user.name=test', 'commit', '-m', 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'push', 'origin', 'main'], { stdio: 'ignore' })

  const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
  await service.setProjectWorkflows({ projectId: project.id, workflowIds: ['normal-flow-test', 'release-flow-test'] })
  await store.update((state) => {
    const current = state.projects.find((item) => item.id === project.id)!
    current.repoPath = repo
    current.delivery = {
      projectType: 'web',
      targets: [],
      releaseCheck: {
        // data: URL 让公网版本读取不依赖网络；origin 版本由真实本地 Git 仓给出。
        updateFeedUrl: `data:application/json,${encodeURIComponent(JSON.stringify({ version: publicVersion }))}`,
        versionPath: 'package.json',
      },
    } as never
  })
  return { project, base, repo }
}

async function createReleaseTicket(projectId: string, title = '发版 1.0.0', version = '1.0.0', sessionId = 's1') {
  return await service.createTicket({
    projectId,
    title,
    workflowId: 'release-flow-test',
    releaseVersion: version,
    actor: 'main',
    creatorSessionId: sessionId,
    route: ROUTE,
  })
}

describe('#158 版本硬检查（领域模块）', () => {
  it('AC-12：格式恰好 3 段数字、可选 v 前缀、不接受预发布后缀', () => {
    expect(compareVersions('1.100.0', '1.99.0')).toBeGreaterThan(0)
    expect(compareVersions('1.36.41', '1.36.41')).toBe(0)
    expect(isReleaseVersionFormat('1.36')).toBe(false)
    expect(isReleaseVersionFormat('1.36.41.0')).toBe(false)
    expect(isReleaseVersionFormat('1.36.41.0.1')).toBe(false)
    expect(isReleaseVersionFormat('v1.36.41')).toBe(true)
    expect(isReleaseVersionFormat('1.36.41')).toBe(true)
    expect(isReleaseVersionFormat('1.36.41-rc1')).toBe(false)
    expect(isReleaseVersionFormat('abc')).toBe(false)
  })

  it('AC-13：target 必须严格高于 public 与 originMain；相等 / 任一来源挡住都拒；数值元组比较', () => {
    expect(checkReleaseVersionHigher({ target: '1.36.42', publicVersion: '1.36.41', originVersion: '1.36.41' })).toMatchObject({ ok: true })
    expect(checkReleaseVersionHigher({ target: '1.36.41', publicVersion: '1.36.41', originVersion: '1.36.41' })).toMatchObject({ ok: false, code: 'release_version_not_higher' })
    expect(checkReleaseVersionHigher({ target: '1.36.40', publicVersion: '1.36.41', originVersion: '1.36.41' })).toMatchObject({ ok: false, code: 'release_version_not_higher' })
    expect(checkReleaseVersionHigher({ target: '1.100.0', publicVersion: '1.99.0', originVersion: '1.99.0' })).toMatchObject({ ok: true })
    const originBlocks = checkReleaseVersionHigher({ target: '1.36.42', publicVersion: '1.36.41', originVersion: '1.36.45' })
    expect(originBlocks).toMatchObject({ ok: false, code: 'release_version_not_higher', target: '1.36.42', public: '1.36.41', originMain: '1.36.45' })
    expect(originBlocks.message).toContain('origin/main')
  })

  it('AC-14：公网 / origin 读不到或格式不对 → release_check_unavailable（source 标明），fail-closed', async () => {
    const baseInput = { target: '1.2.0', updateFeedUrl: 'https://feed.test/update.json', repoPath: '/tmp/repo', versionPath: 'package.json' }
    const notJson = await runReleaseVersionCheck({
      ...baseInput,
      deps: { fetchImpl: (async () => new Response('not json', { status: 200 })) as unknown as typeof fetch, gitShow: async () => '{"version":"1.0.0"}' },
    })
    expect(notJson).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
    const non2xx = await runReleaseVersionCheck({
      ...baseInput,
      deps: { fetchImpl: (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch, gitShow: async () => '{"version":"1.0.0"}' },
    })
    expect(non2xx).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
    const missingVersion = await runReleaseVersionCheck({
      ...baseInput,
      deps: { fetchImpl: (async () => new Response('{"version":""}', { status: 200 })) as unknown as typeof fetch, gitShow: async () => '{"version":"1.0.0"}' },
    })
    expect(missingVersion).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
    const badOrigin = await runReleaseVersionCheck({
      ...baseInput,
      deps: { fetchImpl: (async () => new Response('{"version":"1.0.0"}', { status: 200 })) as unknown as typeof fetch, gitShow: async () => '{"version":"1.2"}' },
    })
    expect(badOrigin).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'origin' })
    const noOrigin = await runReleaseVersionCheck({
      ...baseInput,
      deps: {
        fetchImpl: (async () => new Response('{"version":"1.0.0"}', { status: 200 })) as unknown as typeof fetch,
        gitShow: async () => { throw new Error('git fetch failed') },
      },
    })
    expect(noOrigin).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'origin' })
    const ok = await runReleaseVersionCheck({
      ...baseInput,
      deps: {
        fetchImpl: (async () => new Response('{"version":"1.0.0"}', { status: 200 })) as unknown as typeof fetch,
        gitShow: async () => JSON.stringify({ version: '1.1.0' }),
      },
    })
    expect(ok).toMatchObject({ ok: true, public: '1.0.0', originMain: '1.1.0' })
  })

  it('AC-14：公网超时通过 AbortSignal 中止 → release_check_unavailable(source:public)', async () => {
    const hanging = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch
    const result = await runReleaseVersionCheck({
      target: '1.2.0',
      updateFeedUrl: 'https://feed.test/update.json',
      repoPath: '/tmp/repo',
      versionPath: 'package.json',
      deps: { fetchImpl: hanging, gitShow: async () => '{"version":"1.0.0"}', timeoutMs: 20 },
    })
    expect(result).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
  })

  it('L2：公网 update.json 只接受 https: / data:application/json，响应体超过上限 → fail-closed', async () => {
    const baseInput = { target: '1.2.0', repoPath: '/tmp/repo', versionPath: 'package.json' }
    let fetchCalls = 0
    const countingFetch = (async () => {
      fetchCalls += 1
      return new Response('{"version":"1.0.0"}', { status: 200 })
    }) as unknown as typeof fetch
    for (const url of ['http://feed.test/update.json', 'file:///etc/update.json', 'ftp://feed.test/update.json', 'not a url']) {
      const blocked = await runReleaseVersionCheck({
        ...baseInput,
        updateFeedUrl: url,
        deps: { fetchImpl: countingFetch, gitShow: async () => '{"version":"1.0.0"}' },
      })
      expect(blocked).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
      expect(blocked.message).toContain('协议不被允许')
    }
    expect(fetchCalls).toBe(0)
    const oversized = await runReleaseVersionCheck({
      ...baseInput,
      updateFeedUrl: 'https://feed.test/update.json',
      deps: {
        fetchImpl: (async () => new Response(' '.repeat(RELEASE_FEED_MAX_BYTES + 1), { status: 200 })) as unknown as typeof fetch,
        gitShow: async () => '{"version":"1.0.0"}',
      },
    })
    expect(oversized).toMatchObject({ ok: false, code: 'release_check_unavailable', source: 'public' })
    expect(oversized.message).toContain('上限')
    const dataUrl = await runReleaseVersionCheck({
      ...baseInput,
      updateFeedUrl: feedUrl('1.0.0'),
      deps: { gitShow: async () => '{"version":"1.0.0"}' },
    })
    expect(dataUrl).toMatchObject({ ok: true, public: '1.0.0' })
  })
})

describe('#158 领域层建票校验', () => {
  it('AC-19：顶层发版票缺 / 非法 releaseVersion → 拒；普通流程带 releaseVersion → release_version_unexpected；已有在途发版票 → release_lock_held', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: ['normal-flow-test', 'release-flow-test'] })
    await expect(service.createTicket({ projectId: project.id, title: '发版票', workflowId: 'release-flow-test', actor: 'main', route: ROUTE }))
      .rejects.toMatchObject({ code: 'release_version_required', status: 422 })
    await expect(service.createTicket({ projectId: project.id, title: '发版票', workflowId: 'release-flow-test', releaseVersion: '1.2', actor: 'main', route: ROUTE }))
      .rejects.toMatchObject({ code: 'release_version_invalid', status: 422 })
    await expect(service.createTicket({ projectId: project.id, title: '普通票', workflowId: 'normal-flow-test', releaseVersion: '1.0.0', actor: 'main', route: ROUTE }))
      .rejects.toMatchObject({ code: 'release_version_unexpected', status: 422 })

    const first = await createReleaseTicket(project.id)
    expect(first.releaseTicket).toBe(true)
    expect(first.releaseVersion).toBe('1.0.0')
    const held = await service.createTicket({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', releaseVersion: '1.0.1', actor: 'main', route: ROUTE })
      .catch((error) => error)
    expect(held).toMatchObject({ code: 'release_lock_held', status: 409 })
    expect(held.details?.holders?.[0]).toMatchObject({ ticketId: first.id, number: first.number })
    const normal = await service.createTicket({ projectId: project.id, title: '普通票', workflowId: 'normal-flow-test', actor: 'main', route: ROUTE })
    expect(normal.releaseTicket).toBeUndefined()
  })

  it('AC-18 / AC-19：预生成 id 查重；子任务不是发版票、不写 releaseVersion、不计入 holders；releaseVersion 是共享字段', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: ['normal-flow-test', 'release-flow-test'] })
    const a = await service.createTicket({ id: 'dup-id', projectId: project.id, title: '一', actor: 'main', route: ROUTE })
    expect(a.id).toBe('dup-id')
    await expect(service.createTicket({ id: 'dup-id', projectId: project.id, title: '二', actor: 'main', route: ROUTE }))
      .rejects.toMatchObject({ code: 'ticket_id_exists', status: 409 })

    const parent = await createReleaseTicket(project.id, '发版 1.0.0', '1.0.0')
    const child = await service.createTicket({ projectId: project.id, parentId: parent.id, title: '发版子任务', actor: 'main' })
    expect(child.releaseTicket).toBeUndefined()
    expect(child.releaseVersion).toBeUndefined()
    expect(child.workflowId).toBe('release-flow-test')
    expect(isReleaseTicket(child, (await service.snapshot()).state.workflows)).toBe(false)
    expect(localReleaseLockHolders((await service.snapshot()).state, project.id).map((h) => h.ticketId)).toEqual([parent.id])
    // 共享字段：同步 serializer 不剥离 releaseVersion；releaseTicket 仍只是读时派生缓存。
  })
})

describe('#158 工具层 create_ticket：版本检查 / 锁预检 / 服务端锁', () => {
  it('AC-12：非发版流程传 version → release_version_unexpected；发版流程缺 version / 格式非法 → 拒绝', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: ['normal-flow-test', 'release-flow-test'] })
    const create = makeTools().registered.get('alflow_create_ticket')!.execute
    const unexpected = await create({ projectId: project.id, title: '普通票', version: '1.0.0', route: ROUTE }, exec())
    expect(unexpected).toMatchObject({ ok: false, error: { code: 'release_version_unexpected' } })
    const missing = await create({ projectId: project.id, title: '发版票', workflowId: 'release-flow-test', route: ROUTE }, exec())
    expect(missing).toMatchObject({ ok: false, error: { code: 'release_version_required' } })
    for (const version of ['1.36', '1.36.41.0.1', '1.36.41-rc1', 'abc']) {
      const invalid = await create({ projectId: project.id, title: '发版票', workflowId: 'release-flow-test', version, route: ROUTE }, exec())
      expect(invalid).toMatchObject({ ok: false, error: { code: 'release_version_invalid' } })
    }
  })






  it('B1 / AC-17：releaseCheck 经公开写入路径保存、读回并在建发版票时生效；更新 delivery 不清掉；显式 null 才清除', async () => {
    const { project, base, repo } = await setupProjectWithRepo('1.0.0', '1.0.0')
    // 主仓路径故意不是「带 package.json 的仓」：只有 releaseCheck.repositoryId 解析到关联仓才可能通过。
    await store.update((state) => {
      const current = state.projects.find((item) => item.id === project.id)!
      current.repoPath = join(base, 'main-repo-without-package-json')
      current.repositories = [{ id: 'release-repo', name: 'workbench', repoPath: repo }] as never
    })
    const releaseCheck = { repositoryId: 'release-repo', versionPath: 'package.json', updateFeedUrl: feedUrl('1.0.0') }
    const saved = await service.setProjectDelivery(project.id, {
      targets: [{ id: 'web', kind: 'web' }],
      releaseCheck,
    })
    expect(saved.delivery?.releaseCheck).toEqual(releaseCheck)
    expect((await service.snapshot()).state.projects.find((item) => item.id === project.id)?.delivery?.releaseCheck).toEqual(releaseCheck)

    const create = makeTools().registered.get('alflow_create_ticket')!.execute
    const created = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', route: ROUTE }, exec())
    expect(created).toMatchObject({ ok: true, ticket: { releaseVersion: '1.0.1', releaseTicket: true } })

    // 更新 targets 时省略 releaseCheck → 保留已有配置（不被整体替换清掉）。
    const updated = await service.setProjectDelivery(project.id, { targets: [{ id: 'web', kind: 'web', label: 'Web' }] })
    expect(updated.delivery?.releaseCheck).toEqual(releaseCheck)
    expect((await service.snapshot()).state.projects.find((item) => item.id === project.id)?.delivery?.releaseCheck).toEqual(releaseCheck)

    // 显式置空才清除。
    const cleared = await service.setProjectDelivery(project.id, { targets: [{ id: 'web', kind: 'web' }], releaseCheck: null })
    expect(cleared.delivery?.releaseCheck).toBeUndefined()
    expect((await service.snapshot()).state.projects.find((item) => item.id === project.id)?.delivery?.releaseCheck).toBeUndefined()
  })

  it('M1：显式 releaseCheck.repositoryId 解析不到 → release_check_unavailable(source:origin)，不回落主仓、不发起版本检查', async () => {
    const { project } = await setupProjectWithRepo('1.0.0', '1.0.0')
    await service.setProjectDelivery(project.id, {
      targets: [{ id: 'web', kind: 'web' }],
      releaseCheck: { repositoryId: 'no-such-repo', updateFeedUrl: feedUrl('1.0.0') },
    })
    const create = makeTools().registered.get('alflow_create_ticket')!.execute
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const before = (await service.snapshot()).state.tickets.length
    const blocked = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', route: ROUTE }, exec())
    expect(blocked).toMatchObject({ ok: false, error: { code: 'release_check_unavailable', source: 'origin' } })
    expect(blocked.error.message).toContain('no-such-repo')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect((await service.snapshot()).state.tickets.length).toBe(before)
  })

  it('AC-17：配置的 updateFeedUrl 生效；读不到公网 / origin → release_check_unavailable；无 override 入口', async () => {
    const { project } = await setupProjectWithRepo('1.0.0', '9.9.9')
    const create = makeTools().registered.get('alflow_create_ticket')!.execute
    // 公网（data: URL 配的是 9.9.9）挡住 → not_higher（说明配置的 updateFeedUrl 生效），不是网络。
    const blocked = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', route: ROUTE }, exec())
    expect(blocked).toMatchObject({ ok: false, error: { code: 'release_version_not_higher', public: '9.9.9', originMain: '1.0.0' } })
    // versionPath 读不到 → origin 来源 release_check_unavailable。
    await store.update((state) => {
      const current = state.projects.find((item) => item.id === project.id)!
      current.delivery!.releaseCheck = { updateFeedUrl: `data:application/json,${encodeURIComponent(JSON.stringify({ version: '1.0.0' }))}`, versionPath: 'no/such/file.json' }
    })
    const unavailable = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', route: ROUTE }, exec())
    expect(unavailable).toMatchObject({ ok: false, error: { code: 'release_check_unavailable', source: 'origin' } })
    // 没有任何 override 参数能绕过。
    const before = (await service.snapshot()).state.tickets.length
    const overridden = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', overrideReason: '用户要求跳过版本检查', route: ROUTE }, exec())
    expect(overridden.ok).toBe(false)
    expect((await service.snapshot()).state.tickets.length).toBe(before)
  })
})

describe('#158 生命周期：终态释放 / 迁移 / 防绕过', () => {
  it('AC-21（R5-2）：纯本地模式归档在途发版票后仍占锁；归档的 done 不占锁', async () => {
    const { project } = await setupProjectWithRepo()
    const existing = await createReleaseTicket(project.id)
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === existing.id)!
      ticket.archived = true
    })
    const holders = localReleaseLockHolders((await service.snapshot()).state, project.id)
    expect(holders.map((h) => h.ticketId)).toEqual([existing.id])
    const create = makeTools().registered.get('alflow_create_ticket')!.execute
    const blocked = await create({ projectId: project.id, title: '发版 1.0.1', workflowId: 'release-flow-test', version: '1.0.1', route: ROUTE }, exec())
    expect(blocked).toMatchObject({ ok: false, error: { code: 'release_lock_held' } })
    expect(blocked.error.holders?.[0]).toMatchObject({ ticketId: existing.id })

    await store.update((state) => {
      state.tickets.find((item) => item.id === existing.id)!.status = 'done'
    })
    expect(localReleaseLockHolders((await service.snapshot()).state, project.id)).toEqual([])
  })



})

describe('#158 AC-24 / AC-25 / AC-26：模板 kind 守卫与流程对齐（R5-1）', () => {
  it('AC-24：已归档的非终态票也挡 import(overwrite) / edit(set_kind)；收口后放行', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    const normal = await service.createTicket({ projectId: project.id, title: '在途票', workflowId: 'normal-flow-test', actor: 'main', creatorSessionId: 's1', route: ROUTE })
    await store.update((state) => {
      state.tickets.find((item) => item.id === normal.id)!.archived = true
    })

    await expect(service.importWorkflow({ ...normalFlow, kind: 'release', version: '2' }, { overwrite: true }))
      .rejects.toMatchObject({ code: 'workflow_kind_in_use', status: 409 })
    await expect(service.editWorkflow('normal-flow-test', [{ op: 'set_kind', kind: 'release' }]))
      .rejects.toMatchObject({ code: 'workflow_kind_in_use', status: 409 })
    const unchanged = (await service.snapshot()).state.workflows.find((workflow) => workflow.templateId === 'normal-flow-test')!
    expect(unchanged.kind).toBeUndefined()
    expect(unchanged.version).toBe('1')

    // 收口后（即使仍归档）允许改 kind。
    await store.update((state) => {
      state.tickets.find((item) => item.id === normal.id)!.status = 'done'
    })
    const edited = await service.editWorkflow('normal-flow-test', [{ op: 'set_kind', kind: 'release' }])
    expect(edited.workflow.kind).toBe('release')
    const imported = await service.importWorkflow({ ...normalFlow, version: '3' }, { overwrite: true })
    expect(imported.overwritten).toBe(true)
  })

  it('AC-24：seedBuiltinTemplates 升级改 kind 时跳过并告警；票收口后可升级', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    const inFlight = await service.createTicket({ projectId: project.id, title: '在途票', workflowId: 'normal-flow-test', actor: 'main', creatorSessionId: 's1', route: ROUTE })
    await store.update((state) => {
      state.tickets.find((item) => item.id === inFlight.id)!.archived = true
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const upgrade = { ...normalFlow, version: '2', kind: 'release' as const }
    await service.seedBuiltinTemplates([upgrade])
    let workflow = (await service.snapshot()).state.workflows.find((item) => item.templateId === 'normal-flow-test')!
    expect(workflow.version).toBe('1')
    expect(workflow.kind).toBeUndefined()
    expect(warn.mock.calls.some((call) => String(call[0]).includes('升级已跳过'))).toBe(true)

    await store.update((state) => {
      state.tickets.find((item) => item.id === inFlight.id)!.status = 'done'
    })
    await service.seedBuiltinTemplates([upgrade])
    workflow = (await service.snapshot()).state.workflows.find((item) => item.templateId === 'normal-flow-test')!
    expect(workflow.version).toBe('2')
    expect(workflow.kind).toBe('release')
  })

  it('AC-25：归档在途普通票路径 —— kind 变更被拒、取消归档不重分类，不会出现无 releaseVersion 的幽灵持有者', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    const normal = await service.createTicket({ projectId: project.id, title: '普通票', workflowId: 'normal-flow-test', actor: 'main', creatorSessionId: 's1', route: ROUTE })
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === normal.id)!
      ticket.archived = true
    })
    await expect(service.editWorkflow('normal-flow-test', [{ op: 'set_kind', kind: 'release' }]))
      .rejects.toMatchObject({ code: 'workflow_kind_in_use' })
    await store.update((state) => {
      state.tickets.find((item) => item.id === normal.id)!.archived = false
    })
    const after = (await service.snapshot()).state.tickets.find((item) => item.id === normal.id)!
    expect(isReleaseTicket(after, (await service.snapshot()).state.workflows)).toBe(false)
    expect(after.releaseVersion).toBeUndefined()
    expect(localReleaseLockHolders((await service.snapshot()).state, project.id)).toEqual([])
  })

  it('AC-26：默认流程为 release 时对齐不把无快照存量票重写进发版流程（保留快照 / 待映射 / 写活动）；反向清缓存', async () => {
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 'normal-flow-test' })
    await service.setProjectWorkflows({
      projectId: project.id,
      workflowIds: ['normal-flow-test', 'release-flow-test'],
      defaultWorkflowId: 'release-flow-test',
    })
    const created = await service.createTicket({ projectId: project.id, title: '存量票', workflowId: 'normal-flow-test', actor: 'main', creatorSessionId: 's1', route: ROUTE })
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === created.id)! as unknown as Record<string, unknown>
      delete ticket.workflowId
      delete ticket.workflowSteps
      delete ticket.workflowEdges
      delete ticket.workflowVersion
    })
    const aligned = await service.alignProjectWorkflows(project.id)
    expect(aligned.aligned).toBe(0)
    expect(aligned.needsMapping).toContain(created.id)
    const { state } = await service.snapshot()
    const after = state.tickets.find((item) => item.id === created.id)!
    expect(after.workflowId ?? '').toBe('')
    expect(after.releaseTicket).toBeUndefined()
    expect(after.releaseVersion).toBeUndefined()
    expect(isReleaseTicket(after, state.workflows)).toBe(false)
    expect(localReleaseLockHolders(state, project.id)).toEqual([])
    const activities = state.activities.filter((a) => a.ticketId === created.id && a.actor === 'host')
    expect(activities).toHaveLength(1)
    expect(activities[0]!.text).toContain('不能静默重写进发版流程')
    // 幂等：再对齐不重复写活动、不改票。
    await service.alignProjectWorkflows(project.id)
    const second = (await service.snapshot()).state
    expect(second.activities.filter((a) => a.ticketId === created.id && a.actor === 'host')).toHaveLength(1)

    // 反向：发版票被对齐离开普通流程时清 releaseTicket（releaseVersion 保留），不再算持有者。
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: ['normal-flow-test', 'release-flow-test'], defaultWorkflowId: 'normal-flow-test' })
    const release = await createReleaseTicket(project.id, '发版 2.0.0', '2.0.0')
    await store.update((state) => {
      const ticket = state.tickets.find((item) => item.id === release.id)! as unknown as Record<string, unknown>
      delete ticket.workflowSteps
      delete ticket.workflowEdges
      delete ticket.workflowVersion
      delete ticket.workflowRevision
    })
    expect(localReleaseLockHolders((await service.snapshot()).state, project.id).map((holder) => holder.ticketId)).toContain(release.id)
    const alignedReverse = await service.alignProjectWorkflows(project.id)
    expect(alignedReverse.aligned).toBeGreaterThanOrEqual(1)
    const afterReverse = (await service.snapshot()).state.tickets.find((item) => item.id === release.id)!
    expect(afterReverse.workflowId).toBe('normal-flow-test')
    expect(afterReverse.releaseTicket).toBeUndefined()
    expect(afterReverse.releaseVersion).toBe('2.0.0')
    expect(isReleaseTicket(afterReverse, (await service.snapshot()).state.workflows)).toBe(false)
    expect(localReleaseLockHolders((await service.snapshot()).state, project.id)).toEqual([])
  })
})

describe('#158 AC-27 / AC-28：父子关系守卫与子任务', () => {
  it('AC-27：继承发版流程的子任务不能直接解除；先迁普通流程再解除；合法发版票不能挂到别的任务下；普通父子照常', async () => {
    const { project } = await setupProjectWithRepo()
    const parent = await createReleaseTicket(project.id)
    const tools = makeTools()
    const created = await tools.registered.get('alflow_create_subtask')!.execute(
      { parentTicketId: parent.id, title: '发版子任务', route: ROUTE },
      exec('s1'),
    )
    expect(created.ok).toBe(true)
    const child = created.ticket as typeof parent
    expect(child.workflowId).toBe('release-flow-test')
    expect(child.releaseTicket).toBeUndefined()
    expect(child.releaseVersion).toBeUndefined()

    const blocked = await tools.registered.get('alflow_set_ticket_parent')!.execute({ ticketId: child.id, parentId: '' }, exec('s1'))
    expect(blocked).toMatchObject({ ok: false, error: { code: 'release_workflow_detach_blocked' } })
    const rejected = await service.snapshot()
    expect(rejected.state.tickets.find((t) => t.id === child.id)?.parentId).toBe(parent.id)
    expect(localReleaseLockHolders(rejected.state, project.id).map((h) => h.ticketId)).toEqual([parent.id])

    await service.migrateTicketWorkflow(child.id, { targetWorkflowId: 'normal-flow-test', targetNodeId: 'a', reason: '解除前先迁普通流程' }, 's1')
    const detached = await service.setTicketParent(child.id, null)
    expect(detached.parentId).toBeUndefined()
    expect(isReleaseTicket(detached, rejected.state.workflows)).toBe(false)

    const normalParent = await service.createTicket({ projectId: project.id, title: '普通父任务', workflowId: 'normal-flow-test', actor: 'main', creatorSessionId: 's1', route: ROUTE })
    const normalChild = await service.createTicket({ projectId: project.id, parentId: normalParent.id, title: '普通子任务', actor: 'main', creatorSessionId: 's1' })
    const detachedNormal = await service.setTicketParent(normalChild.id, '')
    expect(detachedNormal.parentId).toBeUndefined()
    await expect(service.setTicketParent(parent.id, normalParent.id)).rejects.toMatchObject({
      code: 'release_ticket_reparent_blocked',
      status: 409,
    })
    const finalState = (await service.snapshot()).state
    expect(finalState.tickets.find((t) => t.id === parent.id)?.parentId).toBeUndefined()
    expect(localReleaseLockHolders(finalState, project.id).map((h) => h.ticketId)).toEqual([parent.id])
  })
})
