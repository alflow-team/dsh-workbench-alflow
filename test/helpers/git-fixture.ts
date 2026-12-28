import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    maxBuffer: 8 * 1024 * 1024,
  })
  return stdout.trim()
}

export async function initGitRepository(
  path: string,
  options: { branch?: string; file?: string; content?: string } = {},
): Promise<string> {
  const branch = options.branch ?? 'main'
  const file = options.file ?? 'README.md'
  await mkdir(path, { recursive: true })
  await git(path, ['init', '-b', branch])
  await git(path, ['config', 'user.email', 'test@example.test'])
  await git(path, ['config', 'user.name', 'Test User'])
  await writeFile(join(path, file), options.content ?? `${branch}\n`, 'utf8')
  await git(path, ['add', file])
  await git(path, ['commit', '-m', 'init'])
  return await git(path, ['rev-parse', 'HEAD'])
}

export async function createBareRemote(
  root: string,
  name: string,
  options: { branch?: string; extraBranches?: string[] } = {},
): Promise<{ source: string; bare: string }> {
  const branch = options.branch ?? 'main'
  const source = join(root, 'sources', name)
  await initGitRepository(source, { branch })
  for (const extra of options.extraBranches ?? []) {
    await git(source, ['checkout', '-b', extra])
    await writeFile(join(source, `${extra}.txt`), `${extra}\n`, 'utf8')
    await git(source, ['add', `${extra}.txt`])
    await git(source, ['commit', '-m', `branch ${extra}`])
  }
  if ((await git(source, ['branch', '--show-current'])) !== branch) {
    await git(source, ['checkout', branch])
  }
  const bare = join(root, 'remotes', `${name}.git`)
  await mkdir(join(root, 'remotes'), { recursive: true })
  await git(root, ['clone', '--bare', source, bare])
  return { source, bare }
}
