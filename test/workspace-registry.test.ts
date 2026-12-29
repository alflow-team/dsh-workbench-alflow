import { describe, expect, it } from 'vitest'
import {
  sessionWorkspacePathFromRegistry,
  workspacePathFromRegistry,
  workspacePathsFromRegistry,
} from '../src/host/workspace-registry'

const workspaceId = '9304620d-b633-4d18-8038-7efbb8479015'
const environmentId = 'env-main'
const alflowPath = '/Users/example/DEV/alflow'

describe('workspaceRegistry 路径解析：兼容旧 {path} 行与 DSH 0.4 环境形状', () => {
  it('旧形状 {id,path,sessionIds} 直接取 path', () => {
    const registry = { list: () => [{ id: 'w1', path: alflowPath, sessionIds: ['s1'] }] }
    expect(workspacePathsFromRegistry(registry)?.get('w1')).toBe(alflowPath)
    expect(workspacePathFromRegistry(registry, 'w1')).toBe(alflowPath)
    expect(sessionWorkspacePathFromRegistry(registry, 's1')).toBe(alflowPath)
  })

  it('DSH 0.4：workspace 行没有 path，经 environments.mainDirectory(defaultEnvironmentId) 解析', () => {
    const registry = {
      list: () => [{
        id: workspaceId,
        defaultEnvironmentId: environmentId,
        title: 'example-docs',
        sessionIds: ['session-1'],
      }],
      environments: {
        mainDirectory: (id: string) => (id === environmentId ? alflowPath : undefined),
      },
    }
    expect(workspacePathsFromRegistry(registry)?.get(workspaceId)).toBe(alflowPath)
    expect(workspacePathFromRegistry(registry, workspaceId)).toBe(alflowPath)
    expect(sessionWorkspacePathFromRegistry(registry, 'session-1')).toBe(alflowPath)
  })

  it('单个 workspace 的环境读取抛错不影响其余映射；get(id) 仍作兜底', () => {
    const registry = {
      list: () => [
        { id: 'bad', defaultEnvironmentId: 'bad-env' },
        { id: 'good', defaultEnvironmentId: 'good-env' },
      ],
      get: (id: string) => (id === 'fallback'
        ? { id: 'fallback', defaultEnvironmentId: 'good-env' }
        : undefined),
      environments: {
        mainDirectory: (id: string) => {
          if (id === 'bad-env') throw new Error('broken environment')
          return alflowPath
        },
      },
    }
    const paths = workspacePathsFromRegistry(registry)
    expect(paths?.has('bad')).toBe(false)
    expect(paths?.get('good')).toBe(alflowPath)
    expect(workspacePathFromRegistry(registry, 'fallback')).toBe(alflowPath)
  })

  it('list 抛错时按空处理，get(id) 仍能解析路径', () => {
    const registry = {
      list: () => {
        throw new Error('registry not ready')
      },
      get: () => ({ id: workspaceId, defaultEnvironmentId: environmentId }),
      environments: { mainDirectory: () => alflowPath },
    }
    expect(workspacePathsFromRegistry(registry)).toBeUndefined()
    expect(workspacePathFromRegistry(registry, workspaceId)).toBe(alflowPath)
  })

  it('没有 registry 或没有可解析 workspace 时返回 undefined', () => {
    expect(workspacePathsFromRegistry(undefined)).toBeUndefined()
    expect(workspacePathFromRegistry(undefined, workspaceId)).toBeUndefined()
    expect(sessionWorkspacePathFromRegistry(undefined, 's1')).toBeUndefined()
    expect(workspacePathsFromRegistry({ list: () => [] })).toBeUndefined()
  })
})
