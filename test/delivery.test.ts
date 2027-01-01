import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createStore, type JsonStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { parseProjectDelivery } from '../src/domain/delivery'
import type { WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)

async function initGitRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  await run('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  await run('git', ['config', 'user.email', 'a@b.c'], { cwd: dir })
  await run('git', ['config', 'user.name', 'T'], { cwd: dir })
  await writeFile(join(dir, 'a.txt'), 'a')
  await run('git', ['add', '.'], { cwd: dir })
  await run('git', ['commit', '-qm', 'init'], { cwd: dir })
  return (await run('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()
}

const flow: WorkflowDef = {
  templateId: 't-delivery',
  name: 'delivery flow',
  version: '1',
  steps: [
    { id: 'todo', title: '待开始' },
    { id: 'finished', title: '已完成' },
  ],
  edges: [{ from: 'todo', to: 'finished' }],
}

let root: string
let store: JsonStore
let service: WorkbenchService
let projectId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-delivery-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  service.setPaths({ root })
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P' })
  projectId = project.id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('交付配置解析', () => {
  it('合法配置收敛为项目类型 + 目标 + 构建', () => {
    const { config, errors } = parseProjectDelivery({
      projectType: 'app',
      targets: [
        {
          id: 'staging',
          kind: 'web',
          label: '预上线',
          url: 'https://staging.example.com',
          healthPath: '/api/health',
          versionPath: '/api/version',
          authSecret: 'STAGING_SSH_KEY',
        },
        {
          id: 'real',
          kind: 'android',
          label: '真机',
          deviceSerial: '127.0.0.1:16384',
          packageName: 'com.example.app',
          versionCommand: 'adb shell dumpsys package com.example.app',
        },
      ],
      build: { command: './gradlew assembleDebug', artifact: 'app-debug.apk', manifestPath: 'build/manifest.json', env: { API_BASE: 'https://api.example.test' } },
    })
    expect(errors).toEqual([])
    expect(config?.projectType).toBe('app')
    expect(config?.targets).toHaveLength(2)
    expect(config?.targets[0]?.authSecret).toBe('STAGING_SSH_KEY')
    expect(config?.targets[1]?.packageName).toBe('com.example.app')
    expect(config?.build?.artifact).toBe('app-debug.apk')
    expect(config?.build?.env).toEqual({ API_BASE: 'https://api.example.test' })
  })

  it('有 targets 时交付物从目标自动推导，projectType 由交付物推导', () => {
    const { config, errors } = parseProjectDelivery({
      targets: [
        { id: 'web', kind: 'web' },
        { id: 'android', kind: 'android' },
      ],
    })
    expect(errors).toEqual([])
    expect(config?.deliverables).toEqual(['web', 'android'])
    expect(config?.projectType).toBe('app')
  })

  it('兼容旧配置的 deliverables；没有 targets 时仍按多选收敛', () => {
    const { config, errors } = parseProjectDelivery({
      deliverables: ['web', 'android', 'backend'],
      targets: [],
    })
    expect(errors).toEqual([])
    expect(config?.deliverables).toEqual(['web', 'android', 'backend'])
    expect(config?.projectType).toBe('app')
  })

  it('旧配置只有 projectType 时按单值兼容', () => {
    const { config, errors } = parseProjectDelivery({ projectType: 'app', targets: [] })
    expect(errors).toEqual([])
    expect(config?.deliverables).toEqual(['android'])
    expect(config?.projectType).toBe('app')
  })

  it('拒绝非法交付物', () => {
    const { config, errors } = parseProjectDelivery({ deliverables: ['web', 'game'], targets: [] })
    expect(config).toBeUndefined()
    expect(errors.join('\n')).toContain('deliverables')
  })

  it('拒绝非法项目类型、重复 id 和非 http 地址', () => {
    const { config, errors } = parseProjectDelivery({
      projectType: 'game',
      targets: [
        { id: 'a', kind: 'web', url: 'ftp://example.com' },
        { id: 'a', kind: 'web', url: 'https://example.com' },
      ],
    })
    expect(config).toBeUndefined()
    expect(errors.join('\n')).toContain('projectType')
    expect(errors.join('\n')).toContain('重复')
    expect(errors.join('\n')).toContain('http(s)')
  })

  it('#158 B1：releaseCheck 解析后进入返回的 config（缺失 / 非法 / 未知键都报错）', () => {
    const base = { targets: [{ id: 'web', kind: 'web' }] }
    const ok = parseProjectDelivery({
      ...base,
      releaseCheck: {
        repositoryId: 'release-repo',
        versionPath: 'workbench/package.json',
        updateFeedUrl: 'https://alflow.cn/sync/workbench/update.json',
      },
    })
    expect(ok.errors).toEqual([])
    expect(ok.config?.releaseCheck).toEqual({
      repositoryId: 'release-repo',
      versionPath: 'workbench/package.json',
      updateFeedUrl: 'https://alflow.cn/sync/workbench/update.json',
    })
    // 测试 / 离线用的 data:application/json 允许；空对象 / null 表示未配置（清除）。
    const offline = parseProjectDelivery({ ...base, releaseCheck: { updateFeedUrl: 'data:application/json,%7B%7D' } })
    expect(offline.errors).toEqual([])
    expect(offline.config?.releaseCheck).toEqual({ updateFeedUrl: 'data:application/json,%7B%7D' })
    expect(parseProjectDelivery({ ...base, releaseCheck: {} }).config?.releaseCheck).toBeUndefined()
    expect(parseProjectDelivery({ ...base, releaseCheck: null }).config?.releaseCheck).toBeUndefined()

    const notObject = parseProjectDelivery({ ...base, releaseCheck: 'x' })
    expect(notObject.config).toBeUndefined()
    expect(notObject.errors.join('\n')).toContain('releaseCheck 必须是一个对象')
    for (const field of ['repositoryId', 'versionPath', 'updateFeedUrl'] as const) {
      const empty = parseProjectDelivery({ ...base, releaseCheck: { [field]: '' } })
      expect(empty.config).toBeUndefined()
      expect(empty.errors.join('\n')).toContain(`releaseCheck.${field} 必须是非空字符串`)
    }
    const badUrl = parseProjectDelivery({ ...base, releaseCheck: { updateFeedUrl: 'http://example.com/update.json' } })
    expect(badUrl.config).toBeUndefined()
    expect(badUrl.errors.join('\n')).toContain('https://')
    const badPath = parseProjectDelivery({ ...base, releaseCheck: { versionPath: '../package.json' } })
    expect(badPath.config).toBeUndefined()
    expect(badPath.errors.join('\n')).toContain('相对路径')
    const absPath = parseProjectDelivery({ ...base, releaseCheck: { versionPath: '/package.json' } })
    expect(absPath.config).toBeUndefined()
    const unknown = parseProjectDelivery({ ...base, releaseCheck: { repositoryID: 'x' } })
    expect(unknown.config).toBeUndefined()
    expect(unknown.errors.join('\n')).toContain('未知字段')
  })
})

describe('交付配置与验证', () => {
  it('setProjectDelivery 持久化并记录项目活动', async () => {
    const project = await service.setProjectDelivery(projectId, {
      projectType: 'web',
      targets: [{ id: 'production', kind: 'web', url: 'https://example.com', healthPath: '/api/health' }],
    })
    expect(project.delivery?.projectType).toBe('web')
    const { state } = await service.read()
    expect(state.activities.some((a) => a.projectId === projectId && a.type === 'delivery' && a.text.includes('更新交付配置'))).toBe(true)
  })

  it('setProjectDelivery 非法配置返回 422', async () => {
    await expect(service.setProjectDelivery(projectId, { projectType: 'nope', targets: [] })).rejects.toMatchObject({ status: 422, code: 'invalid_delivery_config' })
  })

  it('verifyTicketDelivery 验证 web 目标的健康与版本', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{}')
      } else if (req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ version: '1.24.0', commit: '0123456789abcdef' }))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    try {
      await service.setProjectDelivery(projectId, {
        projectType: 'web',
        targets: [{ id: 'staging', kind: 'web', label: '预上线', url: `http://127.0.0.1:${port}`, healthPath: '/api/health', versionPath: '/api/version' }],
      })
      const ticket = await service.createTicket({ projectId, title: 'T' })
      const verified = await service.verifyTicketDelivery(ticket.id)
      const state = verified.delivery?.targets?.staging
      expect(state?.status).toBe('verified')
      expect(state?.health).toBe('ok')
      expect(state?.version).toBe('1.24.0')
      expect(state?.commit).toBe('0123456789abcdef')
      expect(state?.includesTask).toBeUndefined()
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    }
  })

  it('verifyTicketDelivery 对 app 目标执行版本命令', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'real', kind: 'android', label: '真机', deviceSerial: '127.0.0.1:16384', versionCommand: 'echo 1.24.0 0123456789abcdef' }],
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    const verified = await service.verifyTicketDelivery(ticket.id)
    const state = verified.delivery?.targets?.real
    expect(state?.status).toBe('verified')
    expect(state?.version).toContain('1.24.0')
    expect(state?.commit).toBe('0123456789abcdef')
  })

  it('需求评审阶段没有任务提交时，不把项目 HEAD 当成「已合入主干」', async () => {
    const repo = join(root, 'repo-no-task')
    await initGitRepo(repo)
    const project = await service.createProject({ name: 'P2', repoPath: repo, baseBranch: 'main' })
    await service.setProjectDelivery(project.id, {
      projectType: 'web',
      targets: [{ id: 'web', kind: 'web', label: 'Web', url: 'http://127.0.0.1:1', healthPath: '/' }],
    })
    const ticket = await service.createTicket({ projectId: project.id, title: 'T' })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.code?.mergedMain).toBeUndefined()
    expect(verified.delivery?.code?.commit).toBeUndefined()
    expect(verified.delivery?.code?.evidence).toContain('还没有可验证的提交')
    expect(verified.delivery?.targets?.web?.includesTask).toBeUndefined()
  })

  it('worktree 刚从 main 检出、没有任务提交时，不显示「已合入主干」', async () => {
    const repo = join(root, 'repo-empty-worktree')
    await initGitRepo(repo)
    const project = await service.createProject({ name: 'P2', repoPath: repo, baseBranch: 'main' })
    await service.setProjectDelivery(project.id, {
      projectType: 'web',
      targets: [{ id: 'web', kind: 'web', label: 'Web', url: 'http://127.0.0.1:1', healthPath: '/' }],
    })
    const ticket = await service.createTicket({ projectId: project.id, title: 'T' })
    const worktree = join(root, 'wt-empty')
    await run('git', ['worktree', 'add', '-b', 'alflow/t-1', worktree], { cwd: repo })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.worktree = { path: worktree, branch: 'alflow/t-1', base: 'main' }
    })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.code?.mergedMain).toBeUndefined()
    expect(verified.delivery?.code?.commit).toBeUndefined()
    expect(verified.delivery?.code?.evidence).toContain('任务分支还没有提交')
    expect(verified.delivery?.targets?.web?.includesTask).toBeUndefined()
  })

  it('worktree 有未合并提交时显示「未合入主干」', async () => {
    const repo = join(root, 'repo-unmerged')
    await initGitRepo(repo)
    const project = await service.createProject({ name: 'P2', repoPath: repo, baseBranch: 'main' })
    await service.setProjectDelivery(project.id, {
      projectType: 'web',
      targets: [{ id: 'web', kind: 'web', label: 'Web', url: 'http://127.0.0.1:1', healthPath: '/' }],
    })
    const ticket = await service.createTicket({ projectId: project.id, title: 'T' })
    const worktree = join(root, 'wt-unmerged')
    await run('git', ['worktree', 'add', '-b', 'alflow/t-2', worktree], { cwd: repo })
    await writeFile(join(worktree, 'b.txt'), 'b')
    await run('git', ['add', '.'], { cwd: worktree })
    await run('git', ['commit', '-qm', 'task'], { cwd: worktree })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.worktree = { path: worktree, branch: 'alflow/t-2', base: 'main' }
    })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.code?.mergedMain).toBe(false)
    expect(verified.delivery?.code?.evidence).toContain('未在 main 祖先链')
  })

  it('任务已标记合并时显示「已合入主干」', async () => {
    const repo = join(root, 'repo-merged')
    const mainCommit = await initGitRepo(repo)
    const project = await service.createProject({ name: 'P2', repoPath: repo, baseBranch: 'main' })
    await service.setProjectDelivery(project.id, {
      projectType: 'web',
      targets: [{ id: 'web', kind: 'web', label: 'Web', url: 'http://127.0.0.1:1', healthPath: '/' }],
    })
    const ticket = await service.createTicket({ projectId: project.id, title: 'T' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.mergedAt = Date.now()
      current.mergedRev = mainCommit
    })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.code?.mergedMain).toBe(true)
    expect(verified.delivery?.code?.evidence).toContain('任务已标记合并')
  })

  it('worktree 已回到 main、但 deployedRev 仍在时，不丢任务 commit，app 目标能判定包含关系', async () => {
    const repo = join(root, 'repo-deployed-at-main')
    await initGitRepo(repo)
    const project = await service.createProject({ name: 'P2', repoPath: repo, baseBranch: 'main' })
    const taskWt = join(root, 'wt-task')
    await run('git', ['worktree', 'add', '-b', 'alflow/t-9', taskWt], { cwd: repo })
    await writeFile(join(taskWt, 'b.txt'), 'b')
    await run('git', ['add', '.'], { cwd: taskWt })
    await run('git', ['commit', '-qm', 'task'], { cwd: taskWt })
    const taskCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: taskWt })).stdout.trim()
    await run('git', ['merge', '--no-ff', '-qm', 'merge task', 'alflow/t-9'], { cwd: repo })
    const mergeCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()

    // 任务已合并，worktree 回到 main（HEAD === main）。这种情况下 deployedRev 仍然是任务 commit。
    const worktree = join(root, 'wt-main')
    await run('git', ['worktree', 'add', '--detach', worktree], { cwd: repo })
    await mkdir(join(worktree, 'output'), { recursive: true })
    await writeFile(
      join(worktree, 'output/alflow-build-manifest.json'),
      JSON.stringify([{ commit: mergeCommit, versionName: '1.0.1', apkSha256: 'abc' }]),
    )
    const ticket = await service.createTicket({ projectId: project.id, title: 'T' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.worktree = { path: worktree, branch: 'alflow/t-9', base: 'main' }
      current.deployedAt = Date.now()
      current.deployedRev = taskCommit
    })
    await service.setProjectDelivery(project.id, {
      projectType: 'app',
      targets: [{ id: 'android', kind: 'android', label: 'Android', packageName: 'com.example.app', versionCommand: 'echo versionName=1.0.1' }],
      build: { artifact: 'app.apk', manifestPath: 'output/alflow-build-manifest.json' },
    })

    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.code?.mergedMain).toBe(true)
    expect(verified.delivery?.code?.commit).toBe(taskCommit)
    expect(verified.delivery?.targets?.android?.commit).toBe(mergeCommit)
    expect(verified.delivery?.targets?.android?.includesTask).toBe(true)
  })

  it('quiet 自动验证不写活动、不改 updatedAt', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'real', kind: 'android', label: '真机', versionCommand: 'echo 1.24.0 0123456789abcdef' }],
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    const before = ticket.updatedAt
    const verified = await service.verifyTicketDelivery(ticket.id, { quiet: true })
    expect(verified.delivery?.targets?.real?.status).toBe('verified')
    expect(verified.updatedAt).toBe(before)
    const { state } = await service.read()
    expect(state.activities.filter((a) => a.ticketId === ticket.id && a.type === 'delivery')).toHaveLength(0)
  })

  it('requestDeploy 校验目标并记录 deploy 活动（没有 worktree 也允许，交给 agent 准备）', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'mumu', kind: 'android', label: 'MuMu', deviceSerial: '127.0.0.1:16384', installCommand: 'adb install -r app.apk' }],
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    const r = await service.requestDeploy(ticket.id, 'mumu')
    expect(r.target.id).toBe('mumu')
    const { state } = await service.read()
    expect(state.activities.some((a) => a.ticketId === ticket.id && a.type === 'deploy' && a.text.includes('打包部署'))).toBe(true)
  })

  it('recordBuild 记录 commit / 版本 / APK hash 到构建清单', async () => {
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    await run('git', ['init'], { cwd: repo })
    await run('git', ['config', 'user.email', 'a@b.c'], { cwd: repo })
    await run('git', ['config', 'user.name', 'T'], { cwd: repo })
    await writeFile(join(repo, 'app.apk'), 'apk-bytes')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-m', 'init'], { cwd: repo })
    const commit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()
    const ticket = await service.createTicket({ projectId, title: 'T' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.worktree = { path: repo, branch: 'alflow/t', base: 'main' }
    })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'mumu', kind: 'android', label: 'MuMu', deviceSerial: '127.0.0.1:16384', versionCommand: 'echo versionName=1.0.1' }],
      build: { artifact: 'app.apk' },
    })
    const r = await service.recordBuild(ticket.id, { versionName: '1.0.1', versionCode: '1' })
    expect(r.manifest.commit).toBe(commit)
    expect(r.manifest.apkSha256).toMatch(/^[0-9a-f]{64}$/)
    const manifest = JSON.parse(await readFile(join(repo, 'build/alflow-build-manifest.json'), 'utf8'))
    expect(manifest[0]).toMatchObject({ commit, versionName: '1.0.1', apkSha256: r.manifest.apkSha256 })
  })

  it('requestDeploy 设备被别的任务占用时拒绝', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'mumu', kind: 'android', label: 'MuMu', deviceSerial: '127.0.0.1:16384', installCommand: 'adb install -r app.apk' }],
    })
    const a = await service.createTicket({ projectId, title: 'A' })
    const b = await service.createTicket({ projectId, title: 'B' })
    await store.update((state) => {
      for (const id of [a.id, b.id]) {
        const current = state.tickets.find((t) => t.id === id)!
        current.worktree = { path: join(root, `wt-${id}`), branch: 'alflow/t', base: 'main' }
      }
      const holder = state.tickets.find((t) => t.id === b.id)!
      holder.env = {
        status: 'active',
        requestedAt: 1,
        request: { device: 'mumu', online: false },
        lastActiveAt: 1,
        device: { kind: 'mumu', serial: '127.0.0.1:16384' },
      }
    })
    await expect(service.requestDeploy(a.id, 'mumu')).rejects.toMatchObject({ code: 'device_busy' })
  })

  it('设备表里的 MuMu / AVD 自动生成交付目标，不同 serial 的手配 Android 目标仍保留', async () => {
    const mumu = await service.registerDevice({ kind: 'mumu', instanceIndex: 0, label: 'MuMu 主实例', packageName: 'com.example.app' })
    const avd = await service.registerDevice({ kind: 'avd', avdName: 'alflow-avd', label: 'AVD', packageName: 'com.example.app' })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'android-mumu', kind: 'android', label: '手配 MuMu', deviceSerial: '127.0.0.1:16385', versionCommand: 'echo versionName=1.0.1' }],
      build: { artifact: 'app.apk' },
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.targets?.[`device:${mumu.id}`]).toBeDefined()
    expect(verified.delivery?.targets?.[`device:${avd.id}`]).toBeDefined()
    expect(verified.delivery?.targets?.['android-mumu']).toBeDefined()
  })

  it('真机没有包名时，用项目 Android 目标的包名生成交付行', async () => {
    const real = await service.registerDevice({ kind: 'real', serial: 'FEC0219A18013970' })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'android', kind: 'android', label: 'Android', packageName: 'com.example.app', versionCommand: 'echo versionName=1.0.1' }],
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.targets?.[`device:${real.id}`]).toBeDefined()
  })

  it('按 hash 扫所有 worktree 的构建清单：别的 worktree 构建并安装的包也能反查', async () => {
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    await run('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    await run('git', ['config', 'user.email', 'a@b.c'], { cwd: repo })
    await run('git', ['config', 'user.name', 'T'], { cwd: repo })
    await writeFile(join(repo, 'app.apk'), 'apk-bytes')
    await run('git', ['add', '.'], { cwd: repo })
    await run('git', ['commit', '-q', '-m', 'init'], { cwd: repo })
    const commit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim()
    const other = join(root, 'other')
    await run('git', ['worktree', 'add', '-b', 'alflow/t-69', other], { cwd: repo })
    await mkdir(join(other, 'output'), { recursive: true })
    await writeFile(
      join(other, 'output/alflow-build-manifest.json'),
      JSON.stringify([{ commit, versionName: '1.0.1', apkSha256: 'abc' }]),
    )
    const ticket = await service.createTicket({ projectId, title: 'T' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.worktree = { path: repo, branch: 'alflow/t-95', base: 'main' }
    })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [{ id: 'android', kind: 'android', label: 'Android', packageName: 'com.example.app', versionCommand: 'echo versionName=1.0.1' }],
      build: { artifact: 'app.apk', manifestPath: 'output/alflow-build-manifest.json' },
    })
    const verified = await service.verifyTicketDelivery(ticket.id)
    expect(verified.delivery?.targets?.android?.includesTask).toBe(true)
    expect(verified.delivery?.targets?.android?.commit).toBe(commit)
  })

  it('设备只报 versionName 时，用构建清单反查 commit 并判断是否包含本任务', async () => {
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    const git = async (args: string[]) => (await run('git', args, { cwd: repo })).stdout.trim()
    await git(['init'])
    await git(['config', 'user.email', 'test@example.com'])
    await git(['config', 'user.name', 'Test'])
    await writeFile(join(repo, 'a.txt'), 'a')
    await git(['add', '.'])
    await git(['commit', '-m', 'task'])
    const taskCommit = await git(['rev-parse', 'HEAD'])
    await writeFile(join(repo, 'b.txt'), 'b')
    await git(['add', '.'])
    await git(['commit', '-m', 'build'])
    const buildCommit = await git(['rev-parse', 'HEAD'])
    await mkdir(join(repo, 'build'), { recursive: true })
    await writeFile(join(repo, 'build', 'manifest.json'), JSON.stringify({ versionName: '1.24.0', commit: buildCommit }))

    await service.updateProject({ id: projectId, repoPath: repo })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      build: { manifestPath: 'build/manifest.json' },
      targets: [{ id: 'real', kind: 'android', label: '真机', versionCommand: 'echo 1.24.0' }],
    })
    const ticket = await service.createTicket({ projectId, title: 'T' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)
      if (current) current.mergedRev = taskCommit
    })

    const verified = await service.verifyTicketDelivery(ticket.id)
    const state = verified.delivery?.targets?.real
    expect(state?.version).toBe('1.24.0')
    expect(state?.commit).toBe(buildCommit)
    expect(state?.includesTask).toBe(true)
    expect(state?.evidence).toContain('构建清单')
  })

  it('verifyTicketDelivery 没配交付目标时返回 422', async () => {
    const ticket = await service.createTicket({ projectId, title: 'T' })
    await expect(service.verifyTicketDelivery(ticket.id)).rejects.toMatchObject({ status: 422, code: 'delivery_not_configured' })
  })
})
