// M10-B 项目环境：setup 标记 / .env 防 symlink / exclude / secrets / 确认门 / 失败不派发 / 上下文只带 key。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile, stat, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { createSecretStore } from '../src/store/secrets'
import { ensureSharedCache, markerPath, runSetup, setupHash, writeEnvFile } from '../src/git/setup'
import { ensureWorktree, excludePaths } from '../src/git/worktree'
import { registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'

const run = promisify(execFile)
const git = async (cwd: string, args: string[]) => (await run('git', args, { cwd })).stdout.trim()

let tmp: string
let root: string
let repo: string
let wtRoot: string
let service: WorkbenchService
let projectId: string
let ticketId: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-env-'))
  root = join(tmp, 'data')
  wtRoot = join(root, 'worktrees')
  repo = join(tmp, 'repo')
  await mkdir(repo, { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@t'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'package-lock.json'), '{}')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  service = new WorkbenchService(createStore(root))
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  await service.seedBuiltinTemplates([JSON.parse(await readFile(new URL('../templates/simple-kanban.json', import.meta.url), 'utf8'))])
  const p = await service.createProject({ name: 'P', repoPath: repo, baseBranch: 'main', defaultWorkflowId: 'simple-kanban' })
  projectId = p.id
  ticketId = (await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 't' })).id
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('setupHash / runSetup', () => {
  it('hash 随命令与 lockfile 变化', async () => {
    const a = await setupHash(repo, ['npm install'])
    const b = await setupHash(repo, ['npm ci'])
    expect(a).not.toBe(b)
    await writeFile(join(repo, 'package-lock.json'), '{"changed":1}')
    expect(await setupHash(repo, ['npm install'])).not.toBe(a)
  })

  it('标记存在则跳过；成功写标记；失败不写并返回摘要；env 已注入', async () => {
    const env = { ...process.env, FOO_TOKEN: 'secret-value' }
    const r1 = await runSetup({ root, projectId, worktreePath: repo, commands: ['echo $FOO_TOKEN > .probe', 'false'], env })
    expect(r1.ok).toBe(false)
    expect(r1.results[1]?.ok).toBe(false)
    expect(r1.results[1]?.exitCode).toBe(1)
    await expect(stat(markerPath(root, projectId, repo, r1.hash))).rejects.toBeTruthy()
    expect(await readFile(join(repo, '.probe'), 'utf8')).toContain('secret-value') // 子进程环境注入

    const r2 = await runSetup({ root, projectId, worktreePath: repo, commands: ['true'], env })
    expect(r2.ok).toBe(true)
    expect(r2.skipped).toBe(false)
    expect((await stat(markerPath(root, projectId, repo, r2.hash))).isFile()).toBe(true)
    const r3 = await runSetup({ root, projectId, worktreePath: repo, commands: ['true'], env })
    expect(r3.skipped).toBe(true)
  })
})

describe('writeEnvFile / excludePaths', () => {
  it('.env 0600 写入；已是指向别处的 symlink 先 unlink 不跟随', async () => {
    const victim = join(tmp, 'victim')
    await writeFile(victim, 'original')
    await symlink(victim, join(repo, '.env'))
    const r = await writeEnvFile(repo, { PGHOST: 'db', TOKEN: 'a b"c' })
    expect(r.written).toBe(2)
    expect(await readFile(victim, 'utf8')).toBe('original')
    const body = await readFile(join(repo, '.env'), 'utf8')
    expect(body).toContain('PGHOST="db"')
    expect(body).toContain('TOKEN="a b\\"c"')
    expect((await stat(join(repo, '.env'))).mode & 0o777).toBe(0o600)
    // 已被 git 跟踪的 .env 会被识别
    await git(repo, ['add', '.env'])
    expect((await writeEnvFile(repo, { A: '1' })).tracked).toBe(true)
  })

  it('excludePaths 逐 pattern 追加且幂等，写到共用 git dir', async () => {
    await excludePaths(repo, ['.env'])
    await excludePaths(repo, ['.env', '.alflow-lock'])
    const common = await git(repo, ['rev-parse', '--git-common-dir'])
    const exclude = await readFile(join(repo, common, 'info', 'exclude'), 'utf8')
    expect(exclude.match(/\/\.env/g)?.length).toBe(1)
    expect(exclude).toContain('/.alflow-lock')
  })
})

describe('SecretStore', () => {
  it('set / get / keys / delete；key 校验；文件 0600；keys 不含值', async () => {
    const s = createSecretStore(root)
    expect(await s.set(projectId, { PGHOST: 'db', PGPORT: '5432' })).toEqual(['PGHOST', 'PGPORT'])
    expect(await s.get(projectId)).toEqual({ PGHOST: 'db', PGPORT: '5432' })
    expect(await s.keys(projectId)).toEqual(['PGHOST', 'PGPORT'])
    await s.set(projectId, { PGPORT: null })
    expect(await s.keys(projectId)).toEqual(['PGHOST'])
    await expect(s.set(projectId, { 'bad-key': 'x' })).rejects.toThrow(/非法/)
    const mode = (await stat(join(root, 'secrets.json'))).mode & 0o777
    expect(mode).toBe(0o600)
    await s.delete(projectId)
    expect(await s.keys(projectId)).toEqual([])
  })
})

describe('service.prepareWorktree + dispatch', () => {
  it('#161 D6：有 setupCommands 不再要求 confirmSetup 用户确认——直接执行 setup、记 setup 活动（无 428 setup_confirmation_required）', async () => {
    await service.updateProject({ id: projectId, setupCommands: ['echo hi > .setup-ran'] })
    const r = await service.prepareWorktree(ticketId, wtRoot)
    expect(r.setup?.ok).toBe(true)
    const wt = r.ticket.worktree!
    expect(await readFile(join(wt.path, '.setup-ran'), 'utf8')).toContain('hi')
    expect((await service.read()).state.activities.some((a) => a.type === 'setup')).toBe(true)
  })

  it('确认后：写 .env、跑 setup、记活动；重跑跳过；上下文只带 key', async () => {
    await service.updateProject({ id: projectId, setupCommands: ['echo $PGHOST > .setup-ran'] })
    await service.setSecretStore(createSecretStore(root))
    const secrets = createSecretStore(root)
    await secrets.set(projectId, { PGHOST: 'db-internal', ALFLOW_HOST_ONLY_DEPLOY_KEY: 'must-not-enter-agent-env' })
    const r = await service.prepareWorktree(ticketId, wtRoot, { confirmSetup: true })
    expect(r.setup?.ok).toBe(true)
    expect(r.setup?.envFile).toBe(true)
    const wt = r.ticket.worktree!
    expect(await readFile(join(wt.path, '.setup-ran'), 'utf8')).toContain('db-internal')
    expect(await readFile(join(wt.path, '.env'), 'utf8')).toContain('PGHOST="db-internal"')
    expect(await readFile(join(wt.path, '.env'), 'utf8')).not.toContain('ALFLOW_HOST_ONLY_DEPLOY_KEY')
    expect(wt.setupHash).toBe(r.setup?.hash)
    expect(wt.setupFailed).toBe(false)
    expect((await service.read()).state.activities.at(-1)?.type).toBe('setup')
    const again = await service.prepareWorktree(ticketId, wtRoot, { confirmSetup: true })
    expect(again.setup?.skipped).toBe(true)
    // 共享缓存目录
    expect((await stat(join(root, 'cache', projectId))).isDirectory()).toBe(true)
    // TaskEnvelope：envKeys 只有 key，整个 JSON 不含 secret 值
    const d = await service.dispatch({ ticketId, nodeId: 'todo' })
    expect(d.task.context.envKeys).toEqual(['PGHOST'])
    expect(d.task.context.envFile).toBe('.env')
    expect(JSON.stringify(d.task)).not.toContain('db-internal')
  })

  it('setup 失败 → setupFailed，派发被拒 setup_failed；修复后重跑恢复', async () => {
    await service.updateProject({ id: projectId, setupCommands: ['exit 7'] })
    const r = await service.prepareWorktree(ticketId, wtRoot, { confirmSetup: true })
    expect(r.setup?.ok).toBe(false)
    expect(r.ticket.worktree?.setupFailed).toBe(true)
    await expect(service.dispatch({ ticketId, nodeId: 'todo' })).rejects.toMatchObject({ code: 'setup_failed' })
    await service.updateProject({ id: projectId, setupCommands: ['true'] })
    const fixed = await service.prepareWorktree(ticketId, wtRoot, { confirmSetup: true })
    expect(fixed.ticket.worktree?.setupFailed).toBe(false)
    expect((await service.dispatch({ ticketId, nodeId: 'todo' })).task.nodeId).toBe('todo')
  })

  it('同步启用后 secret 默认 host-only，只有 ALFLOW_AGENT_SAFE_ 才进入 Agent 环境', async () => {
    await service.updateProject({ id: projectId, setupCommands: ['printf "%s:%s" "$ALFLOW_AGENT_SAFE_DEV" "$PROD_TOKEN" > .setup-ran'] })
    await service.updateSettings({ syncEnabled: true, syncServerUrl: 'https://cloud.example.test' })
    await service.setSecretStore(createSecretStore(root))
    const secrets = createSecretStore(root)
    await secrets.set(projectId, {
      PGHOST: 'db-internal',
      PROD_TOKEN: 'must-stay-host-only',
      ALFLOW_AGENT_SAFE_DEV: 'agent-visible',
    })
    const prepared = await service.prepareWorktree(ticketId, wtRoot, { confirmSetup: true })
    const env = await readFile(join(prepared.ticket.worktree!.path, '.env'), 'utf8')
    expect(env).toContain('ALFLOW_AGENT_SAFE_DEV="agent-visible"')
    expect(env).not.toContain('PGHOST=')
    expect(env).not.toContain('PROD_TOKEN=')
    expect(await readFile(join(prepared.ticket.worktree!.path, '.setup-ran'), 'utf8')).toBe('agent-visible:')
    const dispatched = await service.dispatch({ ticketId, nodeId: 'todo' })
    expect(dispatched.task.context.envKeys).toEqual(['ALFLOW_AGENT_SAFE_DEV'])
  })

  it('#161 alflow_prepare_worktree 工具：不再有 confirmSetup 用户确认，同一个会话直接执行 setup 并成功', async () => {
    await service.updateProject({ id: projectId, setupCommands: ['echo hi > .setup-ran'] })
    // #105：prepare_worktree 工具按票所属项目校验调用方。
    class FakeTools implements ToolRuntimeLike {
      registered = new Map<string, { name: string; execute(args: unknown, exec: unknown): Promise<{ ok: boolean; error?: { code?: string } }> }>()
      register(definition: unknown) {
        const t = definition as { name: string; execute(args: unknown, exec: unknown): Promise<{ ok: boolean; error?: { code?: string } }> }
        this.registered.set(t.name, t)
      }
      guard(_guard: (execution: GuardExecution) => string | undefined) {
        return () => undefined
      }
    }
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set(['main-1']), undefined, { worktreesRoot: wtRoot })
    const tool = tools.registered.get('alflow_prepare_worktree')!
    const exec = { agent: { sessionId: 'main-1' }, signal: new AbortController().signal }
    // 不传 confirmSetup（参数已移除）：直接成功，不再返回 setup_confirmation_required。
    const ok = await tool.execute({ ticketId }, exec)
    expect(ok.ok).toBe(true)
    const ticket = (await service.read()).state.tickets.find((t) => t.id === ticketId)!
    expect(ticket.worktree?.setupFailed).toBe(false)
    expect(await readFile(join(ticket.worktree!.path, '.setup-ran'), 'utf8')).toContain('hi')
  })
})
