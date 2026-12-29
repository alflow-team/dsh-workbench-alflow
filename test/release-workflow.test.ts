import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let repo: string
let origin: string
let service: WorkbenchService
let store: ReturnType<typeof createStore>
let server: Server
let baseUrl: string
let commit: string
let projectId: string
let ticketId: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-release-'))
  repo = join(tmp, 'repo')
  origin = join(tmp, 'origin.git')
  await mkdir(origin, { recursive: true })
  await git(origin, ['init', '--bare', '-q', '-b', 'main'])
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 'dev@test.local'])
  await git(repo, ['config', 'user.name', 'Dev'])
  await writeFile(join(repo, 'README.md'), 'init\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  await git(repo, ['remote', 'add', 'origin', origin])
  await git(repo, ['push', '-q', '-u', 'origin', 'main'])
  commit = await git(repo, ['rev-parse', 'HEAD'])

  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/version') res.end(JSON.stringify({ commit, version: commit.slice(0, 8), environment: 'staging' }))
    else res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('server address unavailable')
  baseUrl = `http://127.0.0.1:${address.port}`

  store = createStore(join(tmp, 'data'))
  service = new WorkbenchService(store)
  const workflow = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
  await service.seedBuiltinTemplates([workflow])
  const project = await service.createProject({
    name: '发布项目',
    repoPath: repo,
    baseBranch: 'main',
    defaultWorkflowId: 'software-dev-standard',
  })
  projectId = project.id
  await service.setProjectDelivery(projectId, {
    projectType: 'web',
    targets: [
      { id: 'staging-web', kind: 'web', environment: 'staging', url: baseUrl, healthPath: '/health', versionPath: '/version' },
      {
        id: 'prod-web',
        kind: 'web',
        environment: 'production',
        url: baseUrl,
        healthPath: '/health',
        versionPath: '/version',
        deployCommand: 'true',
        rollbackCommand: 'true',
      },
    ],
  })
  const ticket = await service.createTicket({ projectId, title: '正式发布流程' })
  ticketId = ticket.id
  const prep = await service.prepareWorktree(ticketId, join(tmp, 'worktrees'))
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticketId)!
    current.status = 'release-plan'
    current.mergedAt = 900
    current.mergedRev = commit
    current.worktree = prep.ticket.worktree
    current.stagingRegression = {
      id: 'reg-1',
      commit,
      targetIds: ['staging-web'],
      verdict: 'pass',
      summary: '测试服务器回归通过',
      actor: 'tester',
      testedAt: 901,
    }
  })
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await rm(tmp, { recursive: true, force: true })
})

describe('测试服务器回归后的正式发布', () => {
  it('测试服务器回归绑定 main commit 和 staging targets，通过后才进入发布准备', async () => {
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.status = 'staging-regression'
      delete current.stagingRegression
    })
    await service.dispatch({ ticketId, nodeId: 'staging-regression', orchestratorSessionId: 'main' })
    const recorded = await service.recordResult(
      {
        ticketId,
        nodeId: 'staging-regression',
        status: 'completed',
        verdict: 'pass',
        summary: '测试服务器 Web/API 回归通过',
      },
      { source: 'node' },
    )
    expect(recorded.ticket.stagingRegression).toMatchObject({
      commit,
      targetIds: ['staging-web'],
      verdict: 'pass',
    })
    const moved = await service.moveTicket({ ticketId, to: 'release-plan', actor: 'main', verdict: 'pass' })
    expect(moved.ticket.status).toBe('release-plan')
  })

  it('发布计划 → 用户审批 → host 正式发布 → 正式环境验证完成', async () => {
    const prepared = await service.prepareReleasePlan(ticketId, 'main')
    expect(prepared.release?.plan?.targets.map((t) => t.targetId)).toEqual(['prod-web'])
    expect(prepared.release?.plan?.commit).toBe(commit)
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })

    await expect(
      service.moveTicket({ ticketId, to: 'production-deploy', actor: 'main', verdict: 'pass' }),
    ).rejects.toMatchObject({ code: 'release_approval_required' })

    const approved = await service.decideReleaseApproval(ticketId, 'pass', '允许正式发布', 'production-deploy')
    expect(approved.ticket.status).toBe('production-deploy')
    expect(approved.ticket.release?.approval).toMatchObject({ decision: 'approved', decidedBy: 'user' })

    const released = await service.executeProductionRelease(ticketId)
    expect(released.release?.execution?.status).toBe('live')
    expect(released.release?.execution?.targets[0]).toMatchObject({ targetId: 'prod-web', status: 'live' })

    await service.moveTicket({ ticketId, to: 'production-smoke', actor: 'main' })
    await service.dispatch({ ticketId, nodeId: 'production-smoke', orchestratorSessionId: 'main' })
    // #70 N1：production-smoke 通过必须带实际线上产物 SHA-256，且等于 deployedArtifactSha256。
    const artifactSha256 = 'f'.repeat(64)
    await store.update((state) => {
      state.tickets.find((t) => t.id === ticketId)!.deployedArtifactSha256 = artifactSha256
    })
    await service.recordResult(
      {
        ticketId,
        nodeId: 'production-smoke',
        status: 'completed',
        verdict: 'pass',
        summary: '正式服务器健康、版本和关键路径验证通过',
        artifactSha256,
      },
      { source: 'node' },
    )
    const done = await service.moveTicket({ ticketId, to: 'done', actor: 'main', verdict: 'pass' })
    expect(done.ticket.status).toBe('done')
  })

  it('正式发布失败后用 rollbackCommand 回滚服务器并复验', async () => {
    // 模拟正式发布了新的 release commit；目标服务器的 rollbackCommand 会恢复回原来的 commit。
    await writeFile(join(repo, 'release.txt'), 'release\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'feat: production release'])
    const releaseCommit = await git(repo, ['rev-parse', 'HEAD'])
    await git(repo, ['push', '-q', 'origin', 'main'])
    const current = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    await git(current.worktree!.path, ['reset', '--hard', releaseCommit])
    await store.update((state) => {
      const ticket = state.tickets.find((t) => t.id === ticketId)!
      ticket.mergedRev = releaseCommit
      ticket.stagingRegression = {
        ...ticket.stagingRegression!,
        commit: releaseCommit,
      }
    })
    await service.prepareReleasePlan(ticketId)
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })
    await service.decideReleaseApproval(ticketId, 'pass', '允许发布', 'production-deploy')
    await service.executeProductionRelease(ticketId)
    await service.moveTicket({ ticketId, to: 'release-rollback', actor: 'user', reason: '正式环境发现严重回归' })
    const rolled = await service.rollbackProductionRelease(ticketId, '正式环境发现严重回归')
    expect(rolled.release?.rollback?.status).toBe('rolled_back')
    expect(rolled.release?.rollback?.targets[0]).toMatchObject({ targetId: 'prod-web', status: 'rolled_back' })
  })

  it('回滚后仍报告失败版本时，不得把目标误标为 rolled_back', async () => {
    await service.prepareReleasePlan(ticketId)
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })
    await service.decideReleaseApproval(ticketId, 'pass', '允许发布', 'production-deploy')
    await service.executeProductionRelease(ticketId)
    await service.moveTicket({ ticketId, to: 'release-rollback', actor: 'user', reason: '验证回滚是否真实生效' })
    const rolled = await service.rollbackProductionRelease(ticketId, '验证回滚是否真实生效')
    expect(rolled.release?.rollback?.status).toBe('failed')
    expect(rolled.release?.rollback?.targets[0]).toMatchObject({ targetId: 'prod-web', status: 'failed' })
    expect(rolled.release?.rollback?.targets[0]?.error).toContain('仍报告失败版本')
  })

  it('已推送 main 的合并用 git revert 撤销并推送，不 reset 公共历史', async () => {
    await git(repo, ['checkout', '-q', '-b', 'feature/revert-test'])
    await writeFile(join(repo, 'feature.txt'), 'feature\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'feat: revert test'])
    await git(repo, ['checkout', '-q', 'main'])
    await writeFile(join(repo, 'main.txt'), 'main\n')
    await git(repo, ['add', '.'])
    await git(repo, ['commit', '-q', '-m', 'chore: main side'])
    await git(repo, ['merge', '--no-ff', '-q', 'feature/revert-test', '-m', 'merge feature'])
    const mergedRev = await git(repo, ['rev-parse', 'HEAD'])
    await git(repo, ['push', '-q', 'origin', 'main'])
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)!
      current.status = 'merge-revert'
      current.mergedRev = mergedRev
      current.mergedAt = 950
    })
    const result = await service.revertMergedCommit(ticketId, '测试服务器回归失败')
    expect(result.pushed).toBe(true)
    expect(result.ticket.revertRev).toBe(result.revertRev)
    expect(result.ticket.revertedMergeRev).toBe(mergedRev)
    expect(await git(origin, ['rev-parse', 'refs/heads/main'])).toBe(result.revertRev)
    expect(await git(repo, ['status', '--porcelain'])).toBe('')
  })

  it('没有正式目标时不能生成发布计划，避免把测试服务器误当生产', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'web',
      targets: [{ id: 'staging-only', kind: 'web', environment: 'staging', url: baseUrl, healthPath: '/health' }],
    })
    await expect(service.prepareReleasePlan(ticketId)).rejects.toMatchObject({ code: 'production_targets_missing' })
  })

  it('App 正式目标使用独立 release profile，商店提交后等待用户确认 live', async () => {
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [
        { id: 'staging-web', kind: 'web', environment: 'staging', url: baseUrl, healthPath: '/health', versionPath: '/version' },
        {
          id: 'android-release',
          kind: 'android',
          environment: 'production',
          releaseMode: 'store',
          buildProfile: 'android-release',
          channel: 'Google Play',
        },
      ],
      buildProfiles: {
        'android-release': {
          command: 'true',
          artifact: 'release.aab',
          manifestPath: 'release-manifest.json',
        },
      },
    })
    const current = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    await writeFile(join(current.worktree!.path, 'release.aab'), 'signed-release-aab')
    await writeFile(
      join(current.worktree!.path, 'release-manifest.json'),
      JSON.stringify({
        commit,
        versionName: '2.4.0',
        versionCode: 240,
        signingFingerprint: 'AA:BB:CC',
      }),
    )
    const prepared = await service.prepareReleasePlan(ticketId)
    expect(prepared.release?.plan?.targets[0]).toMatchObject({
      targetId: 'android-release',
      buildProfile: 'android-release',
      releaseMode: 'store',
      channel: 'Google Play',
      versionName: '2.4.0',
      versionCode: 240,
      signingFingerprint: 'AA:BB:CC',
    })
    expect(prepared.release?.plan?.targets[0]?.artifactHash).toMatch(/^[a-f0-9]{64}$/)
    await service.moveTicket({ ticketId, to: 'release-approval', actor: 'main' })
    await service.decideReleaseApproval(ticketId, 'pass', '允许提交商店', 'production-deploy')
    const executed = await service.executeProductionRelease(ticketId)
    expect(executed.release?.execution?.status).toBe('waiting_external')
    expect(executed.release?.execution?.targets[0]?.status).toBe('waiting_external')
    const live = await service.confirmReleaseTarget(ticketId, 'android-release', 'live', '商店已上架')
    expect(live.release?.execution?.status).toBe('live')
    await service.moveTicket({ ticketId, to: 'release-rollback', actor: 'user', reason: '新版本严重崩溃' })
    const rolled = await service.rollbackProductionRelease(ticketId, '新版本严重崩溃')
    expect(rolled.release?.rollback?.status).toBe('partial')
    expect(rolled.release?.rollback?.targets[0]).toMatchObject({ targetId: 'android-release', status: 'unsupported' })
  })

  it('旧交付目标缺 environment 时不按名称 / 备注 / 命令猜 staging，保持未分类等待 Agent 明确配置', async () => {
    await service.setProjectEnvTemplate(projectId, {
      online: { name: 'acme', baseUrl: 'https://acme.test', notes: '线上测试数据环境' },
      device: { kind: 'mumu' },
    })
    await service.setProjectDelivery(projectId, {
      projectType: 'app',
      targets: [
        { id: 'web-test', kind: 'web', label: '线上 Web', url: 'https://acme.test' },
        { id: 'android-test', kind: 'android', label: '安卓 online 包', installCommand: 'adb install app-debug.apk' },
      ],
      build: {
        command: "python3 -c \"d['env']='prod'\"",
        artifact: 'app-debug.apk',
        env: { API_BASE: 'https://acme.test' },
      },
    })
    const workflow = JSON.parse(await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8')) as WorkflowDef
    await service.seedBuiltinTemplates([workflow])
    const project = (await service.read()).state.projects.find((p) => p.id === projectId)!
    expect(project.envTemplate?.online?.name).toBe('acme')
    expect(project.delivery?.targets.map((t) => [t.id, t.environment, t.buildProfile])).toEqual([
      ['web-test', undefined, undefined],
      ['android-test', undefined, undefined],
    ])
    expect(project.delivery?.targets[0]?.label).toBe('线上 Web')
    expect(project.delivery?.targets[1]?.label).toBe('安卓 online 包')
    expect(project.delivery?.buildProfiles).toBeUndefined()
  })
})
