// M12-A：分片存储（index + tickets/<id>.json）、旧格式迁移、单票损坏回退、快照备份恢复、批量性能。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKUP_KEEP, createStore, emptyStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Activity, Store, Ticket, WorkflowDef } from '../src/domain/types'

let root: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-shard-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const exists = async (path: string) => !!(await stat(path).catch(() => undefined))
const mtime = (path: string) => stat(path).then((s) => s.mtimeMs)
const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as any

const ticket = (id: string, number: number, title: string, extra: Partial<Ticket> = {}): Ticket => ({
  id,
  projectId: 'p1',
  number,
  title,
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
  createdAt: 1000 + number,
  updatedAt: 1000 + number,
  ...extra,
})
const act = (id: string, ticketId: string, text: string, at: number): Activity => ({ id, ticketId, type: 'comment', actor: 'u', text, at })

function legacyDoc(tickets: Ticket[], activities: Activity[], revision = 7) {
  const state: Store = {
    ...emptyStore(),
    projects: [{ id: 'p1', name: '演示', createdAt: 1, archived: false, setupCommands: [] }],
    tickets,
    activities,
  }
  return { revision, state }
}
const writeLegacy = (doc: unknown) => writeFile(join(root, 'state.json'), JSON.stringify(doc), 'utf8')

describe('分片存储：格式 1 → 格式 2 迁移', () => {
  it('state.json → index.json + tickets/<id>.json；活动跟票走；旧文件保留为 .bak；revision 不变', async () => {
    const secret = { id: 'a3', projectId: 'p1', type: 'secret' as const, actor: 'user', text: 'secret X（只记 key）', at: 3 }
    await writeLegacy(legacyDoc([ticket('t1', 1, '一'), ticket('t2', 2, '二')], [act('a1', 't1', 'c1', 1), act('a2', 't2', 'c2', 2), secret]))
    const { revision, state } = await createStore(root).read()
    expect(revision).toBe(7)
    expect(state.tickets.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(state.tickets[0]!.title).toBe('一')
    expect(state.activities.map((a) => a.id).sort()).toEqual(['a1', 'a2', 'a3'])
    const index = await readJson(join(root, 'index.json'))
    expect(index.format).toBe(2)
    expect(index.revision).toBe(7)
    expect(index.state.tickets).toEqual([])
    expect(index.state.activities.map((a: Activity) => a.id)).toEqual(['a3'])
    expect(index.state.projects[0].id).toBe('p1')
    const t1 = await readJson(join(root, 'tickets/t1.json'))
    expect(t1.format).toBe(2)
    expect(t1.ticket.id).toBe('t1')
    expect(t1.activities.map((a: Activity) => a.id)).toEqual(['a1'])
    expect((await stat(join(root, 'state.json.bak'))).isFile()).toBe(true)
    expect(await exists(join(root, 'state.json'))).toBe(false)
  })

  it('已迁移后再启动不重复迁移：文件 mtime 与 revision 都不变', async () => {
    await writeLegacy(legacyDoc([ticket('t1', 1, '一')], [act('a1', 't1', 'c', 1)]))
    await createStore(root).read()
    const before = { index: await mtime(join(root, 'index.json')), t1: await mtime(join(root, 'tickets/t1.json')), bak: await readFile(join(root, 'state.json.bak'), 'utf8') }
    await sleep(30)
    const { revision } = await createStore(root).read()
    expect(revision).toBe(7)
    expect(await mtime(join(root, 'index.json'))).toBe(before.index)
    expect(await mtime(join(root, 'tickets/t1.json'))).toBe(before.t1)
    expect(await readFile(join(root, 'state.json.bak'), 'utf8')).toBe(before.bak)
  })

  it('直接替换已有票对象也会标脏并落盘（远端同步合并使用该写法）', async () => {
    await writeLegacy(legacyDoc([ticket('t1', 1, '旧标题')], []))
    const store = createStore(root)
    await store.read()
    await store.update((state) => {
      state.tickets[0] = { ...state.tickets[0]!, title: '云端新标题', executionDeviceId: 'device-a', generation: 2 }
    })
    expect((await store.read()).state.tickets[0]).toMatchObject({
      title: '云端新标题',
      executionDeviceId: 'device-a',
      generation: 2,
    })
    expect((await readJson(join(root, 'tickets/t1.json'))).ticket.title).toBe('云端新标题')
  })

  it('迁移中断（票文件只写了一半、index.json 未写）：下次启动从 state.json 重新完整迁移', async () => {
    await writeLegacy(legacyDoc([ticket('t1', 1, '一'), ticket('t2', 2, '二')], [act('a1', 't1', 'c1', 1), act('a2', 't2', 'c2', 2)]))
    await mkdir(join(root, 'tickets'), { recursive: true })
    await writeFile(join(root, 'tickets/t1.json'), '{"format":2,"ticket":{"id":"t1"', 'utf8') // 半截
    await writeFile(join(root, 'tickets/t1.json.123.tmp'), '{"format"', 'utf8')
    const { revision, state } = await createStore(root).read()
    expect(revision).toBe(7)
    expect(state.tickets.map((t) => t.id).sort()).toEqual(['t1', 't2'])
    expect(state.activities).toHaveLength(2)
    expect((await readdir(join(root, 'tickets'))).filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(await exists(join(root, 'state.json.bak'))).toBe(true)
  })

  it('迁移中断在「index 已写、state.json 未挪走」之间：下次启动补收尾', async () => {
    await writeLegacy(legacyDoc([ticket('t1', 1, '一')], []))
    await writeFile(
      join(root, 'index.json'),
      JSON.stringify({ format: 2, revision: 7, state: { ...emptyStore(), projects: legacyDoc([], []).state.projects } }),
      'utf8',
    )
    await createStore(root).read()
    expect(await exists(join(root, 'state.json'))).toBe(false)
    expect(await exists(join(root, 'state.json.bak'))).toBe(true)
  })

  it('票 id 不能当文件名（含路径分隔符）时用 base64url 编码，不越出 tickets/', async () => {
    await writeLegacy(legacyDoc([ticket('../evil', 1, 'x')], []))
    const { state } = await createStore(root).read()
    expect(state.tickets[0]!.id).toBe('../evil')
    const names = await readdir(join(root, 'tickets'))
    expect(names.some((n) => n.startsWith('enc-'))).toBe(true)
    expect(names.every((n) => !n.includes('/'))).toBe(true)
    expect(await exists(join(root, 'evil.json'))).toBe(false)
  })
})

describe('分片存储：按票写', () => {
  async function seed() {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'P', createdAt: 1, archived: false })
      s.tickets.push(ticket('t1', 1, '一'), ticket('t2', 2, '二'))
      s.activities.push(act('a1', 't1', 'c1', 1), act('a2', 't2', 'c2', 2))
    })
    return store
  }

  it('只改一张票：只有该票文件变化，其他票文件 mtime 不变，index 重写', async () => {
    const store = await seed()
    const m1 = await mtime(join(root, 'tickets/t1.json'))
    const m2 = await mtime(join(root, 'tickets/t2.json'))
    const i1 = await mtime(join(root, 'index.json'))
    await sleep(30)
    const { revision } = await store.update((s) => {
      s.tickets.find((t) => t.id === 't1')!.title = '改'
      s.activities.push(act('a3', 't1', 'c3', 3))
    })
    expect(revision).toBe(2)
    expect(await mtime(join(root, 'tickets/t1.json'))).toBeGreaterThan(m1)
    expect(await mtime(join(root, 'tickets/t2.json'))).toBe(m2)
    expect(await mtime(join(root, 'index.json'))).toBeGreaterThan(i1)
    const t1 = await readJson(join(root, 'tickets/t1.json'))
    expect(t1.ticket.title).toBe('改')
    expect(t1.activities.map((a: Activity) => a.id)).toEqual(['a1', 'a3'])
    expect(await exists(join(root, 'tickets/t1.json.bak'))).toBe(true)
    expect(await exists(join(root, 'tickets/t2.json.bak'))).toBe(false)
  })

  it('删票：票文件与 .bak 一起删，活动不再出现', async () => {
    const store = await seed()
    await store.update((s) => {
      s.tickets.splice(1, 1)
      s.activities = s.activities.filter((a) => a.ticketId !== 't2')
    })
    expect(await exists(join(root, 'tickets/t2.json'))).toBe(false)
    const { state } = await createStore(root).read()
    expect(state.tickets.map((t) => t.id)).toEqual(['t1'])
    expect(state.activities.map((a) => a.id)).toEqual(['a1'])
  })

  it('写时复制：mutator 抛错时缓存与磁盘都不变（含嵌套修改）', async () => {
    const store = await seed()
    const before = await store.read()
    await expect(
      store.update((s) => {
        const t = s.tickets.find((x) => x.id === 't1')!
        t.title = '改坏了'
        ;(t.nodeSessions ??= {})['dev'] = { agentName: 'a', sessionId: '', startedAt: 1, round: 1 }
        s.activities.push(act('ax', 't1', 'x', 9))
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    const after = await store.read()
    expect(after.revision).toBe(before.revision)
    expect(after.state.tickets[0]!.title).toBe('一')
    expect(after.state.tickets[0]!.nodeSessions).toEqual({})
    expect(after.state.activities).toHaveLength(2)
    const fresh = await createStore(root).read()
    expect(fresh.state.tickets[0]!.title).toBe('一')
  })

  it('嵌套原地修改（nodeSessions / worktree / labels.push / delete）都会落盘，重启后可见', async () => {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'P', createdAt: 1, archived: false })
      s.tickets.push(ticket('t1', 1, '一', { worktree: { branch: 'b', path: '/tmp/w', base: 'main', createdAt: 1 } as unknown as Ticket['worktree'] }))
    })
    await store.update((s) => {
      const t = s.tickets[0]!
      ;(t.nodeSessions ??= {})['dev'] = { agentName: 'a', sessionId: 's', startedAt: 1, round: 1 }
      t.worktree!.setupFailed = true
      t.labels.push('hot')
      delete (t as unknown as Record<string, unknown>).priority
    })
    const fresh = await createStore(root).read()
    const t = fresh.state.tickets[0]!
    expect(t.nodeSessions?.['dev']?.sessionId).toBe('s')
    expect(t.worktree?.setupFailed).toBe(true)
    expect(t.labels).toEqual(['hot'])
    expect(t.priority).toBe('none') // sanitize 补默认值
  })
})

describe('分片存储：损坏回退', () => {
  async function seedWithBak() {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'P', createdAt: 1, archived: false })
      s.tickets.push(ticket('t1', 1, 'v1'), ticket('t2', 2, '二'))
      s.activities.push(act('a1', 't1', 'c1', 1), act('a2', 't2', 'c2', 2))
    })
    await store.update((s) => {
      s.tickets.find((t) => t.id === 't1')!.title = 'v2'
      s.activities.push(act('a3', 't1', 'c3', 3))
    })
  }

  it('单票文件损坏 → 回退该票 .bak（内容是上一版），其他票不受影响', async () => {
    await seedWithBak()
    await writeFile(join(root, 'tickets/t1.json'), '{broken', 'utf8')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { state } = await createStore(root).read()
      expect(state.tickets.map((t) => t.id).sort()).toEqual(['t1', 't2'])
      expect(state.tickets.find((t) => t.id === 't1')!.title).toBe('v1')
      expect(state.tickets.find((t) => t.id === 't2')!.title).toBe('二')
      expect(state.activities.map((a) => a.id)).not.toContain('a3')
      expect(errors.mock.calls.some((c) => String(c[0]).includes('回退 .bak'))).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })

  it('单票文件与 .bak 都坏 → 跳过该票，其他票照常可读，不抛错', async () => {
    await seedWithBak()
    await writeFile(join(root, 'tickets/t1.json'), '{broken', 'utf8')
    await writeFile(join(root, 'tickets/t1.json.bak'), '{also broken', 'utf8')
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const { state } = await createStore(root).read()
      expect(state.tickets.map((t) => t.id)).toEqual(['t2'])
      expect(state.activities.map((a) => a.id)).toEqual(['a2'])
    } finally {
      errors.mockRestore()
    }
  })
})

describe('分片存储：快照备份 / 恢复', () => {
  async function seed() {
    const store = createStore(root)
    await store.update((s) => {
      s.projects.push({ id: 'p1', name: 'P', createdAt: 1, archived: false })
      s.tickets.push(ticket('t1', 1, '一'))
      s.activities.push(act('a1', 't1', 'c1', 1))
    })
    return store
  }

  it('备份落盘到 backups/<时间戳>/，列表按时间倒序', async () => {
    const store = await seed()
    const a = await store.backup('first')
    await sleep(1100) // id 精确到秒
    const b = await store.backup()
    expect(a.label).toBe('first')
    expect(a.tickets).toBe(1)
    expect(a.revision).toBe(1)
    expect(b.id > a.id).toBe(true)
    expect(await exists(join(root, 'backups', a.id, 'index.json'))).toBe(true)
    expect(await exists(join(root, 'backups', a.id, 'tickets/t1.json'))).toBe(true)
    expect(await exists(join(root, 'backups', a.id, 'manifest.json'))).toBe(true)
    const list = await store.listBackups()
    expect(list.map((x) => x.id)).toEqual([b.id, a.id])
    expect(list[0]!.label).toBeUndefined()
    const meta = await store.meta()
    expect(meta.backups).toBe(2)
    expect(meta.format).toBe(2)
  })

  it('恢复需 confirm=true；恢复后数据回到快照、revision 递增、自动留 pre-restore 快照', async () => {
    const store = await seed()
    const snap = await store.backup()
    await store.update((s) => {
      s.tickets[0]!.title = '改坏了'
      s.tickets.push(ticket('t2', 2, '二'))
    })
    await expect(store.restore(snap.id, { confirm: false as unknown as true })).rejects.toMatchObject({ code: 'confirm_required' })
    const restored = await store.restore(snap.id, { confirm: true })
    expect(restored.restoredRevision).toBe(3)
    expect(restored.id).toBe(snap.id)
    const { revision, state } = await store.read()
    expect(revision).toBe(3)
    expect(state.tickets.map((t) => t.id)).toEqual(['t1'])
    expect(state.tickets[0]!.title).toBe('一')
    expect(state.activities.map((a) => a.id)).toEqual(['a1'])
    const list = await store.listBackups()
    expect(list.some((x) => x.label === 'pre-restore')).toBe(true)
    // 新实例读到的也是恢复后的数据
    expect((await createStore(root).read()).state.tickets.map((t) => t.id)).toEqual(['t1'])
  })

  it('快照不存在 404；id 非法 400', async () => {
    const store = await seed()
    await expect(store.restore('20990101-000000-nope', { confirm: true })).rejects.toMatchObject({ code: 'backup_not_found' })
    await expect(store.restore('../etc', { confirm: true })).rejects.toMatchObject({ code: 'invalid_backup_id' })
  })

  it(`超过 ${BACKUP_KEEP} 份自动清理最旧`, async () => {
    const store = await seed()
    for (let i = 0; i < BACKUP_KEEP + 3; i++) await store.backup()
    const list = await store.listBackups()
    expect(list).toHaveLength(BACKUP_KEEP)
  })
})

describe('分片存储：性能（AC24）', () => {
  const flow: WorkflowDef = {
    templateId: 't-perf',
    name: 'perf',
    version: '1',
    steps: [{ id: 'a', title: 'A' }],
    edges: [],
  }

  it('批量建票接近线性；1000+ 票读 <50ms、单次写 <50ms', async () => {
    const service = new WorkbenchService(createStore(root))
    await service.importWorkflow(flow)
    const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-perf' })
    const bulk = async (n: number) => {
      const t0 = performance.now()
      for (let i = 0; i < n; i++) await service.createTicket({ projectId: project.id, title: `t${i}` })
      return performance.now() - t0
    }
    await bulk(100) // 预热
    const t400 = await bulk(400)
    const t800 = await bulk(800)
    const ratio = t800 / t400
    // 总耗时比会被“800 那组从 500 票写到 1300 票”的规模差放大；用单票耗时比看线性度。
    const per400 = t400 / 400
    const per800 = t800 / 800
    const perRatio = per800 / per400
    const r0 = performance.now()
    const { state } = await service.read()
    const readMs = performance.now() - r0
    const w0 = performance.now()
    await service.comment(state.tickets[0]!.id, 'x', 'u')
    const writeMs = performance.now() - w0
    console.log(`[perf] 400 票 ${t400.toFixed(0)}ms | 800 票 ${t800.toFixed(0)}ms | ratio ${ratio.toFixed(2)} | 单票比 ${perRatio.toFixed(2)} | 读 ${readMs.toFixed(1)}ms | 单次写 ${writeMs.toFixed(1)}ms（${state.tickets.length} 票）`)
    expect(state.tickets).toHaveLength(1300)
    expect(readMs).toBeLessThan(50)
    expect(writeMs).toBeLessThan(50)
    // 单票耗时允许随 index.json 变大而增长，但不应失控（线性 = 1.0）。
    // GitHub 的 ubuntu runner 是共享 VM，单次测量抖动大（实测 2.22 刚好越过 2.2）；给出 3.0 的余量，
    // 真出现平方级退化（perRatio 通常 4+）仍会红。数值保留在日志里便于观察趋势。
    expect(perRatio).toBeLessThan(3.0)
  }, 120_000)
})
