// 旧数据（完整版写下的跨设备 / 同步字段）在开源版下必须「读得进、写回不丢」。
//
// 存储层只去行为与界面：这些字段的读取 / 透传 / 写回必须保留在开源版，
// 否则开源版一次写回就会丢数据，用户切回完整版后同步 / 接手状态无法恢复。
// 本文件不 import 任何闭源模块，私有版与开源版都会跑。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INDEX_FILE, createStore, emptyStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Store, Ticket } from '../src/domain/types'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-legacy-data-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const legacyTicket: Ticket = {
  id: 't1',
  projectId: 'p1',
  number: 1,
  title: '旧票',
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
  createdAt: 1_000,
  updatedAt: 1_000,
  // ── 以下是完整版写下的跨设备 / 接手字段 ──
  executionState: 'handoff_pending',
  executionDeviceId: 'device-a',
  lastExecutionDeviceId: 'device-b',
  generation: 2,
  remoteExecutionStatus: {
    deviceId: 'device-a',
    deviceName: 'Mac A',
    kind: 'running',
    label: '运行中',
    detail: '节点 dev 正在执行',
    nodeId: 'dev',
    round: 1,
    updatedAt: 1_200,
  },
  handoffReadiness: {
    handoffId: 'h1',
    sourceDeviceId: 'device-b',
    appliedAt: 1_100,
    checkedAt: 1_150,
    ready: false,
    blockers: [{ code: 'tool_missing', kind: 'tool', required: true, detail: '缺少 node' }],
    tools: [],
    secretKeys: ['API_KEY'],
    secretKeysMissing: [],
    buildEnvKeys: [],
    warnings: [],
    repositories: [],
    deliveryConfigured: false,
  },
  legacyHandoffRecovery: { byDeviceId: 'device-b', targetDeviceId: 'device-a', at: 1_300 },
}

function legacyState(): Store {
  return {
    ...emptyStore(),
    projects: [{ id: 'p1', name: '演示', createdAt: 1, archived: false, setupCommands: [] }],
    tickets: [legacyTicket],
    settings: {
      syncEnabled: true,
      syncServerUrl: 'https://cloud.example.test',
      syncProjectIds: ['p1'],
    },
    tombstones: [{ entityType: 'ticket', entityId: 'gone-1', deletedAt: 5, actorDeviceId: 'device-a' }],
  }
}

/** 用格式 1（state.json 整档）写入旧数据，让存储层自己迁移到格式 2。 */
async function writeLegacyData(): Promise<void> {
  await writeFile(join(root, 'state.json'), JSON.stringify({ revision: 3, state: legacyState() }), 'utf8')
}

function expectClosedFieldsPreserved(state: Store): void {
  const ticket = state.tickets.find((item) => item.id === 't1')
  expect(ticket, '旧票必须还在').toBeDefined()
  // 不得把 handoff_pending 降级成 idle
  expect(ticket!.executionState).toBe('handoff_pending')
  expect(ticket!.executionDeviceId).toBe('device-a')
  expect(ticket!.lastExecutionDeviceId).toBe('device-b')
  expect(ticket!.generation).toBe(2)
  expect(ticket!.remoteExecutionStatus).toMatchObject({ deviceId: 'device-a', kind: 'running', nodeId: 'dev' })
  expect(ticket!.handoffReadiness).toMatchObject({ handoffId: 'h1', ready: false, secretKeys: ['API_KEY'] })
  expect(ticket!.legacyHandoffRecovery).toEqual({ byDeviceId: 'device-b', targetDeviceId: 'device-a', at: 1_300 })
  // 库级：同步设置与墓碑（墓碑丢失会让已删除实体在重装完整版后复活）
  expect(state.settings).toMatchObject({
    syncEnabled: true,
    syncServerUrl: 'https://cloud.example.test',
    syncProjectIds: ['p1'],
  })
  expect(state.tombstones).toEqual([
    { entityType: 'ticket', entityId: 'gone-1', deletedAt: 5, actorDeviceId: 'device-a' },
  ])
}

describe('旧数据（完整版写下的跨设备字段）在开源版下', () => {
  it('读得进：迁移 + 读取不报错，闭源字段原样保留', async () => {
    await writeLegacyData()
    const service = new WorkbenchService(createStore(root))
    const { state } = await service.snapshot()
    expectClosedFieldsPreserved(state)
  })

  it('写回不丢：任意写操作后闭源字段仍在（重开存储再读）', async () => {
    await writeLegacyData()
    const service = new WorkbenchService(createStore(root))
    await service.updateTicket('t1', { title: '改过标题' })

    // 模拟开源版重启：重新打开存储
    const reopened = new WorkbenchService(createStore(root))
    const { state } = await reopened.snapshot()
    expect(state.tickets.find((item) => item.id === 't1')?.title).toBe('改过标题')
    expectClosedFieldsPreserved(state)

    // 落盘文件里也确实带着这些字段（不是只在内存里）
    const onDisk = JSON.parse(await readFile(join(root, INDEX_FILE), 'utf8')) as { state: Store }
    expect(onDisk.state.settings).toMatchObject({ syncEnabled: true, syncProjectIds: ['p1'] })
    expect(onDisk.state.tombstones).toHaveLength(1)
  })

  it('再建一张新票也不影响旧票的闭源字段', async () => {
    await writeLegacyData()
    const service = new WorkbenchService(createStore(root))
    await service.createProject({ name: '第二个项目' })
    const reopened = new WorkbenchService(createStore(root))
    const { state } = await reopened.snapshot()
    expectClosedFieldsPreserved(state)
  })
})
