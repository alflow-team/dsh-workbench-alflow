// #58：测试环境开通幂等（R1）+ 指数退避 / 3 次熔断（R2）+ 收件箱按 dedupeKey 合并计数（R3）
// + 失败分类 / 脱敏日志尾部（R4）。全部走注入的 FakeRuntime，不碰真机 / 真库。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore, type JsonStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { dbNameFor } from '../src/env/template'
import { ENV_RETRY_BACKOFF_MINUTES, type EnvLease, type EnvTemplate, type InboxEvent, type Ticket, type WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const flow: WorkflowDef = {
  templateId: 't-env-retry',
  name: 'env retry flow',
  version: '1',
  steps: [
    { id: 'todo', title: '待开始' },
    { id: 'executing', title: '进行中', assigneeRole: 'developer' },
    { id: 'finished', title: '已完成' },
  ],
  edges: [
    { from: 'todo', to: 'executing' },
    { from: 'executing', to: 'finished' },
  ],
}

let root: string
let store: JsonStore
let service: WorkbenchService
let rt: FakeRuntime
let clock: { t: number }
let projectId: string

const newTicket = async (title: string): Promise<Ticket> => {
  const ticket = await service.createTicket({ projectId, title })
  const worktree = { path: join(root, `wt-${ticket.id.slice(0, 8)}`), branch: 'alflow/t', base: 'main' }
  await store.update((state) => {
    const current = state.tickets.find((t) => t.id === ticket.id)
    if (!current) throw new Error('票不存在')
    current.worktree = worktree
  })
  return { ...ticket, worktree }
}

const setTemplate = (template: unknown): Promise<unknown> => service.setProjectEnvTemplate(projectId, template)
const markRequiresEnv = async (): Promise<void> => {
  await store.update((state) => {
    for (const t of state.tickets) for (const step of t.workflowSteps) step.requiresEnv = true
  })
}
const ticketOf = async (id: string): Promise<Ticket> => (await service.read()).state.tickets.find((t) => t.id === id)!
const leaseOf = async (id: string): Promise<EnvLease | undefined> => (await ticketOf(id)).env
// #130 统一消息：env_failed 归 main 队列、env_ready 归 log；按全部收件人读取再按 legacy type 过滤。
const inbox = async (type: InboxEvent['type']): Promise<InboxEvent[]> => (await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })).filter((e) => e.type === type)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-env-retry-'))
  clock = { t: 1_800_000_000_000 }
  store = createStore(root)
  service = new WorkbenchService(store, () => clock.t)
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  rt = new FakeRuntime(clock)
  service.setEnvRuntime(rt)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-env-retry' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const dbTemplate = (over: Partial<EnvTemplate['db']> = {}): EnvTemplate => ({
  db: { kind: 'command', create: 'createdb ${DB_NAME}', ...over },
})

describe('#58 R1 建库幂等 / 释放失败保留库记录', () => {
  it('A1：create 报 already exists → 视为成功，不写 env_failed', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    rt.shellHook = (command) => command.startsWith('createdb')
      ? { code: 1, stdout: '', stderr: `createdb: database "${dbNameFor(dbTemplate().db, { TICKET_NUMBER: a.number })}" already exists` }
      : undefined
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('active')
    const step = r.lease.steps?.find((s) => s.name.startsWith('建库'))
    expect(step?.ok).toBe(true)
    expect(step?.detail).toContain('已存在')
    expect(await inbox('env_failed')).toHaveLength(0)
  })

  it('A2：db.exists 返回 0 → 不执行 create，直接复用', async () => {
    await setTemplate(dbTemplate({ exists: 'probe-db ${DB_NAME}', create: 'createdb ${DB_NAME}' }))
    const a = await newTicket('A')
    rt.shellHook = (command) => command.startsWith('probe-db')
      ? { code: 0, stdout: 'exists', stderr: '' }
      : undefined
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('active')
    expect(rt.shells.some((s) => s.startsWith('createdb'))).toBe(false)
    expect(r.lease.steps?.find((s) => s.name.startsWith('建库'))?.detail).toBe('已存在，复用')
  })

  it('A3：sqlite 库文件已存在也幂等（mkdir + touch）', async () => {
    await setTemplate({ db: { kind: 'sqlite', pathPattern: '.alflow-env/t${TICKET_NUMBER}.db' } })
    const a = await newTicket('A')
    const path = join(a.worktree!.path, `.alflow-env/t${a.number}.db`)
    rt.files.add(path)
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('active')
    expect(r.lease.db?.path).toBe(path)
  })

  it('A4：release 删库失败 → lease.db.orphaned=true；随后 acquire 先 drop 再 create 成功', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}' }))
    const a = await newTicket('A')
    let drops = 0
    rt.shellHook = (command) => {
      if (command.startsWith('dropdb')) {
        drops += 1
        return drops === 1 ? { code: 1, stdout: '', stderr: 'pg down' } : { code: 0, stdout: 'dropped', stderr: '' }
      }
      if (command.startsWith('createdb')) return { code: 0, stdout: 'created', stderr: '' }
      return undefined
    }
    expect((await service.acquireEnv(a.id)).lease.status).toBe('active')
    const released = await service.releaseEnv(a.id)
    expect(released.ok).toBe(false)
    const afterRelease = await leaseOf(a.id)
    expect(afterRelease?.db).toMatchObject({ orphaned: true })
    const { state } = await service.read()
    expect(state.activities.some((x) => x.ticketId === a.id && x.type === 'env' && x.text.includes('没删掉'))).toBe(true)
    const again = await service.acquireEnv(a.id)
    expect(again.lease.status).toBe('active')
    expect(again.lease.db?.orphaned).toBeUndefined()
    expect(drops).toBe(2)
    const dropAt = rt.shells.lastIndexOf(rt.shells.filter((s) => s.startsWith('dropdb')).at(-1)!)
    const createAt = rt.shells.lastIndexOf(rt.shells.filter((s) => s.startsWith('createdb')).at(-1)!)
    expect(dropAt).toBeLessThan(createAt)
  })

  it('A5：初始化命令失败 → 回滚删刚建的库；删库失败则标 orphaned', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}', init: ['migrate-db ${DB_NAME}'] }))
    const a = await newTicket('A')
    let dropCode = 0
    rt.shellHook = (command) => {
      if (command.startsWith('migrate-db')) return { code: 1, stdout: '', stderr: 'migration exploded' }
      if (command.startsWith('dropdb')) return { code: dropCode, stdout: '', stderr: dropCode ? 'drop failed' : '' }
      if (command.startsWith('createdb')) return { code: 0, stdout: 'created', stderr: '' }
      return undefined
    }
    const failed = await service.acquireEnv(a.id)
    expect(failed.lease.status).toBe('failed')
    expect(rt.shells.filter((s) => s.startsWith('dropdb'))).toHaveLength(1)
    expect(failed.lease.db).toBeUndefined()
    expect(failed.lease.failure?.category).toBe('template_command')

    dropCode = 1
    const b = await newTicket('B')
    const failed2 = await service.acquireEnv(b.id)
    expect(failed2.lease.status).toBe('failed')
    expect(failed2.lease.db).toMatchObject({ kind: 'command', orphaned: true })
  })
})

describe('#58 R2 指数退避 + 3 次熔断 + blocked 恢复', () => {
  const failCreatedb = (rt: FakeRuntime, message = 'boom'): void => {
    rt.shellHook = (command) => command.startsWith('createdb')
      ? { code: 1, stdout: '', stderr: message }
      : undefined
  }

  it('A6/A9：host 自动连续失败按 1/2/4 退避；第 4 次熔断转 blocked；同 dedupeKey 只 1 条 count=4', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await markRequiresEnv()
    failCreatedb(rt)
    const originalStatus = (await ticketOf(a.id)).status
    const first = await service.acquireEnv(a.id, { actor: 'host' })
    expect(first.lease.retry).toMatchObject({ attempts: 0, nextRetryAt: clock.t + ENV_RETRY_BACKOFF_MINUTES[0]! * 60_000 })
    expect((await ticketOf(a.id)).waitReason).toBe('waiting_env')

    clock.t += ENV_RETRY_BACKOFF_MINUTES[0]! * 60_000
    const second = await service.acquireEnv(a.id, { actor: 'host' })
    expect(second.lease.retry).toMatchObject({ attempts: 1, nextRetryAt: clock.t + ENV_RETRY_BACKOFF_MINUTES[1]! * 60_000 })

    clock.t += ENV_RETRY_BACKOFF_MINUTES[1]! * 60_000
    const third = await service.acquireEnv(a.id, { actor: 'host' })
    expect(third.lease.retry).toMatchObject({ attempts: 2, nextRetryAt: clock.t + ENV_RETRY_BACKOFF_MINUTES[2]! * 60_000 })

    clock.t += ENV_RETRY_BACKOFF_MINUTES[2]! * 60_000
    const fourth = await service.acquireEnv(a.id, { actor: 'host' })
    expect(fourth.lease.retry?.attempts).toBe(3)
    expect(fourth.lease.retry?.brokeAt).toBe(clock.t)
    expect(fourth.lease.retry?.nextRetryAt).toBeUndefined()
    const blocked = await ticketOf(a.id)
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockedFrom).toBe(originalStatus)
    expect(blocked.blockedBy).toBe('env-circuit-break')
    expect(blocked.waitReason).toBeUndefined()
    const failed = await inbox('env_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ dedupeKey: `env_failed:${a.id}`, count: 4, lastAt: clock.t, read: false })
    expect(failed[0]!.detail).toContain('已熔断')
    expect(failed[0]!.detail).toContain('模板命令失败')

    // 熔断后 host 自动 acquire 不再有副作用 / 不再新增计数。
    const shells = rt.shells.length
    const again = await service.acquireEnv(a.id, { actor: 'host' })
    expect(again.lease.status).toBe('failed')
    expect(rt.shells.length).toBe(shells)
    expect((await inbox('env_failed'))[0]!.count).toBe(4)
  })

  it('A7：熔断后 dispatch 的 requiresEnv 自动分配不 acquire', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await markRequiresEnv()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.env = { status: 'failed', requestedAt: clock.t, retry: { attempts: 3, brokeAt: clock.t } }
    })
    const shells = rt.shells.length
    await service.dispatch({ ticketId: a.id, nodeId: 'executing', orchestratorSessionId: 's-main' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(rt.shells.length).toBe(shells)
    expect(rt.spawns.length).toBe(0)
    expect(await inbox('env_failed')).toHaveLength(0)
  })

  it('A8：显式 acquire 成功 → 从 blocked 回到 blockedFrom、retry 清空', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await markRequiresEnv()
    failCreatedb(rt)
    for (let i = 0; i < 4; i++) {
      await service.acquireEnv(a.id, { actor: 'host' })
      clock.t += 5 * 60_000
    }
    expect((await ticketOf(a.id)).status).toBe('blocked')
    rt.shellHook = (command) => command.startsWith('createdb') ? { code: 0, stdout: 'created', stderr: '' } : undefined
    const recovered = await service.acquireEnv(a.id, { actor: 'main' })
    expect(recovered.lease.status).toBe('active')
    const after = await ticketOf(a.id)
    expect(after.status).toBe('todo')
    expect(after.blockedFrom).toBeUndefined()
    expect(after.env?.retry).toBeUndefined()
    const { state } = await service.read()
    expect(state.activities.some((x) => x.ticketId === a.id && x.type === 'env' && x.text.includes('测试环境就绪'))).toBe(true)
  })

  it('A8（失败）：显式 acquire 失败仍留在 blocked，retry 重置为 0 且不是熔断态', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await markRequiresEnv()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.status = 'blocked'
      current.blockedFrom = 'todo'
      current.env = { status: 'failed', requestedAt: clock.t, retry: { attempts: 3, brokeAt: clock.t } }
    })
    failCreatedb(rt)
    const r = await service.acquireEnv(a.id, { actor: 'main' })
    expect(r.lease.status).toBe('failed')
    const after = await ticketOf(a.id)
    expect(after.status).toBe('blocked')
    expect(after.env?.retry).toMatchObject({ attempts: 0 })
    expect(after.env?.retry?.brokeAt).toBeUndefined()
    expect(after.env?.retry?.nextRetryAt).toBeUndefined()
    expect((await inbox('env_failed'))[0]!.count).toBe(1)
  })
})

describe('#58 r1 复审修复（B1 熔断设防 / H1 只恢复环境熔断的 blocked / H2 库复用 / H3 超时退避）', () => {
  const hostFailCreatedb = (runtime: FakeRuntime, message = 'boom'): void => {
    runtime.shellHook = (command) => command.startsWith('createdb')
      ? { code: 1, stdout: '', stderr: message }
      : undefined
  }

  it('B1：票已 blocked 时第 4 次自动失败不抛，env_failed count=4 且含「已熔断」', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await markRequiresEnv()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.status = 'blocked'
      current.blockedFrom = 'todo'
    })
    hostFailCreatedb(rt)
    for (let i = 0; i < 4; i++) {
      // 前 3 次仍按退避排程；第 4 次熔断时票已经 blocked → 旧实现会 already_there 抛错并丢掉这条 env_failed。
      await expect(service.acquireEnv(a.id, { actor: 'host' })).resolves.toBeTruthy()
      clock.t += 5 * 60_000
    }
    const after = await ticketOf(a.id)
    expect(after.status).toBe('blocked')
    expect(after.env?.retry).toMatchObject({ attempts: 3 })
    expect(after.env?.retry?.brokeAt).toBe(clock.t - 5 * 60_000)
    const failed = await inbox('env_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ dedupeKey: `env_failed:${a.id}`, count: 4, read: false })
    expect(failed[0]!.detail).toContain('已熔断')
  })

  it('B1：scanEnv 超时熔断遇到已 blocked 票不 reject，env_failed 仍写入（toFail 循环不中断后续票）', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}' }))
    const a = await newTicket('A')
    const b = await newTicket('B')
    await markRequiresEnv()
    await store.update((state) => {
      const ta = state.tickets.find((t) => t.id === a.id)!
      ta.status = 'blocked'
      ta.blockedFrom = 'todo'
      ta.env = {
        status: 'provisioning',
        requestedAt: clock.t - 16 * 60_000,
        requestedBy: 'host',
        retry: { attempts: 2, nextRetryAt: clock.t },
        db: { kind: 'command', name: dbNameFor(dbTemplate().db, { TICKET_NUMBER: a.number }) },
      }
      // 第二张票同样卡死：第一张不 reject 才能轮到它（旧实现整轮 scanEnv 在 a 上中断）。
      const tb = state.tickets.find((t) => t.id === b.id)!
      tb.env = {
        status: 'provisioning',
        requestedAt: clock.t - 16 * 60_000,
        requestedBy: 'host',
        retry: { attempts: 0, nextRetryAt: clock.t },
      }
    })
    const scan = await service.scanEnv()
    expect(scan.failed.sort()).toEqual([a.id, b.id].sort())
    const la = await leaseOf(a.id)
    expect(la?.retry).toMatchObject({ attempts: 3 })
    expect(la?.retry?.brokeAt).toBe(clock.t)
    expect((await ticketOf(a.id)).status).toBe('blocked')
    const failed = await inbox('env_failed')
    expect(failed.find((e) => e.ticketId === a.id)?.detail).toContain('已熔断')
  })

  it('H1：人工 blocked（非环境熔断）→ 显式 acquire 成功仍保持 blocked，不替用户解除', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.status = 'blocked'
      current.blockedFrom = 'executing'
    })
    const r = await service.acquireEnv(a.id, { actor: 'main' })
    expect(r.lease.status).toBe('active')
    const after = await ticketOf(a.id)
    expect(after.status).toBe('blocked')
    expect(after.blockedFrom).toBe('executing')
    const { state } = await service.read()
    expect(state.activities.some((x) => x.ticketId === a.id && x.text.includes('不自动解除'))).toBe(true)
    // A8 已覆盖：环境熔断造成的 blocked（blockedBy=env-circuit-break）显式成功后会回到 blockedFrom 并清掉标记。
  })

  it('H2：db.exists 命中后初始化失败 → 回滚不删复用的库（标 orphaned 留给下次清理）', async () => {
    await setTemplate(dbTemplate({ exists: 'probe-db ${DB_NAME}', drop: 'dropdb ${DB_NAME}', init: ['migrate-db ${DB_NAME}'] }))
    const a = await newTicket('A')
    rt.shellHook = (command) => {
      if (command.startsWith('probe-db')) return { code: 0, stdout: 'exists', stderr: '' }
      if (command.startsWith('migrate-db')) return { code: 1, stdout: '', stderr: 'migration exploded' }
      return undefined
    }
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(rt.shells.some((s) => s.startsWith('dropdb'))).toBe(false)
    expect(r.lease.db).toMatchObject({ orphaned: true, reused: true })
    const failed = await inbox('env_failed')
    expect(failed).toHaveLength(1)
  })

  it('H2：跨项目同名库（已释放但 orphaned）→ env_db_conflict，不静默复用别人的库', async () => {
    const template = { db: { kind: 'command' as const, namePattern: 'shared_db', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }
    await setTemplate(template)
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    rt.shellHook = (command) => command.startsWith('dropdb') ? { code: 1, stdout: '', stderr: 'pg down' } : undefined
    const released = await service.releaseEnv(a.id)
    expect(released.ok).toBe(false)
    expect((await leaseOf(a.id))?.db).toMatchObject({ orphaned: true })
    // 另一个项目也有 #N 票，默认库名同样会撞 shared_db。
    const projectB = await service.createProject({ name: 'P2', defaultWorkflowId: 't-env-retry' })
    await service.setProjectEnvTemplate(projectB.id, template)
    const b = await service.createTicket({ projectId: projectB.id, title: 'B' })
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === b.id)!
      current.worktree = { path: join(root, 'wt-b'), branch: 'alflow/t', base: 'main' }
    })
    await expect(service.acquireEnv(b.id)).rejects.toMatchObject({ code: 'env_db_conflict', status: 409 })
  })

  it('H3：已熔断租约 provisioning 超时 → brokeAt 保留，仍写带日志尾部的「已熔断」env_failed', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}' }))
    const a = await newTicket('A')
    await markRequiresEnv()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.status = 'blocked'
      current.blockedFrom = 'todo'
      current.blockedBy = 'env-circuit-break'
      current.env = {
        status: 'provisioning',
        requestedAt: clock.t - 16 * 60_000,
        requestedBy: 'host',
        retry: { attempts: 3, brokeAt: clock.t - 1000 },
        db: { kind: 'command', name: dbNameFor(dbTemplate().db, { TICKET_NUMBER: a.number }) },
      }
    })
    const scan = await service.scanEnv()
    expect(scan.failed).toEqual([a.id])
    const after = await leaseOf(a.id)
    expect(after?.retry?.brokeAt).toBe(clock.t - 1000)
    expect(after?.retry?.nextRetryAt).toBeUndefined()
    expect((await ticketOf(a.id)).status).toBe('blocked')
    const failed = await inbox('env_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.detail).toContain('已熔断')
  })

  it('H3：显式 acquire 的超时不计入自动退避 / 不熔断（重置 attempts=0）', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}' }))
    const a = await newTicket('A')
    await markRequiresEnv()
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.env = {
        status: 'provisioning',
        requestedAt: clock.t - 16 * 60_000,
        requestedBy: 'main',
        retry: { attempts: 2, nextRetryAt: clock.t },
        db: { kind: 'command', name: dbNameFor(dbTemplate().db, { TICKET_NUMBER: a.number }) },
      }
    })
    const scan = await service.scanEnv()
    expect(scan.failed).toEqual([a.id])
    const after = await leaseOf(a.id)
    expect(after?.status).toBe('failed')
    expect(after?.retry).toMatchObject({ attempts: 0 })
    expect(after?.retry?.nextRetryAt).toBeUndefined()
    expect(after?.retry?.brokeAt).toBeUndefined()
    expect((await ticketOf(a.id)).status).not.toBe('blocked')
    const failed = await inbox('env_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]!.detail).not.toContain('已熔断')
  })

  it('L2：建库命令失败不执行 dropdb（不再多一条删库失败 / 假 orphaned）', async () => {
    await setTemplate(dbTemplate({ drop: 'dropdb ${DB_NAME}' }))
    const a = await newTicket('A')
    hostFailCreatedb(rt, 'connection refused')
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(rt.shells.some((s) => s.startsWith('dropdb'))).toBe(false)
    expect(r.lease.db).toBeUndefined()
  })

  it('L3：建库失败摘要同样脱敏（密钥不进 lease.error / failure.summary / env_failed）', async () => {
    const secret = 'sk-live-summary-secret-123'
    await service.setEnvSecrets(projectId, { API_TOKEN: secret })
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    rt.shellHook = (command) => command.startsWith('createdb')
      ? { code: 1, stdout: '', stderr: `createdb failed API_TOKEN=${secret}` }
      : undefined
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.error).not.toContain(secret)
    expect(r.lease.failure?.summary ?? '').not.toContain(secret)
    expect(r.lease.failure?.summary ?? '').toContain('***')
    expect((await inbox('env_failed'))[0]!.detail).not.toContain(secret)
  })

  it('L4：env 熔断后 host deployPreview 直接返回既有结果，不再跑构建 / git', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.env = {
        status: 'failed',
        requestedAt: clock.t,
        retry: { attempts: 3, brokeAt: clock.t },
        preview: { runId: 'r-failed', branch: 'alflow/t', commit: 'deadbeef', startedAt: clock.t },
      }
      current.previewRuns = [{ id: 'r-failed', branch: 'alflow/t', commit: 'deadbeef', status: 'failed', startedAt: clock.t }]
    })
    const shells = rt.shells.length
    const r = await service.deployPreview(a.id, { actor: 'host' })
    expect(r.waiting).toBe(false)
    expect(r.reused).toBe(false)
    expect(r.run?.status).toBe('failed')
    expect(rt.shells.length).toBe(shells)
  })

})

describe('#58 R3 收件箱合并 / 历史折叠 / 持久化', () => {
  it('A11：99 条历史同票 env_failed 读取折叠为 1 条 count=99、createdAt 最早；markInboxRead 同 key 一起标', async () => {
    const a = await newTicket('A')
    await store.update((state) => {
      state.inbox = Array.from({ length: 99 }, (_, i) => ({
        id: `old-${i}`,
        type: 'env_failed' as const,
        ticketId: a.id,
        ticketNumber: a.number,
        actor: 'host',
        detail: `失败 ${i}`,
        createdAt: clock.t - (99 - i) * 60_000,
        read: i < 3,
        // #130：#58 的 env_failed 现为 main 队列的规范消息；历史同 fact 的重复记录读取时按 key 折叠。
        messageType: 'main.env_failed',
        recipient: 'main' as const,
        status: 'pending' as const,
        factKey: `ticket:${a.id}:env-failed`,
        revision: 1,
        updatedAt: clock.t,
      }))
    })
    const listed = await service.listInbox({ recipient: 'main', scope: 'pending', unreadOnly: false })
    expect(listed).toHaveLength(1)
    const one = listed[0]!
    expect(one.count).toBe(99)
    expect(one.createdAt).toBe(clock.t - 99 * 60_000)
    expect(one.detail).toBe('失败 98')
    expect(one.read).toBe(false)
    await service.markInboxRead([one.id])
    const { state } = await service.read()
    expect((state.inbox ?? []).every((e) => e.read === true)).toBe(true)
  })

  it('A10：dedupeKey/count/lastAt 过 sanitizeStore 仍在', async () => {
    await newTicket('A')
    const { state } = await service.read()
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify({
      ...state,
      inbox: [{
        id: 'e1',
        type: 'env_failed',
        ticketId: 't1',
        ticketNumber: 1,
        actor: 'host',
        detail: '失败',
        createdAt: 100,
        read: false,
        dedupeKey: 'env_failed:t1',
        count: 3,
        lastAt: 500,
      }],
    })))
    expect(sanitized.inbox?.[0]).toMatchObject({ dedupeKey: 'env_failed:t1', count: 3, lastAt: 500 })
    const sanitizedLease = sanitizeStore(JSON.parse(JSON.stringify({
      ...state,
      tickets: state.tickets.map((t, i) => i === 0 ? {
        ...t,
        env: {
          status: 'failed',
          requestedAt: 1,
          retry: { attempts: 2, nextRetryAt: 12345, lastError: 'boom' },
          failure: { category: 'template_command', step: '建库 x', logTail: 'tail', summary: 'boom' },
          db: { kind: 'command', name: 'x', orphaned: true },
        },
      } : t),
    })))
    expect(sanitizedLease.tickets[0]!.env?.retry).toMatchObject({ attempts: 2, nextRetryAt: 12345 })
    expect(sanitizedLease.tickets[0]!.env?.failure).toMatchObject({ category: 'template_command', step: '建库 x' })
    expect(sanitizedLease.tickets[0]!.env?.db?.orphaned).toBe(true)
  })

  it('workspace 收件箱只聚合 env 类型，agent_message 不受影响', async () => {
    const a = await newTicket('A')
    await store.update((state) => {
      state.inbox = [
        { id: 'env-a', type: 'env_ready', ticketId: a.id, ticketNumber: a.number, actor: 'host', detail: 'a', createdAt: 10, read: false, dedupeKey: `env_ready:${a.id}`, count: 2, lastAt: 20, messageType: 'log.env_ready', recipient: 'log' as const, status: 'resolved' as const, factKey: `ticket:${a.id}:env-ready`, revision: 1, updatedAt: 20 },
        { id: 'env-b', type: 'env_ready', ticketId: a.id, ticketNumber: a.number, actor: 'host', detail: 'b', createdAt: 20, read: false, dedupeKey: `env_ready:${a.id}`, count: 1, lastAt: 30, messageType: 'log.env_ready', recipient: 'log' as const, status: 'resolved' as const, factKey: `ticket:${a.id}:env-ready`, revision: 1, updatedAt: 30 },
        { id: 'msg', type: 'agent_message', ticketId: a.id, ticketNumber: a.number, actor: 'host', detail: 'm', createdAt: 30, read: false, title: '进展', kind: 'info', mergedCount: 2, messageType: 'user.review', recipient: 'user' as const, status: 'pending' as const, factKey: `ticket:${a.id}:review:current`, revision: 1, updatedAt: 30 },
      ]
    })
    const listed = await service.listInbox({ recipient: 'all', scope: 'all', unreadOnly: false })
    expect(listed).toHaveLength(2)
    expect(listed.find((e) => e.type === 'env_ready')).toMatchObject({ id: 'env-b', count: 3, createdAt: 10, lastAt: 30 })
    expect(listed.find((e) => e.type === 'agent_message')).toMatchObject({ id: 'msg', mergedCount: 2 })
  })
})

describe('#58 R4 失败分类 + 脱敏日志尾部', () => {
  it('A12：服务健康检查失败 → category=service_health、lease.error/env_failed 含标签与日志尾部、密钥脱敏', async () => {
    const secret = 'sk-live-0123456789'
    await service.setEnvSecrets(projectId, { API_TOKEN: secret })
    await setTemplate({
      portPool: { from: 8700, count: 2 },
      services: [{ name: 'web', start: 'run web --port ${PORT}', health: 'http://127.0.0.1:${PORT}/health', healthTimeoutSec: 1 }],
    })
    const a = await newTicket('A')
    const lines = Array.from({ length: 25 }, (_, i) => `log line ${i + 1}${i === 24 ? ` API_TOKEN=${secret}` : ''}`)
    rt.logTexts.set(join(root, 'env', a.id, 'service-web.log'), lines.join('\n'))
    rt.healthOk = false
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.failure?.category).toBe('service_health')
    expect(r.lease.error).toContain('服务健康检查失败')
    expect(r.lease.error).toContain('日志尾部')
    expect(r.lease.error).not.toContain(secret)
    const tail = r.lease.failure?.logTail ?? ''
    expect(tail.split('\n')).toHaveLength(20)
    expect(tail).toContain('log line 25')
    expect(tail).not.toContain('log line 5\n')
    const failed = (await inbox('env_failed'))[0]!
    expect(failed.detail).toContain('服务健康检查失败')
    expect(failed.detail).toContain('日志尾部（已脱敏）')
    expect(failed.detail).not.toContain(secret)
    expect(failed.detail).toContain('***')
    expect([...failed.detail].length).toBeLessThanOrEqual(1000)
  })

  it('A13：建库命令失败 → category=template_command、最后 20 行日志尾部、detail ≤1000 码点', async () => {
    await setTemplate(dbTemplate())
    const a = await newTicket('A')
    const output = Array.from({ length: 25 }, (_, i) => `db-error-${i + 1}`).join('\n')
    rt.shellHook = (command) => command.startsWith('createdb')
      ? { code: 1, stdout: '', stderr: output }
      : undefined
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.failure?.category).toBe('template_command')
    const tail = r.lease.failure?.logTail ?? ''
    expect(tail.split('\n')).toHaveLength(20)
    expect(tail).toContain('db-error-25')
    expect(tail).not.toContain('db-error-5')
    const failed = (await inbox('env_failed'))[0]!
    expect([...failed.detail].length).toBeLessThanOrEqual(1000)
    expect(failed.detail).toContain('模板命令失败')
    expect(failed.detail).toContain('日志尾部（已脱敏）')
  })
})
