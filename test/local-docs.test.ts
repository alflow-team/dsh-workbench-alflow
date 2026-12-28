// src/host/local-docs.ts（保留能力）：href 规范化与穿越防御、密钥文件名规则 + realpath 屏蔽、
// 任务 worktree → 已合并主仓 → 本机缓存 → 裸文件名 的本机定位。
// 两个变体都跑（原用例在闭源测试文件里，开源版曾经零覆盖；这块是安全相关的路径解析）。
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  baseNameOfPath,
  compareCodePoints,
  docsCacheKey,
  docsCacheRoot,
  docsCacheTicketDir,
  existsInCommit,
  findDocsCacheEntry,
  found,
  isUrlHref,
  normalizeRelativeHref,
  readDocsManifest,
  repoRefs,
  resolveBareName,
  resolveLocal,
  resolveLocalDocForTicket,
  resolveRelative,
  secretRuleFor,
  stripPrefix,
  worktreeAlive,
  type DocsCacheEntry,
  type LocalContext,
  type RepoRef,
} from '../src/host/local-docs'
import type { Project, Ticket } from '../src/domain/types'

const execFileAsync = promisify(execFile)
const git = async (cwd: string, args: string[]): Promise<string> => (
  (await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim()
)

let tmp: string
let repo: string
let worktree: string
let mergedRev: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'alflow-local-docs-'))
  repo = join(tmp, 'repo')
  await mkdir(join(repo, 'docs'), { recursive: true })
  await mkdir(join(repo, 'src'), { recursive: true })
  await git(repo, ['init', '-q', '-b', 'main'])
  await git(repo, ['config', 'user.email', 't@example.test'])
  await git(repo, ['config', 'user.name', 't'])
  await writeFile(join(repo, 'docs', 'a.md'), 'a\n')
  await writeFile(join(repo, 'src', 'b.ts'), 'export const b = 1\n')
  await writeFile(join(repo, 'README.md'), 'readme\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'init'])
  mergedRev = await git(repo, ['rev-parse', 'HEAD'])
  worktree = join(tmp, 'worktree')
  await git(repo, ['worktree', 'add', '-q', '-b', 'task', worktree])
  // worktree 里补一个未提交的新文件（裸文件名搜索要能看到未跟踪文件）。
  await writeFile(join(worktree, 'docs', 'notes.md'), 'notes\n')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

function projectOf(over: Partial<Project> = {}): Project {
  return { id: 'p1', name: 'P', repoPath: repo, baseBranch: 'main', createdAt: 1, archived: false, ...over }
}

function ticketOf(over: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    projectId: 'p1',
    number: 1,
    title: '票',
    description: '',
    status: 'todo',
    priority: 'none',
    workflowId: 'wf',
    workflowSteps: [],
    workflowEdges: [],
    labels: [],
    nodeSessions: {},
    version: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function primaryRef(over: Partial<RepoRef> = {}): RepoRef {
  return {
    name: 'P',
    repoPath: repo,
    worktreePath: worktree,
    branch: 'task',
    base: 'main',
    mergedRev,
    prefix: '',
    layout: 'primary',
    ...over,
  }
}

const scope = { allowWorkspace: false, allowMergedMain: false, allowCache: false }

describe('normalizeRelativeHref（穿越防御）', () => {
  it('收敛 .. / 重复分隔符 / 反斜杠；越界与绝对路径返回 undefined', () => {
    expect(normalizeRelativeHref('docs/a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('./docs/a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('docs//a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('docs\\a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('docs/./a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('docs/sub/../a.md')).toBe('docs/a.md')
    expect(normalizeRelativeHref('../a.md')).toBeUndefined()
    expect(normalizeRelativeHref('docs/../../a.md')).toBeUndefined()
    expect(normalizeRelativeHref('/etc/passwd')).toBeUndefined()
    expect(normalizeRelativeHref('')).toBeUndefined()
  })
})

describe('小工具：basename / URL / 码位序 / 前缀', () => {
  it('baseNameOfPath 统一分隔符并去掉 query / fragment', () => {
    expect(baseNameOfPath('docs\\a.md?x=1')).toBe('a.md')
    expect(baseNameOfPath('docs/a.md#top')).toBe('a.md')
    expect(baseNameOfPath('a.md')).toBe('a.md')
  })

  it('isUrlHref 只认 http(s) / mailto（大小写不敏感）', () => {
    expect(isUrlHref('https://example.test/a')).toBe(true)
    expect(isUrlHref('HTTP://example.test/a')).toBe(true)
    expect(isUrlHref('mailto:a@b.c')).toBe(true)
    expect(isUrlHref('docs/a.md')).toBe(false)
    expect(isUrlHref('file:///etc/hosts')).toBe(false)
  })

  it('compareCodePoints 按码位序；stripPrefix 只剥一层前缀', () => {
    expect(compareCodePoints('a', 'a')).toBe(0)
    expect(compareCodePoints('a', 'b')).toBe(-1)
    expect(compareCodePoints('b', 'a')).toBe(1)
    expect(stripPrefix('sub/docs/a.md', 'sub')).toBe('docs/a.md')
    expect(stripPrefix('docs/a.md', 'sub')).toBe('docs/a.md')
    expect(stripPrefix('sub', 'sub')).toBe('sub')
  })
})

describe('secretRuleFor（密钥文件名规则）', () => {
  it('按 basename 命中；query / 反斜杠 / 尾部点 / NTFS 备用数据流都归一化后再判', () => {
    expect(secretRuleFor('docs/.env')).toContain('.env')
    expect(secretRuleFor('.env.local')).toBeDefined()
    expect(secretRuleFor('config/prod.pem')).toBeDefined()
    expect(secretRuleFor('id_rsa')).toBeDefined()
    expect(secretRuleFor('~/.npmrc')).toBeDefined()
    expect(secretRuleFor('secrets.json')).toBeDefined()
    expect(secretRuleFor('server.pem.')).toBeDefined()
    expect(secretRuleFor('server.pem::$DATA')).toBeDefined()
    expect(secretRuleFor('docs/notes.md?token=x')).toBeUndefined()
    expect(secretRuleFor('src/secrets.ts')).toBeUndefined()
    expect(secretRuleFor('docs/secret-export.md')).toBeUndefined()
  })
})

describe('found()：realpath 之后再过一遍密钥规则', () => {
  it('朴素名经符号链接指向 .env → denied；普通文件 → found + realpath；不存在 → missing', async () => {
    const dir = join(tmp, 'secrets')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '.env'), 'TOKEN=example\n')
    await writeFile(join(dir, 'notes.md'), 'notes\n')
    await symlink(join(dir, '.env'), join(dir, 'link.md'))

    const denied = await found(join(dir, 'link.md'), 'docs/link.md', 'worktree')
    expect(denied).toEqual({ status: 'denied', rule: expect.stringContaining('.env') })

    const hit = await found(join(dir, 'notes.md'), 'docs/notes.md', 'worktree')
    expect(hit).toMatchObject({ status: 'found', via: 'worktree', href: 'docs/notes.md', isDirectory: false, fromCache: false })
    expect((hit as { absolutePath: string }).absolutePath).toBe(await realpath(join(dir, 'notes.md')))

    expect(await found(join(dir, 'nope.md'), 'docs/nope.md', 'worktree')).toEqual({ status: 'missing' })
  })
})

describe('缓存路径与清单', () => {
  it('docsCacheTicketDir 过滤 ticketId 里的路径分隔符；docsCacheKey / findDocsCacheEntry 按 repo:href 匹配', () => {
    expect(docsCacheTicketDir('/cache', '../../etc')).toBe(join('/cache', '.._.._etc'))
    expect(docsCacheRoot({ worktreesRoot: '/wt' }, 'p1')).toBe(join('/wt', 'p1', 'docs-cache'))
    expect(docsCacheKey('a.md', 'r1')).toBe('r1:a.md')
    expect(docsCacheKey('a.md')).toBe(':a.md')
    const entries: DocsCacheEntry[] = [{ href: 'a.md', repo: 'r1', file: 'f1', kind: 'markdown', bytes: 3, fetchedAt: 1 }]
    expect(findDocsCacheEntry(entries, 'a.md', 'r1')).toEqual(entries[0])
    expect(findDocsCacheEntry(entries, 'a.md')).toBeUndefined()
    expect(findDocsCacheEntry(entries, 'b.md', 'r1')).toBeUndefined()
  })

  it('readDocsManifest：缺文件 / 非法 JSON / 非数组 / 缺 file 字段 → 过滤或空数组', async () => {
    const dir = join(tmp, 'cache-manifest')
    await mkdir(dir, { recursive: true })
    expect(await readDocsManifest(dir)).toEqual([])
    await writeFile(join(dir, 'manifest.json'), 'not json')
    expect(await readDocsManifest(dir)).toEqual([])
    await writeFile(join(dir, 'manifest.json'), JSON.stringify([{ href: 'a.md', file: 'f1' }, null, { href: 'b.md' }]))
    expect(await readDocsManifest(dir)).toEqual([{ href: 'a.md', file: 'f1' }])
  })
})

describe('worktreeAlive / existsInCommit', () => {
  it('worktree 必须是目录且带 .git（linked worktree 的 .git 是文件）', async () => {
    expect(await worktreeAlive(worktree)).toBe(true)
    expect(await worktreeAlive(join(tmp, 'nope'))).toBe(false)
    expect(await worktreeAlive(undefined)).toBe(false)
    const plain = join(tmp, 'plain')
    await mkdir(plain, { recursive: true })
    expect(await worktreeAlive(plain)).toBe(false)
  })

  it('existsInCommit 只认某个提交树里真实存在的路径', async () => {
    expect(await existsInCommit(repo, mergedRev, 'docs/a.md')).toBe(true)
    expect(await existsInCommit(repo, mergedRev, 'docs/not-in-commit.md')).toBe(false)
  })
})

describe('repoRefs', () => {
  it('主仓库 + 关联仓库（nested 前缀 = mountPath；sibling 前缀 = relativePath）', () => {
    const project = projectOf({
      repositories: [
        { id: 'r1', name: 'sub-repo', relativePath: 'sub-repo', mountPath: 'sub', layout: 'nested', baseBranch: 'main' },
        { id: 'r2', name: 'sibling-repo', relativePath: 'sibling-repo', layout: 'sibling' },
      ],
    })
    const refs = repoRefs(ticketOf({ worktree: { path: worktree, branch: 'task', base: 'main' } }), project)
    expect(refs[0]).toMatchObject({ name: 'P', layout: 'primary', prefix: '', worktreePath: worktree, repoPath: repo, mergedRev: undefined })
    expect(refs[1]).toMatchObject({ id: 'r1', layout: 'nested', prefix: 'sub' })
    expect(refs[2]).toMatchObject({ id: 'r2', layout: 'sibling', prefix: 'sibling-repo' })
  })
})

describe('resolveRelative：worktree → workspace → 已合并主仓 → 缓存', () => {
  it('任务 worktree 命中', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    expect(await resolveRelative(ctx, 'docs/a.md', undefined, scope))
      .toMatchObject({ status: 'found', via: 'worktree', href: 'docs/a.md', isDirectory: false })
  })

  it('worktree 里没有 → 已合并主仓（文件须在 mergedRev 树里）；allowMergedMain=false 时不回退', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef({ worktreePath: undefined })] }
    expect(await resolveRelative(ctx, 'docs/a.md', undefined, { ...scope, allowMergedMain: true }))
      .toMatchObject({ status: 'found', via: 'merged' })
    // 主仓 checkout 可能停在别的分支：不在 mergedRev 树里的文件不算命中。
    expect(await resolveRelative(ctx, 'docs/not-in-commit.md', undefined, { ...scope, allowMergedMain: true }))
      .toEqual({ status: 'missing' })
    expect(await resolveRelative(ctx, 'docs/a.md', undefined, scope)).toEqual({ status: 'missing' })
  })

  it('workspacePath 只在 allowWorkspace 时参与（mention 层）', async () => {
    const workspace = join(tmp, 'workspace')
    await mkdir(join(workspace, 'docs'), { recursive: true })
    await writeFile(join(workspace, 'docs', 'only-here.md'), 'x\n')
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [], workspacePath: workspace }
    expect(await resolveRelative(ctx, 'docs/only-here.md', undefined, { ...scope, allowWorkspace: true }))
      .toMatchObject({ status: 'found', via: 'workspace' })
    expect(await resolveRelative(ctx, 'docs/only-here.md', undefined, scope)).toEqual({ status: 'missing' })
  })

  it('本机缓存命中（bytes 取清单值，fromCache=true）；allowCache=false 时不查缓存', async () => {
    const cacheDir = join(tmp, 'cache', 't1')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(join(cacheDir, 'f1'), 'cached\n')
    await writeFile(join(cacheDir, 'manifest.json'), JSON.stringify([
      { href: 'docs/cached.md', file: 'f1', kind: 'markdown', bytes: 7, fetchedAt: 1 },
    ]))
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [], cacheTicketDir: cacheDir }
    expect(await resolveRelative(ctx, 'docs/cached.md', undefined, { ...scope, allowCache: true }))
      .toMatchObject({ status: 'found', via: 'cache', fromCache: true, bytes: 7 })
    expect(await resolveRelative(ctx, 'docs/cached.md', undefined, scope)).toEqual({ status: 'missing' })
  })

  it('非法 href → invalid；显式 repo 未登记 → missing', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    expect(await resolveRelative(ctx, '../escape.md', undefined, scope))
      .toEqual({ status: 'invalid', reason: expect.stringContaining('..') })
    expect(await resolveRelative(ctx, 'docs/a.md', 'repo-unknown', scope))
      .toEqual({ status: 'missing', reason: expect.stringContaining('repo-unknown') })
  })
})

describe('resolveBareName：worktree 内按 basename 搜索', () => {
  it('唯一命中 → worktree；多命中按 docs/ → changed → 最短 → 码位序，并带 matchedFrom', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    const unique = await resolveBareName(ctx, 'b.ts', scope)
    expect(unique).toMatchObject({ status: 'found', via: 'worktree', href: 'src/b.ts' })
    expect((unique as { matchedFrom?: string }).matchedFrom).toBeUndefined()

    await mkdir(join(worktree, 'src', 'nested'), { recursive: true })
    await writeFile(join(worktree, 'src', 'nested', 'b.ts'), 'export const b = 2\n')
    const multi = await resolveBareName(ctx, 'b.ts', { ...scope, changedPaths: new Set(['src/nested/b.ts']) })
    expect(multi).toMatchObject({ status: 'found', href: 'src/nested/b.ts' })
    expect((multi as { matchedFrom?: string }).matchedFrom).toContain('多个同名文件')
  })

  it('目录名直接命中只认目录；找不到 → missing', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    expect(await resolveBareName(ctx, 'docs', scope)).toMatchObject({ status: 'found', isDirectory: true })
    expect(await resolveBareName(ctx, 'nope.md', scope)).toEqual({ status: 'missing' })
  })

  it('worktree 不可用时回退 workspace / 缓存', async () => {
    const workspace = join(tmp, 'workspace-bare')
    await mkdir(workspace, { recursive: true })
    await writeFile(join(workspace, 'only-here.md'), 'x\n')
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [], workspacePath: workspace }
    expect(await resolveBareName(ctx, 'only-here.md', { ...scope, allowWorkspace: true }))
      .toMatchObject({ status: 'found', via: 'workspace' })
    expect(await resolveBareName(ctx, 'only-here.md', scope)).toEqual({ status: 'missing' })
  })
})

describe('resolveLocal：密钥 → URL → 绝对路径 → 相对路径 → 裸文件名', () => {
  it('密钥文件名 → denied；http(s) / mailto → external', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    expect(await resolveLocal(ctx, 'docs/.env', undefined, scope)).toMatchObject({ status: 'denied' })
    expect(await resolveLocal(ctx, 'https://example.test/a.md', undefined, scope)).toEqual({ status: 'external' })
    expect(await resolveLocal(ctx, 'mailto:a@b.c', undefined, scope)).toEqual({ status: 'external' })
  })

  it('绝对路径 / file:// → absolute；本机不存在 → missing（不发远端）', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    const abs = join(worktree, 'docs', 'a.md')
    expect(await resolveLocal(ctx, abs, undefined, scope)).toMatchObject({ status: 'found', via: 'absolute' })
    expect(await resolveLocal(ctx, `file://${abs}`, undefined, scope)).toMatchObject({ status: 'found', via: 'absolute' })
    expect(await resolveLocal(ctx, join(tmp, 'nope.md'), undefined, scope)).toEqual({ status: 'missing' })
  })

  it('带 / 的相对路径走 resolveRelative；裸文件名走 resolveBareName；query / fragment 先剥掉', async () => {
    const ctx: LocalContext = { ticket: ticketOf(), project: projectOf(), refs: [primaryRef()] }
    expect(await resolveLocal(ctx, 'docs/a.md', undefined, scope)).toMatchObject({ status: 'found', via: 'worktree' })
    expect(await resolveLocal(ctx, 'b.ts', undefined, scope)).toMatchObject({ status: 'found', via: 'worktree', href: 'src/b.ts' })
    expect(await resolveLocal(ctx, 'docs/a.md?v=1#top', undefined, scope)).toMatchObject({ status: 'found', via: 'worktree' })
  })
})

describe('resolveLocalDocForTicket：util.open / util.resolvePath 复用', () => {
  it('按 worktree → 已合并主仓 定位；找不到返回 undefined', async () => {
    const state = { projects: [projectOf({ worktreesRoot: join(tmp, 'worktrees-root') })], tickets: [] }
    const service = { read: async () => ({ state }) } as never
    const withWorktree = ticketOf({ worktree: { path: worktree, branch: 'task', base: 'main' } })
    expect(await resolveLocalDocForTicket(service, withWorktree, 'docs/a.md', join(tmp, 'data')))
      .toBe(await realpath(join(worktree, 'docs', 'a.md')))
    expect(await resolveLocalDocForTicket(service, withWorktree, 'docs/nope.md', join(tmp, 'data'))).toBeUndefined()

    const merged = ticketOf({ mergedRev, mergedAt: 2 })
    expect(await resolveLocalDocForTicket(service, merged, 'docs/a.md', join(tmp, 'data')))
      .toBe(await realpath(join(repo, 'docs', 'a.md')))
  })

  it('项目不存在 → undefined', async () => {
    const service = { read: async () => ({ state: { projects: [], tickets: [] } }) } as never
    expect(await resolveLocalDocForTicket(service, ticketOf(), 'docs/a.md', join(tmp, 'data'))).toBeUndefined()
  })
})
