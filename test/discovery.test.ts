import { describe, expect, it } from 'vitest'
import { adbPathCandidates, defaultAdbPath } from '../src/env/mumu'
import { discoverLocalDevicesDetailed } from '../src/env/discovery'
import { FakeRuntime } from './helpers/fake-env-runtime'

describe('Android 真机检测', () => {
  it('按 ADB_BIN、项目 SDK、ANDROID_HOME、PATH 和 Homebrew 查找 adb', () => {
    const desired = '/custom/sdk/platform-tools/adb'
    expect(defaultAdbPath({
      platform: 'darwin',
      home: '/Users/example',
      env: {
        ADB_BIN: '/custom/adb',
        ANDROID_HOME: '/custom/sdk',
        PATH: '/usr/bin:/opt/custom/bin',
      },
      preferred: [desired],
      exists: (path) => path === desired,
    })).toBe(desired)

    const candidates = adbPathCandidates({
      platform: 'darwin',
      home: '/Users/example',
      env: { PATH: '/opt/custom/bin' },
    })
    expect(candidates).toEqual(expect.arrayContaining([
      '/opt/homebrew/bin/adb',
      '/Users/example/Library/Android/sdk/platform-tools/adb',
      '/opt/custom/bin/adb',
    ]))
  })

  it('adb 缺失或执行失败时返回可展示的诊断，不再静默表现为零设备', async () => {
    const rt = new FakeRuntime({ t: 1 })
    rt.failExec.push('adb devices')
    const discovered = await discoverLocalDevicesDetailed(rt, {
      preferredAdbPaths: ['/preferred/platform-tools/adb'],
    })
    expect(discovered.diagnostics).toEqual([
      expect.objectContaining({
        source: 'adb',
        message: expect.stringContaining('退出码 1'),
      }),
    ])
  })
})
