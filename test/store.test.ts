import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTIVITY_PER_TICKET, createStore, emptyStore, MAX_STATE_BYTES, sanitizeStore, StoreError } from '../src/store/json-store'
import { normalizeEnvLease } from '../src/env/lease'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-store-'))
})

afterEach(async () => {
  await (await import('node:fs/promises')).rm(root, { recursive: true, force: true })
})

describe('json store', () => {
  it('首次读取返回空文档 revision 0', async () => {
    const store = createStore(root)
    const { revision, state } = await store.read()
    expect(revision).toBe(0)
    expect(state).toEqual(emptyStore())
  })

  it('写后读一致，revision 递增', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: '演示', createdAt: 1, archived: false })
    })
    const a = await store.read()
    await store.update((s) => {
      s.projects[0]!.name = '改名'
    })
    const b = await store.read()
    expect(a.revision).toBe(1)
    expect(b.revision).toBe(2)
    expect(b.state.projects[0]?.name).toBe('改名')
    expect(JSON.parse(await readFile(join(root, 'index.json'), 'utf8')).revision).toBe(2)
  })

  it('同步写入和旧文件加载都强制裁剪每票活动，不能绕过 200 条上限', async () => {
    const store = createStore(root)
    const activity = (index: number, prefix = 'a') => ({
      id: `${prefix}-${index}`,
      ticketId: 't1',
      type: 'comment' as const,
      actor: 'host',
      text: `event-${index}`,
      at: index + 1,
    })
    await store.update((state) => {
      state.projects.push({ id: 'p1', name: '项目', createdAt: 1, archived: false })
      state.tickets.push({
        id: 't1',
        projectId: 'p1',
        number: 1,
        title: '大任务',
        description: '',
        status: 'dev',
        priority: 'none',
        workflowId: 'flow',
        workflowSteps: [],
        workflowEdges: [],
        labels: [],
        version: 0,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
      })
      state.activities.push(...Array.from({ length: ACTIVITY_PER_TICKET + 20 }, (_, index) => activity(index)))
    })

    const afterWrite = await store.read()
    const written = afterWrite.state.activities.filter((item) => item.ticketId === 't1')
    expect(written).toHaveLength(ACTIVITY_PER_TICKET)
    expect(written[0]?.id).toBe('a-20')
    expect(written.at(-1)?.id).toBe(`a-${ACTIVITY_PER_TICKET + 19}`)

    const ticketPath = join(root, 'tickets', 't1.json')
    const raw = JSON.parse(await readFile(ticketPath, 'utf8')) as {
      activities: ReturnType<typeof activity>[]
    }
    raw.activities = Array.from({ length: ACTIVITY_PER_TICKET + 60 }, (_, index) => activity(index, 'legacy'))
    await writeFile(ticketPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')

    const reopened = await createStore(root).read()
    const loaded = reopened.state.activities.filter((item) => item.ticketId === 't1')
    expect(loaded).toHaveLength(ACTIVITY_PER_TICKET)
    expect(loaded[0]?.id).toBe('legacy-60')
    expect(loaded.at(-1)?.id).toBe(`legacy-${ACTIVITY_PER_TICKET + 59}`)
  })

  it('read 返回副本，外部改动不会污染缓存', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'x', createdAt: 1, archived: false })
    })
    const { state } = await store.read()
    state.projects.length = 0
    expect((await store.read()).state.projects).toHaveLength(1)
  })

  it('snapshot 不做整库复制，但保持 copy-on-write 隔离', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'v1', createdAt: 1, archived: false })
    })
    const first = await store.snapshot()
    const again = await store.snapshot()
    expect(first.state).toBe(again.state)

    await store.update((s) => {
      s.projects[0]!.name = 'v2'
    })
    const after = await store.snapshot()
    expect(after.state).not.toBe(first.state)
    expect(first.state.projects[0]?.name).toBe('v1')
    expect(after.state.projects[0]?.name).toBe('v2')
  })

  it('原子写：中途抛错不留 tmp 文件、不覆盖旧数据', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'good', createdAt: 1, archived: false })
    })
    await expect(
      store.update(() => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    const files = await readdir(root)
    expect(files).toEqual(['index.json', 'tickets'])
    expect((await store.read()).state.projects[0]?.name).toBe('good')
  })

  it('损坏的文件报 corrupt 而不是静默清空', async () => {
    await writeFile(join(root, 'index.json'), '{not json', 'utf8')
    const store = createStore(root)
    await expect(store.read()).rejects.toMatchObject({ code: 'corrupt' })
  })

  it('超过上限拒绝写入', async () => {
    const store = createStore(root)
    await expect(
      store.update((s) => {
        // roles 原样透传，用它把文档撑过上限。
        s.roles.push({ blob: 'y'.repeat(MAX_STATE_BYTES + 10) })
      }),
    ).rejects.toBeInstanceOf(StoreError)
  })

  it('形状不对的输入被收敛成合法文档', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: '', name: 42 as unknown as string, createdAt: NaN, archived: 'yes' as unknown as boolean })
    })
    const { state } = await store.read()
    expect(state.projects).toHaveLength(0)
  })

  it('并发 update 串行化，不丢更新', async () => {
    const store = createStore(root)
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.update((s) => {
          s.projects.push({ id: `p${i}`, name: `p${i}`, createdAt: i, archived: false })
        }),
      ),
    )
    expect((await store.read()).state.projects).toHaveLength(20)
    expect((await store.read()).revision).toBe(20)
  })

  it('写入前留 .bak，损坏时可从 .bak 恢复', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'v1', createdAt: 1, archived: false })
    })
    await store.update((s) => {
      s.projects[0]!.name = 'v2'
    })
    const bak = JSON.parse(await readFile(join(root, 'index.json.bak'), 'utf8')) as { state: { projects: { name: string }[] } }
    expect(bak.state.projects[0]?.name).toBe('v1')
    await writeFile(join(root, 'index.json'), '{broken', 'utf8')
    // 新实例启动时自动回退 .bak，不丢数据
    expect((await createStore(root).read()).state.projects[0]?.name).toBe('v1')
    // .bak 本身是合法整档，也能手动导入
    const restored = await store.import(bak)
    expect(restored.revision).toBeGreaterThan(0)
    expect((await store.read()).state.projects[0]?.name).toBe('v1')
  })

  it('export 带 revision，import 覆盖并递增 revision', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'x', createdAt: 1, archived: false })
    })
    const doc = await store.export()
    expect(doc.revision).toBe(1)
    const r = await store.import(doc)
    expect(r.revision).toBe(2)
    expect((await store.read()).state.projects).toHaveLength(1)
  })

  it('白名单保留同步执行字段、设备活动归属、设置和 tombstone', async () => {
    const store = createStore(root)
    await store.update((state) => {
      state.projects.push({
        id: 'p1',
        name: '同步项目',
        gitRemoteUrl: 'https://github.com/acme/repo.git',
        gitProvider: 'github',
        createdAt: 1,
        archived: false,
      })
      state.tickets.push({
        id: 't1',
        projectId: 'p1',
        number: 1,
        title: '跨设备',
        description: '',
        status: 'todo',
        priority: 'none',
        workflowId: 'w',
        workflowSteps: [],
        workflowEdges: [],
        labels: [],
        version: 1,
        generation: 2,
        executionDeviceId: 'device-a',
        sideEffectHold: true,
        sideEffectHoldReason: 'operation_unknown',
        archived: false,
        createdAt: 1,
        updatedAt: 2,
      })
      state.activities.push({
        id: 'a1',
        ticketId: 't1',
        type: 'side_effect_blocked',
        actor: 'host',
        actorDeviceId: 'device-b',
        actorDeviceName: '验收机',
        text: '旧部署结果不明',
        at: 3,
      })
      state.settings = { syncEnabled: true, syncServerUrl: 'https://cloud.example.test' }
      state.tombstones = [{ entityType: 'ticket', entityId: 't-old', deletedAt: 4, actorDeviceId: 'device-a' }]
    })
    const { state } = await store.read()
    expect(state.projects[0]).toMatchObject({ gitRemoteUrl: 'https://github.com/acme/repo.git', gitProvider: 'github' })
    expect(state.tickets[0]).toMatchObject({
      generation: 2,
      executionDeviceId: 'device-a',
      sideEffectHold: true,
      sideEffectHoldReason: 'operation_unknown',
    })
    expect(state.activities[0]).toMatchObject({ actorDeviceId: 'device-b', actorDeviceName: '验收机' })
    expect(state.settings).toMatchObject({ syncEnabled: true, syncServerUrl: 'https://cloud.example.test' })
    expect(state.tombstones).toContainEqual({ entityType: 'ticket', entityId: 't-old', deletedAt: 4, actorDeviceId: 'device-a' })
  })

  it('旧数据首次加载同步字段前写 pre-sync-migration 快照，且只迁移一次', async () => {
    const first = createStore(root)
    await first.update((state) => {
      state.projects.push({ id: 'p-old', name: '旧项目', createdAt: 1, archived: false })
    })
    await (await import('node:fs/promises')).rm(join(root, 'backups', '.sync-v2-migrated'), { force: true })
    const upgraded = createStore(root)
    await upgraded.read()
    const backups = await upgraded.listBackups()
    expect(backups.some((item) => item.label === 'pre-sync-migration')).toBe(true)
    const count = backups.length
    await upgraded.read()
    expect((await upgraded.listBackups()).length).toBe(count)
  })

  it('#118 SR-1：store 归一化拒绝关联仓库的保留键 id；commit 快照保留 primary、丢弃原型保留键', () => {
    const state = sanitizeStore({
      projects: [{
        id: 'p1',
        name: '项目',
        createdAt: 1,
        archived: false,
        repositories: [
          { id: 'primary', name: '坏绑定 primary', relativePath: 'a' },
          { id: '__proto__', name: '坏绑定 proto', relativePath: 'b' },
          { id: 'constructor', name: '坏绑定 constructor', relativePath: 'c' },
          { id: 'prototype', name: '坏绑定 prototype', relativePath: 'd' },
          { id: 'good', name: '正常仓库', relativePath: 'e' },
        ],
        // SR-4：绕过 setProjectEnvTemplate 的项目级 services: [] 在 store 收敛掉（保留其余字段），
        // 不能让整个项目被误判成无预览。
        envTemplate: { services: [], device: { kind: 'none' } },
      }],
      tickets: [],
    })
    expect(state.projects[0]!.repositories?.map((repo) => repo.id)).toEqual(['good'])
    expect(state.projects[0]!.envTemplate?.services).toBeUndefined()
    expect(state.projects[0]!.envTemplate?.device?.kind).toBe('none')

    const lease = normalizeEnvLease({
      status: 'active',
      requestedAt: 1,
      preview: {
        runId: 'run-1',
        branch: 'alflow/t-1',
        commit: 'a'.repeat(40),
        startedAt: 1,
        commits: JSON.parse('{"primary":"a","__proto__":"b","constructor":"c","prototype":"d","good":"e"}'),
      },
    })
    expect(lease?.preview?.commits).toEqual({ primary: 'a', good: 'e' })
  })
})
