import { afterEach, describe, expect, it } from 'vitest'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { Project } from '../src/domain/types'
import { WorkbenchService } from '../src/domain/service'
import {
  classifyGitRemoteFailure,
  discoverProjectRepositories,
  prepareProjectRepositories,
} from '../src/git/project-repositories'
import {
  cloneRemote,
  detectProvider,
  portableRemoteUrl,
  remoteGitTransferTimeoutMs,
  sameGitRemote,
} from '../src/git/remote'
import { createStore } from '../src/store/json-store'
import { createBareRemote, git, initGitRepository } from './helpers/git-fixture'

const roots: string[] = []

/**
 * 被测 git 子进程会继承测试进程 cwd 的仓库 local 配置。本机仓库可能配了 http.proxy，
 * 导致 127.0.0.1 上的本地 401/403 夹具被代理成 unreachable。用 Git 的 GIT_CONFIG_COUNT
 * 临时追加 http.proxy= 覆盖，测试内隔离，不改任何全局/仓库 git 配置。
 */
async function withoutRepoGitProxy<T>(fn: () => Promise<T>): Promise<T> {
  const count = Number(process.env.GIT_CONFIG_COUNT ?? 0)
  const hadCount = process.env.GIT_CONFIG_COUNT !== undefined
  const key = `GIT_CONFIG_KEY_${count}`
  const value = `GIT_CONFIG_VALUE_${count}`
  const prevKey = process.env[key]
  const prevValue = process.env[value]
  process.env.GIT_CONFIG_COUNT = String(count + 1)
  process.env[key] = 'http.proxy'
  process.env[value] = ''
  try {
    return await fn()
  } finally {
    if (hadCount) process.env.GIT_CONFIG_COUNT = String(count)
    else delete process.env.GIT_CONFIG_COUNT
    if (prevKey === undefined) delete process.env[key]
    else process.env[key] = prevKey
    if (prevValue === undefined) delete process.env[value]
    else process.env[value] = prevValue
  }
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'alflow-project-repos-'))
  roots.push(root)
  return root
}

/**
 * 等待条件的默认上限：并发负载下 spawn / 进程退出检查会变慢，5s 硬编码是既有抖动点
 * （#9 第 10 项 / 审查 F3：放宽 vitest testTimeout 不对症，真正的 deadline 在这里）。
 * 可用 ALFLOW_TEST_WAIT_MS 覆盖；保持小于 GIT_SUBPROCESS_TEST_TIMEOUT_MS（30s），
 * 这样失败时仍能拿到「等待测试条件超时」而不是被 testTimeout 截断。
 */
const WAIT_FOR_TIMEOUT_MS = Number(process.env.ALFLOW_TEST_WAIT_MS ?? 20_000)

async function waitFor(check: () => Promise<boolean>, timeoutMs = WAIT_FOR_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('等待测试条件超时')
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('项目 Git 配置自动发现与用户触发拉取', () => {
  it('绑定本机 repoPath 时立即发现主仓和嵌套关联仓，并移除 remote 凭据', async () => {
    const root = await tempRoot()
    const primary = join(root, 'DEV', 'alflow', 'example-docs')
    const secondary = join(primary, 'example-workbench')
    const scratch = join(primary, 'scratch')
    await initGitRepository(primary)
    await initGitRepository(secondary)
    await initGitRepository(scratch)
    await git(primary, [
      'remote',
      'add',
      'origin',
      'https://x-access-token:repo-secret-token@example.test/team/example-docs.git?token=must-not-leak#fragment',
    ])
    await git(secondary, ['remote', 'add', 'origin', 'git@example.test:team/example-workbench.git'])

    const store = createStore(join(root, 'store'))
    const service = new WorkbenchService(store)
    const project = await service.createProject({
      name: 'alflow',
      workspaceId: 'ws-alflow',
      repoPath: primary,
    })

    expect(project.gitRemoteUrl).toBe('https://example.test/team/example-docs.git')
    expect(project.baseBranch).toBe('main')
    expect(project.repositories).toEqual([expect.objectContaining({
      id: 'example-workbench',
      name: 'example-workbench',
      relativePath: 'example-workbench',
      repoPath: await realpath(secondary),
      gitRemoteUrl: 'git@example.test:team/example-workbench.git',
      baseBranch: 'main',
    })])
    const serialized = JSON.stringify(project)
    expect(serialized).not.toContain('repo-secret-token')
    expect(serialized).not.toContain('must-not-leak')
  })

  it('#118 SR-1：自动发现避开保留 id（嵌套目录 primary / __proto__ 改名），并丢弃项目里占用保留键的坏绑定', async () => {
    const root = await tempRoot()
    const primary = join(root, 'example-docs')
    const reservedDir = join(primary, 'primary')
    const protoDir = join(primary, '__proto__')
    await initGitRepository(primary)
    await initGitRepository(reservedDir)
    await initGitRepository(protoDir)
    await git(reservedDir, ['remote', 'add', 'origin', 'git@example.test:team/secondary-repo.git'])
    await git(protoDir, ['remote', 'add', 'origin', 'git@example.test:team/proto-repo.git'])
    const project: Project = {
      id: 'p-reserved',
      name: 'reserved ids',
      repoPath: primary,
      repositories: [
        // 旧版本自动发现 / 同步带入的坏数据：关联仓占用了主仓键和原型保留键。
        { id: 'primary', name: '坏绑定 primary', relativePath: 'legacy-a', repoPath: reservedDir },
        { id: '__proto__', name: '坏绑定 proto', relativePath: 'legacy-b', repoPath: protoDir },
        { id: 'constructor', name: '坏绑定 constructor', relativePath: 'legacy-c', repoPath: reservedDir },
        { id: 'prototype', name: '坏绑定 prototype', relativePath: 'legacy-d', repoPath: reservedDir },
      ],
      createdAt: 1,
      archived: false,
    }

    const discovered = await discoverProjectRepositories(project)
    const repos = discovered.project.repositories ?? []
    // 坏绑定全部丢弃；自动发现给嵌套仓生成避开保留命名空间的 id（primary → primary-2，__proto__ → __proto__-2）。
    expect(repos.map((repo) => repo.id).sort()).toEqual(['__proto__-2', 'primary-2'])
    expect(repos.some((repo) => ['primary', '__proto__', 'constructor', 'prototype'].includes(repo.id))).toBe(false)
    expect(repos).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'primary-2', relativePath: 'primary', repoPath: await realpath(reservedDir) }),
      expect.objectContaining({ id: '__proto__-2', relativePath: '__proto__', repoPath: await realpath(protoDir) }),
    ]))
  })

  it('发现嵌套仓库时补全已有逻辑绑定，而不是生成重复仓库项', async () => {
    const root = await tempRoot()
    const primary = join(root, 'example-docs')
    const secondary = join(primary, 'example-workbench')
    await initGitRepository(primary)
    await initGitRepository(secondary)
    await git(secondary, ['remote', 'add', 'origin', 'git@example.test:team/example-workbench.git'])
    const project: Project = {
      id: 'p-declared',
      name: 'declared',
      repoPath: primary,
      repositories: [{
        id: 'workbench',
        name: '工作台',
        relativePath: 'example-workbench',
        gitRemoteUrl: 'https://old.example.test/team/example-workbench.git',
        baseBranch: 'main',
      }],
      createdAt: 1,
      archived: false,
    }

    const discovered = await discoverProjectRepositories(project)
    expect(discovered.project.repositories).toEqual([{
      id: 'workbench',
      name: '工作台',
      relativePath: 'example-workbench',
      repoPath: await realpath(secondary),
      gitRemoteUrl: 'git@example.test:team/example-workbench.git',
      baseBranch: 'main',
    }])
  })

  it('跨设备地址只接受网络协议；文件路径不会伪装成其他设备可访问的 remote', () => {
    expect(portableRemoteUrl('file:///tmp/example-docs.git')).toBeUndefined()
    expect(portableRemoteUrl('/tmp/example-docs.git')).toBeUndefined()
    expect(portableRemoteUrl('https://user:secret@example.test/team/alflow.git?token=x')).toBe(
      'https://example.test/team/alflow.git',
    )
    expect(portableRemoteUrl('ssh://git:secret@example.test/team/alflow.git')).toBe(
      'ssh://git@example.test/team/alflow.git',
    )
    expect(sameGitRemote('git@example.test:team/alflow.git', 'ssh://git@example.test/team/alflow')).toBe(true)
    expect(sameGitRemote('https://example.test/team/a.git', 'https://example.test/team/b.git')).toBe(false)
    expect(detectProvider('https://github.com/acme/repo.git')).toBe('github')
    expect(detectProvider('git@gitlab.com:acme/repo.git')).toBe('gitlab')
    expect(detectProvider('https://gitea.com/acme/repo.git')).toBe('gitea')
    expect(detectProvider('https://git.company.test/acme/repo.git')).toBe('other')
  })

  it('大仓库传输默认给足四小时，并允许用环境变量在安全范围内调整', () => {
    const previous = process.env.ALFLOW_GIT_TIMEOUT_MS
    try {
      delete process.env.ALFLOW_GIT_TIMEOUT_MS
      expect(remoteGitTransferTimeoutMs()).toBe(4 * 60 * 60 * 1000)
      process.env.ALFLOW_GIT_TIMEOUT_MS = '7200000'
      expect(remoteGitTransferTimeoutMs()).toBe(7_200_000)
      process.env.ALFLOW_GIT_TIMEOUT_MS = '1000'
      expect(remoteGitTransferTimeoutMs()).toBe(4 * 60 * 60 * 1000)
    } finally {
      if (previous === undefined) delete process.env.ALFLOW_GIT_TIMEOUT_MS
      else process.env.ALFLOW_GIT_TIMEOUT_MS = previous
    }
  })

  // #9 第 10 项：这 3 个用例要等真实 Git 子进程树退出（脚本里是 sleep 60 的孙进程），高负载下偶发超过默认 5s；
  // 放宽到 30s（与 `--testTimeout=30000` 全量复跑一致），不改变断言。
  const GIT_SUBPROCESS_TEST_TIMEOUT_MS = 30_000

  it.runIf(process.platform !== 'win32')('远程 Git 超时会终止整个子进程树，不留下后台传输进程', async () => {
    const root = await tempRoot()
    const bin = join(root, 'bin')
    const childFile = join(root, 'child.pid')
    await mkdir(bin, { recursive: true })
    const script = join(bin, 'git')
    await writeFile(
      script,
      `#!/bin/sh\nsleep 60 &\nCHILD=$!\nprintf '%s\\n' "$CHILD" > '${childFile}'\nwait "$CHILD"\n`,
      'utf8',
    )
    await chmod(script, 0o755)
    const previousPath = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${previousPath || ''}`
    try {
      const outcome = cloneRemote(
        'https://example.test/team/large.git',
        join(root, 'clone'),
        { timeoutMs: 1_500, recurseSubmodules: false },
      ).then(
        () => ({ ok: true as const }),
        (error: Error) => ({ ok: false as const, error }),
      )
      await waitFor(async () => {
        const raw = await readFile(childFile, 'utf8').catch(() => '')
        return Number(raw.trim()) > 0
      })
      const childPid = Number((await readFile(childFile, 'utf8')).trim())
      const result = await outcome
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.error.message).toMatch(/Git 远程操作超过/)
      await waitFor(async () => !processAlive(childPid))
      expect(processAlive(childPid)).toBe(false)
    } finally {
      process.env.PATH = previousPath
    }
  }, GIT_SUBPROCESS_TEST_TIMEOUT_MS)

  it.runIf(process.platform !== 'win32')('根目录拉取取消时工作区保持为空，同级 staging 与 Git 子进程都会被清理', async () => {
    const root = await tempRoot()
    const workspace = join(root, 'DEV', 'acme')
    const bin = join(root, 'bin')
    const childFile = join(root, 'child.pid')
    await mkdir(workspace, { recursive: true })
    await mkdir(bin, { recursive: true })
    const script = join(bin, 'git')
    await writeFile(
      script,
      `#!/bin/sh
case "$1" in
  ls-remote) exit 0 ;;
  clone)
    for last in "$@"; do :; done
    mkdir -p "$last/.git"
    sleep 60 &
    CHILD=$!
    printf '%s\\n' "$CHILD" > '${childFile}'
    wait "$CHILD"
    exit 0
    ;;
  *) exit 1 ;;
esac
`,
      'utf8',
    )
    await chmod(script, 0o755)
    const previousPath = process.env.PATH
    process.env.PATH = `${bin}${delimiter}${previousPath || ''}`
    const abort = new AbortController()
    try {
      const pulling = prepareProjectRepositories({
        project: {
          id: 'p-large-root',
          name: '英语启蒙助手',
          gitRemoteUrl: 'https://example.test/team/acme.git',
          baseBranch: 'main',
          createdAt: 1,
          archived: false,
        },
        workspacePath: workspace,
        signal: abort.signal,
      })
      await waitFor(async () => {
        const raw = await readFile(childFile, 'utf8').catch(() => '')
        return Number(raw.trim()) > 0
      })
      expect(await readdir(workspace)).toEqual([])
      expect((await readdir(join(root, 'DEV'))).some((name) => name.startsWith('.alflow-root-staging-'))).toBe(true)
      abort.abort()
      await expect(pulling).rejects.toMatchObject({
        code: 'repository_clone_cancelled',
        status: 409,
      })
      const childPid = Number((await readFile(childFile, 'utf8')).trim())
      await waitFor(async () => !processAlive(childPid))
      expect(await readdir(workspace)).toEqual([])
      expect((await readdir(join(root, 'DEV'))).filter((name) => name.startsWith('.alflow-root-staging-'))).toEqual([])
    } finally {
      process.env.PATH = previousPath
    }
  }, GIT_SUBPROCESS_TEST_TIMEOUT_MS)


  it('认证、网络和仓库权限错误会分类成可操作的提示', () => {
    expect(classifyGitRemoteFailure(
      'https://github.com/acme/repo.git',
      'frontend',
      'fatal: Authentication failed for https://github.com/acme/repo.git',
    )).toMatchObject({ code: 'git_auth_required' })
    expect(classifyGitRemoteFailure(
      'https://git.company.test/acme/repo.git',
      'frontend',
      'fatal: unable to access: The requested URL returned error: 401',
    )).toMatchObject({ code: 'git_auth_required' })
    expect(classifyGitRemoteFailure(
      'https://git.company.test/acme/repo.git',
      'backend',
      'fatal: unable to access: Could not resolve host: git.company.test',
    )).toMatchObject({ code: 'git_remote_unreachable' })
    expect(classifyGitRemoteFailure(
      'https://gitlab.com/acme/repo.git',
      'mobile',
      'remote: Repository not found.',
    )).toMatchObject({ code: 'git_repository_access_denied' })
    expect(classifyGitRemoteFailure(
      'https://git.company.test/acme/repo.git',
      'backend',
      'fatal: unable to access: The requested URL returned error: 403',
    )).toMatchObject({ code: 'git_repository_access_denied' })
    expect(classifyGitRemoteFailure(
      'https://git.company.test/acme/repo.git',
      'backend',
      'fatal: unable to access: The requested URL returned error: 404',
    )).toMatchObject({ code: 'git_repository_access_denied' })
  })

  it('拉取前用真实 401 响应识别本机缺少 Git 认证，不进入 clone', async () => {
    const root = await tempRoot()
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const server = createServer((_request, response) => {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' })
      response.end('authentication required')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const project: Project = {
        id: 'p-auth',
        name: 'private-repo',
        gitRemoteUrl: `http://127.0.0.1:${port}/acme/private.git`,
        createdAt: 1,
        archived: false,
      }
      await withoutRepoGitProxy(() => expect(prepareProjectRepositories({ project, workspacePath: workspace }))
        .rejects.toMatchObject({ code: 'git_auth_required' }))
      expect(await readdir(workspace)).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('拉取前用真实 403/404 响应区分仓库不存在或没有权限，不进入 clone', async () => {
    const root = await tempRoot()
    const server = createServer((request, response) => {
      response.writeHead(request.url?.includes('/forbidden.git') ? 403 : 404)
      response.end('repository access denied')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      for (const name of ['forbidden', 'missing']) {
        const workspace = join(root, name)
        await mkdir(workspace, { recursive: true })
        const project: Project = {
          id: `p-${name}`,
          name,
          gitRemoteUrl: `http://127.0.0.1:${port}/acme/${name}.git`,
          createdAt: 1,
          archived: false,
        }
        await withoutRepoGitProxy(() => expect(prepareProjectRepositories({ project, workspacePath: workspace }))
          .rejects.toMatchObject({ code: 'git_repository_access_denied', status: 422 }))
        expect(await readdir(workspace)).toEqual([])
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('已有工作区仓库在远端认证失败时也会拒绝复用，不跳过拉取预检', async () => {
    const root = await tempRoot()
    const workspace = join(root, 'DEV', 'private-repo')
    await initGitRepository(workspace)
    const server = createServer((_request, response) => {
      response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' })
      response.end('authentication required')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    try {
      const remoteUrl = `http://127.0.0.1:${port}/acme/private-repo.git`
      await git(workspace, ['remote', 'add', 'origin', remoteUrl])
      const project: Project = {
        id: 'p-existing-private',
        name: 'private-repo',
        gitRemoteUrl: remoteUrl,
        baseBranch: 'main',
        createdAt: 1,
        archived: false,
      }
      await withoutRepoGitProxy(() => expect(prepareProjectRepositories({ project, workspacePath: workspace }))
        .rejects.toMatchObject({ code: 'git_auth_required' }))
      expect(await git(workspace, ['branch', '--show-current'])).toBe('main')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('工作区本身就是空仓库目录时直接 clone 到根目录，不生成重复层级', async () => {
    const root = await tempRoot()
    const remote = await createBareRemote(join(root, 'remotes-fixture'), 'acme')
    const workspace = join(root, 'DEV', 'acme')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-acme',
      name: '英语启蒙助手',
      gitRemoteUrl: remote.bare,
      baseBranch: 'main',
      createdAt: 1,
      archived: false,
    }

    const prepared = await prepareProjectRepositories({ project, workspacePath: workspace })
    expect(prepared.project.repoPath).toBe(workspace)
    expect(prepared.project.worktreesRoot).toBe(join(workspace, '.dsh-worktrees', 'alflow-workbench'))
    expect(prepared.createdRepoPaths).toEqual([workspace])
    expect(prepared.emptyDirsToRestore).toEqual([workspace])
    expect(await git(workspace, ['branch', '--show-current'])).toBe('main')
    await expect(readdir(join(workspace, 'acme'))).rejects.toThrow()
  })

  it('工作区本身已是同 remote 的 Git 仓库时直接作为根目录复用', async () => {
    const root = await tempRoot()
    const remote = await createBareRemote(join(root, 'remotes-fixture'), 'acme')
    const workspace = join(root, 'DEV', 'acme')
    await git(root, ['clone', remote.bare, workspace])
    const project: Project = {
      id: 'p-acme-reuse',
      name: '英语启蒙助手',
      gitRemoteUrl: remote.bare,
      baseBranch: 'main',
      createdAt: 1,
      archived: false,
    }

    const prepared = await prepareProjectRepositories({ project, workspacePath: workspace })
    expect(prepared.project.repoPath).toBe(workspace)
    expect(prepared.project.worktreesRoot).toBe(join(workspace, '.dsh-worktrees', 'alflow-workbench'))
    expect(prepared.createdRepoPaths).toEqual([])
    expect(prepared.reusedRepoPaths).toEqual([workspace])
  })

  it('根目录 clone 失败时恢复原本的空工作区目录', async () => {
    const root = await tempRoot()
    const workspace = join(root, 'DEV', 'acme')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-acme-fail',
      name: '英语启蒙助手',
      gitRemoteUrl: join(root, 'missing', 'acme.git'),
      createdAt: 1,
      archived: false,
    }

    await expect(prepareProjectRepositories({ project, workspacePath: workspace }))
      .rejects.toMatchObject({ code: 'git_clone_failed' })
    expect(await readdir(workspace)).toEqual([])
  })

  it('用户触发拉取时一次 clone 主仓和关联仓，并检出项目指定基线分支', async () => {
    const root = await tempRoot()
    const remotes = join(root, 'remotes-fixture')
    const primary = await createBareRemote(remotes, 'example-docs', { extraBranches: ['develop'] })
    const secondary = await createBareRemote(remotes, 'example-workbench')
    const workspace = join(root, 'DEV', 'alflow')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-bind',
      name: 'AlFlow 项目',
      gitRemoteUrl: primary.bare,
      baseBranch: 'main',
      releaseBranch: 'main',
      repositories: [{
        id: 'example-workbench',
        name: 'example-workbench',
        relativePath: 'example-workbench',
        gitRemoteUrl: secondary.bare,
        baseBranch: 'main',
      }],
      createdAt: 1,
      archived: false,
    }

    const prepared = await prepareProjectRepositories({ project, workspacePath: workspace })
    const primaryPath = join(workspace, 'example-docs')
    const secondaryPath = join(workspace, 'example-workbench')
    expect(prepared.project.repoPath).toBe(primaryPath)
    expect(prepared.project.worktreesRoot).toBe(join(workspace, '.alflow-worktrees', 'p-bind'))
    expect(prepared.project.repositories?.[0]).toMatchObject({
      repoPath: secondaryPath,
      worktreesRoot: join(workspace, '.alflow-worktrees', 'p-bind', 'example-workbench'),
      gitRemoteUrl: secondary.bare,
      baseBranch: 'main',
    })
    expect(prepared.createdRepoPaths.sort()).toEqual([primaryPath, secondaryPath].sort())
    expect(await git(primaryPath, ['branch', '--show-current'])).toBe('main')
    expect(await git(secondaryPath, ['branch', '--show-current'])).toBe('main')
    expect(await git(primaryPath, ['remote', 'get-url', 'origin'])).toBe(primary.bare)
    expect(await git(secondaryPath, ['remote', 'get-url', 'origin'])).toBe(secondary.bare)
    expect((await readdir(workspace)).sort()).toEqual(['example-docs', 'example-workbench'])
  })

  it('已有同 remote 仓库直接复用，不覆盖用户文件；没有 origin 时自动补上', async () => {
    const root = await tempRoot()
    const remotes = join(root, 'remotes-fixture')
    const primary = await createBareRemote(remotes, 'example-docs')
    const workspace = join(root, 'workspace')
    const target = join(workspace, 'existing-checkout')
    await mkdir(workspace, { recursive: true })
    await git(workspace, ['clone', primary.bare, target])
    await git(target, ['remote', 'remove', 'origin'])
    await writeFile(join(target, 'local-note.txt'), 'keep me\n', 'utf8')
    const project: Project = {
      id: 'p-reuse',
      name: 'reuse',
      repoPath: target,
      gitRemoteUrl: primary.bare,
      baseBranch: 'main',
      createdAt: 1,
      archived: false,
    }

    const prepared = await prepareProjectRepositories({ project, workspacePath: workspace })
    expect(prepared.createdRepoPaths).toEqual([])
    expect(prepared.reusedRepoPaths).toEqual([await realpath(target)])
    expect(await git(target, ['remote', 'get-url', 'origin'])).toBe(primary.bare)
    expect(await git(target, ['status', '--porcelain'])).toBe('?? local-note.txt')
  })

  it('目标目录是普通文件目录或 remote 不一致时拒绝，且不克隆后续仓库', async () => {
    const root = await tempRoot()
    const remotes = join(root, 'remotes-fixture')
    const primary = await createBareRemote(remotes, 'example-docs')
    const secondary = await createBareRemote(remotes, 'example-workbench')
    const workspace = join(root, 'workspace')
    const target = join(workspace, 'example-docs')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'keep.txt'), 'keep\n', 'utf8')
    const project: Project = {
      id: 'p-conflict',
      name: 'conflict',
      gitRemoteUrl: primary.bare,
      repositories: [{
        id: 'secondary',
        name: 'secondary',
        relativePath: 'example-workbench',
        gitRemoteUrl: secondary.bare,
      }],
      createdAt: 1,
      archived: false,
    }

    await expect(prepareProjectRepositories({ project, workspacePath: workspace }))
      .rejects.toMatchObject({ code: 'target_repository_conflict' })
    expect(await readdir(workspace)).toEqual(['example-docs'])
    expect(await readdir(target)).toEqual(['keep.txt'])
  })

  it('关联仓库缺少 remote 时在克隆前拒绝', async () => {
    const root = await tempRoot()
    const primary = await createBareRemote(join(root, 'remotes-fixture'), 'example-docs')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-missing',
      name: 'missing',
      gitRemoteUrl: primary.bare,
      repositories: [{
        id: 'secondary',
        name: 'secondary',
        relativePath: 'secondary',
      }],
      createdAt: 1,
      archived: false,
    }

    await expect(prepareProjectRepositories({ project, workspacePath: workspace }))
      .rejects.toMatchObject({ code: 'project_git_remote_missing' })
    expect(await readdir(workspace)).toEqual([])
  })

  it('拒绝越出工作区或占用 worktree 元数据目录的关联仓库路径', async () => {
    const root = await tempRoot()
    const primary = await createBareRemote(join(root, 'remotes-fixture'), 'example-docs')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    for (const relativePath of ['../outside', '.alflow-worktrees']) {
      const project: Project = {
        id: `p-invalid-${relativePath}`,
        name: 'invalid',
        gitRemoteUrl: primary.bare,
        repositories: [{
          id: 'secondary',
          name: 'secondary',
          relativePath,
          gitRemoteUrl: primary.bare,
        }],
        createdAt: 1,
        archived: false,
      }
      await expect(prepareProjectRepositories({ project, workspacePath: workspace }))
        .rejects.toMatchObject({ code: 'invalid_repository_path' })
    }
    expect(await readdir(workspace)).toEqual([])
  })

  it('主仓已 staging、关联仓克隆失败时清理全部本次产物', async () => {
    const root = await tempRoot()
    const primary = await createBareRemote(join(root, 'remotes-fixture'), 'example-docs')
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-rollback',
      name: 'rollback',
      gitRemoteUrl: primary.bare,
      repositories: [{
        id: 'secondary',
        name: 'secondary',
        relativePath: 'example-workbench',
        gitRemoteUrl: join(root, 'does-not-exist.git'),
      }],
      createdAt: 1,
      archived: false,
    }

    await expect(prepareProjectRepositories({ project, workspacePath: workspace }))
      .rejects.toMatchObject({ code: 'git_clone_failed' })
    expect(await readdir(workspace)).toEqual([])
  })

  it('完全不读取 remote 的纯任务项目保持无仓库状态', async () => {
    const root = await tempRoot()
    const workspace = join(root, 'workspace')
    await mkdir(workspace, { recursive: true })
    const project: Project = {
      id: 'p-task-only',
      name: '任务项目',
      createdAt: 1,
      archived: false,
    }
    const discovered = await discoverProjectRepositories(project)
    expect(discovered.changed).toBe(false)
    expect(discovered.project).toEqual(project)
    const prepared = await prepareProjectRepositories({ project, workspacePath: workspace })
    expect(prepared.createdRepoPaths).toEqual([])
    expect(prepared.project).toEqual(project)
  })
})
