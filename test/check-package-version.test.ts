import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const cleanups: Array<() => Promise<void>> = []
const workbenchRoot = fileURLToPath(new URL('..', import.meta.url))

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function put(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text, 'utf8')
}

async function fixture(input: {
  packageVersion: string
  serverVersion: string
  clientVersion?: string
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'alflow-check-package-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  await put(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-workbench-alflow',
    version: input.packageVersion,
    private: true,
    type: 'module',
    main: './dsh/server.js',
    exports: {
      '.': './dsh/server.js',
      './client': './lib/client.js',
      './cordis.patch.yml': './cordis.patch.yml',
    },
    files: ['dsh/*.js', 'lib/', 'templates/', 'roles/', 'cordis.patch.yml'],
    dsh: {
      bundle: { patch: './cordis.patch.yml' },
      client: {
        platform: 'web',
        inject: ['dsh-desktop-workbenches', '@deepseek-ai/dsh-client-ui-slots'],
      },
    },
  }, null, 2)}\n`)
  await put(
    join(dir, 'dsh/server.js'),
    `var WORKBENCH_VERSION = ${JSON.stringify(input.serverVersion)};\nexport { WORKBENCH_VERSION };\n`,
  )
  const clientVersion = input.clientVersion
    ? `var WORKBENCH_VERSION = ${JSON.stringify(input.clientVersion)};\n`
    : ''
  await put(
    join(dir, 'lib/client.js'),
    `${clientVersion}window.__ModuleLoader__.load({ id: "dsh-workbench-alflow", factory: () => ({}) })\n`,
  )
  await put(join(dir, 'cordis.patch.yml'), "name: dsh-workbench-alflow\nroot: !!js dshHomePath('alflow-workbench')\n")
  await put(join(dir, 'roles/skills/main.md'), '# main\n')
  await put(join(dir, 'templates/software-dev.json'), '{}\n')
  await put(join(dir, 'templates/simple-kanban.json'), '{}\n')
  await mkdir(join(dir, 'scripts/lib'), { recursive: true })
  await cp(join(workbenchRoot, 'scripts/check-package.mjs'), join(dir, 'scripts/check-package.mjs'))
  await cp(join(workbenchRoot, 'scripts/lib/embedded-version.mjs'), join(dir, 'scripts/lib/embedded-version.mjs'))
  return dir
}

async function runCheck(dir: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [join(dir, 'scripts/check-package.mjs')], { cwd: dir })
    return { ok: true, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string }
    return { ok: false, stdout: String(failure.stdout ?? ''), stderr: String(failure.stderr ?? '') }
  }
}

describe('#133 check-package 内嵌版本门禁', () => {
  it('server.js 内嵌版本与 package.json 一致时 check 通过', async () => {
    const dir = await fixture({ packageVersion: '1.36.49', serverVersion: '1.36.49' })
    const result = await runCheck(dir)
    expect(result.ok).toBe(true)
    expect(result.stdout).toContain('1.36.49')
  })

  it('只把 package.json 版本改高、不重新 build → check 失败', async () => {
    const dir = await fixture({ packageVersion: '1.36.49', serverVersion: '1.36.48' })
    const result = await runCheck(dir)
    expect(result.ok).toBe(false)
    expect(result.stderr).toContain('内嵌版本 1.36.48')
    expect(result.stderr).toContain('1.36.49')
    expect(result.stderr).toMatch(/不一致/)
  })

  it('server.js 缺少 WORKBENCH_VERSION 字面量（旧产物）→ check 失败', async () => {
    const dir = await fixture({ packageVersion: '1.36.49', serverVersion: '1.36.49' })
    await put(join(dir, 'dsh/server.js'), 'export const marker = "old"\n')
    const result = await runCheck(dir)
    expect(result.ok).toBe(false)
    expect(result.stderr).toContain('缺少内嵌版本字面量')
  })

  it('lib/client.js 若内嵌版本，同样必须等于 package.json.version', async () => {
    const dir = await fixture({ packageVersion: '1.36.49', serverVersion: '1.36.49', clientVersion: '1.36.48' })
    const result = await runCheck(dir)
    expect(result.ok).toBe(false)
    expect(result.stderr).toContain('lib/client.js 内嵌版本 1.36.48')
  })
})
