// 安全审查：AVD 名称来自设备登记配置，不能拼进 shell 命令。
// - 名称为非法字符 → 直接拒绝；
// - 真实 EnvRuntime 有 spawnExec：argv 直传（不经过 shell）；
// - 没有 spawnExec 的测试替身：每个参数做单引号转义。
import { describe, expect, it } from 'vitest'
import { avdStart } from '../src/env/avd'
import type { EnvRuntime } from '../src/env/runtime'

function fake(opts: { withExec?: boolean } = {}): { rt: EnvRuntime; commands: string[]; execs: Array<{ file: string; args: string[] }> } {
  const commands: string[] = []
  const execs: Array<{ file: string; args: string[] }> = []
  const base = {
    async spawnShell(command: string) { commands.push(command); return { pid: 123 } },
  } as unknown as EnvRuntime
  if (opts.withExec) {
    ;(base as { spawnExec?: unknown }).spawnExec = async (file: string, args: string[]) => {
      execs.push({ file, args })
      return { pid: 456 }
    }
  }
  return { rt: base, commands, execs }
}

describe('avdStart：不做 shell 拼接', () => {
  it('avdName 含 shell 元字符 → 拒绝，不启动任何进程', async () => {
    const { rt, commands } = fake()
    await expect(avdStart(rt, 'emulator', 'Pixel; touch /tmp/pwned', 5554, '/tmp/avd.log')).rejects.toThrow(/AVD 名称不合法/)
    expect(commands).toEqual([])
  })

  it('有 spawnExec：emulator 与参数按 argv 直传', async () => {
    const { rt, execs, commands } = fake({ withExec: true })
    const pid = await avdStart(rt, '/opt/android emulator/emulator', 'Pixel_7_API_34', 5556, '/tmp/avd.log')
    expect(pid).toBe(456)
    expect(commands).toEqual([])
    expect(execs[0]).toEqual({
      file: '/opt/android emulator/emulator',
      args: ['-avd', 'Pixel_7_API_34', '-port', '5556', '-no-snapshot-save'],
    })
  })

  it('没有 spawnExec 的测试替身：每个参数都单引号转义（路径含空格也不拆词）', async () => {
    const { rt, commands } = fake()
    await avdStart(rt, '/opt/android emulator/emulator', 'Pixel_7_API_34', 5556, '/tmp/avd.log')
    expect(commands[0]).toBe("'/opt/android emulator/emulator' '-avd' 'Pixel_7_API_34' '-port' '5556' '-no-snapshot-save'")
  })
})
