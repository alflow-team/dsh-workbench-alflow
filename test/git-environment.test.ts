import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { sanitizeGitCommandLineConfig } from '../src/runtime/git-environment'

const execFileAsync = promisify(execFile)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Git command-line environment compatibility', () => {
  it('removes the complete GIT_CONFIG block and preserves unrelated Git settings', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GIT_PAGER: 'cat',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_VALUE_0: 'AlFlow',
      GIT_CONFIG_KEY_1: 'credential.helper',
      GIT_CONFIG_VALUE_1: 'store',
    }
    expect(sanitizeGitCommandLineConfig(env)).toEqual([
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_KEY_1',
      'GIT_CONFIG_VALUE_0',
      'GIT_CONFIG_VALUE_1',
    ])
    expect(env).toEqual({
      PATH: '/usr/bin',
      GIT_PAGER: 'cat',
      GIT_CONFIG_NOSYSTEM: '1',
    })
  })

  it('repairs the exact DSH leak: COUNT and VALUE survive while KEY was scrubbed', async () => {
    const home = await mkdtemp(join(tmpdir(), 'alflow-git-env-'))
    roots.push(home)
    const leaked: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_VALUE_0: 'orphan',
    }
    await expect(execFileAsync('git', ['config', '--list'], { env: leaked })).rejects.toMatchObject({
      stderr: expect.stringContaining('missing config key GIT_CONFIG_KEY_0'),
    })
    sanitizeGitCommandLineConfig(leaked)
    await expect(execFileAsync('git', ['config', '--list'], { env: leaked })).resolves.toMatchObject({
      stdout: expect.any(String),
    })
  })
})
