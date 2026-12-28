// #43 S1-R1：路径限定——混合分隔符绕过（PRD §3.1 / AC-S1-a）。
// POSIX 上 `\` 不是分隔符：`a/..\..\..\..\..\etc\passwd` 第一道 resolve+relative 检查通过（它只是目录 a 下一个含反斜杠的文件名），
// 归一化 `\` → `/` 后变成真正的 `..` 段；修复前第二道只看 startsWith('../') 放行，join() 归一化即越出 worktree。
import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommitWorktreeError, normalizeWorktreePaths } from '../src/git/commit-worktree'

describe('S1-R1 normalizeWorktreePaths：混合分隔符（探针用例 mixed-separator）', () => {
  const root = '/tmp/alflow-probe/worktree'

  it('安全审查探针：a/..\\..\\..\\..\\..\\etc\\passwd → path_outside_worktree（422）', () => {
    const probe = 'a/..\\..\\..\\..\\..\\etc\\passwd'
    expect(() => normalizeWorktreePaths(root, [probe])).toThrow(CommitWorktreeError)
    try {
      normalizeWorktreePaths(root, [probe])
    } catch (error) {
      expect(error).toBeInstanceOf(CommitWorktreeError)
      const e = error as CommitWorktreeError
      expect(e.code).toBe('path_outside_worktree')
      expect(e.status).toBe(422)
      expect(e.message).toContain(probe)
    }
  })

  it('其它等价写法同样拒绝：..\\x、a/..\\..\\b、/etc/passwd、a/../..、..、绝对路径指向 worktree 外', () => {
    for (const bad of ['..\\x', 'a/..\\..\\b', '/etc/passwd', 'a/../..', '..', '../x', 'a\\..\\..\\x', join(root, '..', 'outside.ts')]) {
      expect(() => normalizeWorktreePaths(root, [bad]), bad).toThrow(expect.objectContaining({ code: 'path_outside_worktree' }))
    }
  })

  it('合法路径不受影响：a/b.ts、a\\b.ts、./x.md、a/../b.ts、落在 worktree 内的绝对路径', () => {
    expect(normalizeWorktreePaths(root, ['a/b.ts', 'a\\b.ts', './x.md', 'a/../b.ts', join(root, 'abs/in/repo.ts')]))
      // a/b.ts 与 a\b.ts 归一化后同名 → 去重只留一条（与修复前一致）
      .toEqual(['a/b.ts', 'x.md', 'b.ts', 'abs/in/repo.ts'])
    expect(normalizeWorktreePaths(root, ['src/a.ts', './b/../c.ts'])).toEqual(['src/a.ts', 'c.ts'])
  })

  it('真实 worktree 里含反斜杠的合法文件名仍可作为相对路径提交（POSIX 文件名含 \\ 的现状不变）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'alflow-mixed-sep-'))
    try {
      // 目录 a 下的普通文件 `notes\todo.md`：归一化后是 a/notes/todo.md（仍落在 worktree 内）→ 放行。
      expect(normalizeWorktreePaths(dir, ['a\\notes\\todo.md'])).toEqual(['a/notes/todo.md'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
