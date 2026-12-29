import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

async function packedTgz(input: { embeddedVersion: string; notices?: boolean; licenses?: boolean }): Promise<string> {
  const version = JSON.parse(await readFile(join(workbenchRoot, 'package.json'), 'utf8')).version as string
  const base = await mkdtemp(join(tmpdir(), 'alflow-verify-tgz-fixture-'))
  cleanups.push(() => rm(base, { recursive: true, force: true }))
  const pkg = join(base, 'package')
  await put(join(pkg, 'package.json'), `${JSON.stringify({ name: 'dsh-workbench-alflow', version }, null, 2)}\n`)
  await put(join(pkg, 'dsh/server.js'), `var WORKBENCH_VERSION = ${JSON.stringify(input.embeddedVersion)};\nexport { WORKBENCH_VERSION };\n`)
  await put(join(pkg, 'lib/client.js'), 'window.__ModuleLoader__.load({ id: "dsh-workbench-alflow" })\n')
  if (input.notices !== false) await put(join(pkg, 'THIRD_PARTY_NOTICES.md'), '# notices\n')
  if (input.licenses !== false) await put(join(pkg, 'licenses/MIT.txt'), 'MIT\n')
  const tgz = join(base, `dsh-workbench-alflow-${version}.tgz`)
  await execFileAsync('tar', ['-czf', tgz, '-C', base, 'package'])
  return tgz
}

async function verify(tgzPath: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [join(workbenchRoot, 'scripts/verify-release-tgz.mjs'), tgzPath],
      { cwd: workbenchRoot },
    )
    return { ok: true, stdout: String(stdout), stderr: String(stderr) }
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string }
    return { ok: false, stdout: String(failure.stdout ?? ''), stderr: String(failure.stderr ?? '') }
  }
}

describe('#133 verify-release-tgz 发布产物门禁', () => {
  it('好包（包版本 === server.js 内嵌版本 + notices + licenses）exit 0 并输出 sha256', async () => {
    const version = JSON.parse(await readFile(join(workbenchRoot, 'package.json'), 'utf8')).version as string
    const tgz = await packedTgz({ embeddedVersion: version })
    const result = await verify(tgz)
    expect(result.ok).toBe(true)
    expect(result.stdout).toContain('release tgz 校验通过')
    expect(result.stdout).toMatch(/sha256: [a-f0-9]{64}/)
  })

  it('坏包：server.js 内嵌旧版本（复现 1.36.48 事故）→ exit 非 0', async () => {
    const version = JSON.parse(await readFile(join(workbenchRoot, 'package.json'), 'utf8')).version as string
    const tgz = await packedTgz({ embeddedVersion: '1.36.47' })
    const result = await verify(tgz)
    expect(result.ok).toBe(false)
    expect(result.stderr).toContain(`内嵌版本 1.36.47 ≠ 包版本 ${version}`)
    expect(result.stdout).toMatch(/sha256: [a-f0-9]{64}/)
  })

  it('坏包：缺少 THIRD_PARTY_NOTICES.md / licenses → exit 非 0', async () => {
    const version = JSON.parse(await readFile(join(workbenchRoot, 'package.json'), 'utf8')).version as string
    const tgz = await packedTgz({ embeddedVersion: version, notices: false, licenses: false })
    const result = await verify(tgz)
    expect(result.ok).toBe(false)
    expect(result.stderr).toContain('THIRD_PARTY_NOTICES.md')
    expect(result.stderr).toContain('licenses/')
  })

  it('解包失败（损坏 tgz）→ exit 非 0，且临时解包目录仍被清理', async () => {
    const base = await mkdtemp(join(tmpdir(), 'alflow-verify-corrupt-'))
    cleanups.push(() => rm(base, { recursive: true, force: true }))
    const scratch = join(base, 'tmp')
    await mkdir(scratch, { recursive: true })
    const tgz = join(base, 'broken.tgz')
    await writeFile(tgz, 'not a gzip archive\n', 'utf8')
    let failed = false
    let stderr = ''
    try {
      await execFileAsync(
        process.execPath,
        [join(workbenchRoot, 'scripts/verify-release-tgz.mjs'), tgz],
        { cwd: workbenchRoot, env: { ...process.env, TMPDIR: scratch } },
      )
    } catch (error) {
      failed = true
      stderr = String((error as { stderr?: string }).stderr ?? '')
    }
    expect(failed).toBe(true)
    expect(stderr).toContain('解包失败')
    // process.exit(1) 会跳过 finally；修复后应走统一失败出口并清掉 mkdtemp 目录。
    expect(await readdir(scratch)).toEqual([])
  })
})
