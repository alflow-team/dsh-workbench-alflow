// M13 测试环境租约（01 §20）：端口号隔离 / 每票独立库 / MuMu 默认共享已注册实例（可选每票 clone）/ 真机与线上排队独占。
// 全部走注入的假 EnvRuntime：不碰真机、不起真进程、不连真库。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, type JsonStore } from '../src/store/json-store'
import { createSecretStore } from '../src/store/secrets'
import { WorkbenchService } from '../src/domain/service'
import { dbNameFor, parseEnvTemplate, renderTemplate } from '../src/env/template'
import { allocatePorts } from '../src/env/ports'
import { normalizeEnvLease } from '../src/env/lease'
import { queuePosition } from '../src/env/queue'
import { shellInvocation } from '../src/env/runtime'
import type { EnvLease, EnvTemplate, InboxEvent, Ticket, WorkflowDef } from '../src/domain/types'
import { FakeRuntime } from './helpers/fake-env-runtime'

const flow: WorkflowDef = {
  templateId: 't-env',
  name: 'env flow',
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

const APK = 'android/app/build/outputs/apk/debug/app-debug.apk'
const svcDef = (name: string) => ({ name, start: `run ${name} --port \${PORT}`, health: 'http://127.0.0.1:${PORT}/health' })

const baseTemplate = (over: Partial<EnvTemplate> = {}): EnvTemplate => ({
  portPool: { from: 8700, count: 4 },
  services: [svcDef('web')],
  ...over,
})

const mumuTemplate = (over: Partial<EnvTemplate> = {}): EnvTemplate => ({
  portPool: { from: 8700, count: 6 },
  services: [svcDef('api')],
  // 显式关闭共享：这组测试验证“每票 clone”的隔离模式；默认共享见下方新测试。
  device: { kind: 'mumu', baseIndex: 0, shared: false, packageName: 'com.example.app', apk: APK },
  ...over,
})

const realTemplate = (over: Partial<EnvTemplate> = {}): EnvTemplate => ({
  portPool: { from: 8700, count: 6 },
  services: [svcDef('api')],
  device: { kind: 'real' },
  ...over,
})

let root: string
let store: JsonStore
let service: WorkbenchService
let rt: FakeRuntime
let clock: { t: number }
let projectId: string

// 测试环境模板里的命令相对 worktree 执行，所以默认给票挂一个 worktree；
// 专门验证「没有 worktree」的用例用 newTicketNoWorktree。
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
const newTicketNoWorktree = (title: string): Promise<Ticket> => service.createTicket({ projectId, title })
const setTemplate = (template: unknown): Promise<unknown> => service.setProjectEnvTemplate(projectId, template)
/** P0-2：只有 requiresEnv / requiresPreview 的节点才被环境等待 / 失败闸门约束、才自动申请环境。 */
const markExecutingRequiresEnv = async (): Promise<void> => {
  await store.update((state) => {
    for (const t of state.tickets) {
      for (const step of t.workflowSteps) step.requiresEnv = true
    }
  })
}

async function withWorktree(ticketId: string): Promise<string> {
  const path = join(root, `wt-${ticketId.slice(0, 8)}`)
  await store.update((state) => {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) throw new Error('票不存在')
    ticket.worktree = { path, branch: 'alflow/t', base: 'main' }
  })
  return path
}

async function leaseOf(ticketId: string): Promise<EnvLease | undefined> {
  const { state } = await service.read()
  return state.tickets.find((t) => t.id === ticketId)?.env
}

async function inboxOf(type: InboxEvent['type']): Promise<InboxEvent[]> {
  const { state } = await service.read()
  return (state.inbox ?? []).filter((e) => e.type === type)
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-env-'))
  clock = { t: 1_800_000_000_000 }
  store = createStore(root)
  service = new WorkbenchService(store, () => clock.t)
  service.setPaths({ root })
  service.setSecretStore(createSecretStore(root))
  rt = new FakeRuntime(clock)
  service.setEnvRuntime(rt)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-env' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('模板：解析 / 渲染 / 校验', () => {
  it('Windows 环境命令走 cmd.exe，Unix 保持 /bin/sh', () => {
    expect(shellInvocation('npm run build', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '"npm run build"'],
    })
    expect(shellInvocation('npm run build', 'darwin')).toEqual({
      file: '/bin/sh',
      args: ['-c', 'npm run build'],
    })
  })

  it('renderTemplate 只替换认识的变量，shell 自己的 ${VAR} 原样保留', () => {
    expect(renderTemplate('PORT=${PORT} HOME=${HOME} DB=${DB_NAME} X=${UNKNOWN}', { PORT: 8701, DB_NAME: 'alflow_t3' })).toBe(
      'PORT=8701 HOME=${HOME} DB=alflow_t3 X=${UNKNOWN}',
    )
    expect(
      renderTemplate('${REPO_WORKTREE_EXAMPLE_WORKBENCH}/sync ${SHELL_VAR}', {
        REPO_WORKTREE_EXAMPLE_WORKBENCH: '/worktrees/wb',
      }),
    ).toBe('/worktrees/wb/sync ${SHELL_VAR}')
  })

  it('Windows 设备工具绝对路径可用；worktree 内相对路径仍拒绝盘符绝对路径', () => {
    const { template, errors } = parseEnvTemplate({
      device: {
        kind: 'mumu',
        adbPath: 'C:\\Android\\platform-tools\\adb.exe',
        mumuTool: 'C:\\Program Files\\Netease\\MuMuPlayer\\shell\\mumutool.exe',
        apk: 'C:\\Users\\mac\\outside.apk',
      },
    })
    expect(template.device?.adbPath).toBe('C:\\Android\\platform-tools\\adb.exe')
    expect(template.device?.mumuTool).toBe('C:\\Program Files\\Netease\\MuMuPlayer\\shell\\mumutool.exe')
    expect(template.device?.apk).toBeUndefined()
    expect(errors).toContain('device.apk 必须是 worktree 内的相对路径（不能绝对路径 / ..）。')
  })

  it('parseEnvTemplate 收集错误并丢掉非法字段', () => {
    const { template, errors } = parseEnvTemplate({
      portPool: { from: 80, count: 0 },
      services: [
        { name: 'bad name', start: 'x' },
        { name: 'web', start: '' },
        { name: 'ok', start: 'run', port: 70000 },
      ],
      db: { kind: 'mysql' },
      device: { kind: 'emulator' },
      online: { baseUrl: 'ftp://x' },
    })
    expect(errors.length).toBeGreaterThanOrEqual(6)
    expect(template.portPool).toBeUndefined()
    expect(template.services).toBeUndefined()
    expect(template.db).toBeUndefined()
    expect(template.device).toBeUndefined()
    expect(template.online?.baseUrl).toBeUndefined()
  })

  it('dbNameFor 清洗非法字符并截断到 63', () => {
    expect(dbNameFor({ kind: 'command', namePattern: 'alflow t${TICKET_NUMBER};drop' }, { TICKET_NUMBER: 7 })).toBe('alflow_t7_drop')
    expect(dbNameFor({ kind: 'command', namePattern: 'x'.repeat(80) }, {}).length).toBe(63)
  })

  it('setProjectEnvTemplate：非法 422，合法落盘并记活动，{} 清空', async () => {
    await expect(service.setProjectEnvTemplate(projectId, { portPool: { from: 1, count: 1 } })).rejects.toMatchObject({
      code: 'invalid_env_template',
      status: 422,
    })
    const project = await service.setProjectEnvTemplate(projectId, baseTemplate())
    expect(project.envTemplate?.services?.[0]?.name).toBe('web')
    const { state } = await service.read()
    expect(state.activities.some((a) => a.type === 'env' && a.projectId === projectId && a.text.includes('更新测试环境模板'))).toBe(true)
    const cleared = await service.setProjectEnvTemplate(projectId, {})
    expect(cleared.envTemplate).toBeUndefined()
  })
})

describe('端口号隔离', () => {
  it('allocatePorts：固定端口优先，池内按序取，taken / 被监听跳过', async () => {
    const r1 = await allocatePorts({
      pool: { from: 8700, count: 5 },
      services: [
        { name: 'a', start: 'x' },
        { name: 'b', start: 'x', port: 9001 },
      ],
      taken: new Set([8700]),
      isFree: async (port) => port !== 8701,
    })
    expect(r1).toEqual({ ok: true, ports: { b: 9001, a: 8702 } })

    const r2 = await allocatePorts({
      pool: { from: 8700, count: 1 },
      services: [
        { name: 'a', start: 'x' },
        { name: 'b', start: 'x' },
      ],
      taken: new Set(),
      isFree: async () => true,
    })
    expect(r2).toMatchObject({ ok: false, code: 'env_port_pool_exhausted' })

    const r3 = await allocatePorts({
      pool: { from: 8700, count: 5 },
      services: [{ name: 'a', start: 'x', port: 9001 }],
      taken: new Set([9001]),
      isFree: async () => true,
    })
    expect(r3).toMatchObject({ ok: false, code: 'env_port_busy' })
  })

  it('两票拿到不同端口，都落在池内', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    const ra = await service.acquireEnv(a.id)
    const rb = await service.acquireEnv(b.id)
    expect(ra.lease.status).toBe('active')
    expect(rb.lease.status).toBe('active')
    const pa = ra.lease.services?.[0]?.port
    const pb = rb.lease.services?.[0]?.port
    expect(pa).toBeDefined()
    expect(pb).toBeDefined()
    expect(pa).not.toBe(pb)
    expect([pa, pb].every((p) => (p ?? 0) >= 8700 && (p ?? 0) <= 8703)).toBe(true)
  })

  it('池子用完 → 422 env_port_pool_exhausted，不降级成随机端口', async () => {
    await setTemplate({ portPool: { from: 8700, count: 1 }, services: [svcDef('web'), svcDef('api')] })
    const a = await newTicket('A')
    await expect(service.acquireEnv(a.id)).rejects.toMatchObject({ code: 'env_port_pool_exhausted', status: 422 })
  })

  it('固定端口被别的票占用 / 被外部进程监听 → env_port_busy', async () => {
    await setTemplate({ portPool: { from: 8700, count: 4 }, services: [{ name: 'web', start: 'run', port: 9001, health: 'http://127.0.0.1:9001/health' }] })
    const a = await newTicket('A')
    const b = await newTicket('B')
    const c = await newTicket('C')
    await service.acquireEnv(a.id)
    await expect(service.acquireEnv(b.id)).rejects.toMatchObject({ code: 'env_port_busy' })
    await service.releaseEnv(a.id)
    rt.busyPorts.add(9001)
    await expect(service.acquireEnv(c.id)).rejects.toMatchObject({ code: 'env_port_busy' })
  })

  it('端口在预留前被别的票抢走 → 409 env_port_conflict', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    let fired = false
    rt.portFreeHook = async () => {
      if (fired) return
      fired = true
      await service.acquireEnv(b.id)
    }
    await expect(service.acquireEnv(a.id)).rejects.toMatchObject({ code: 'env_port_conflict', status: 409 })
  })
})

describe('任务级环境覆盖', () => {
  it('只替换任务指定的服务，端口池仍继承项目；其他任务继续使用项目模板', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    const changed = await service.setTicketEnvTemplate(a.id, {
      services: [{ name: 'mobile', start: 'run mobile --port ${PORT}', health: 'http://127.0.0.1:${PORT}/mobile' }],
    })
    expect(changed.envOverride?.portPool).toBeUndefined()
    expect(changed.envOverride?.services?.[0]?.name).toBe('mobile')

    const ra = await service.acquireEnv(a.id)
    expect(ra.lease.services?.[0]?.port).toBe(8700)
    expect(rt.spawns[0]?.command).toBe('run mobile --port 8700')
    await service.releaseEnv(a.id)

    const rb = await service.acquireEnv(b.id)
    expect(rb.lease.services?.[0]?.port).toBe(8700)
    expect(rt.spawns.at(-1)?.command).toBe('run web --port 8700')
  })

  it('持有环境时锁定任务模板；释放后可清空并回退项目模板', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.setTicketEnvTemplate(a.id, { services: [svcDef('mobile')] })
    await service.acquireEnv(a.id)
    await expect(service.setTicketEnvTemplate(a.id, {})).rejects.toMatchObject({
      code: 'env_template_locked',
      status: 409,
    })
    await service.releaseEnv(a.id)
    await service.setTicketEnvTemplate(a.id, {})
    expect((await service.read()).state.tickets.find((ticket) => ticket.id === a.id)?.envOverride).toBeUndefined()
  })

  it('#9 P3-2：任务级覆盖校验项目归属与归档；解析后为空的模板（如 { services: [] }）拒绝且不清空已有覆盖；显式 {} 才是清空', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.setTicketEnvTemplate(a.id, { services: [svcDef('mobile')] }, 'main')
    const otherProject = await service.createProject({ name: '别的项目' })
    await expect(service.setTicketEnvTemplate(a.id, { services: [svcDef('web')] }, 'main', { projectId: otherProject.id }))
      .rejects.toMatchObject({ code: 'ticket_project_mismatch', status: 422 })
    // R2-F7：{ services: [] } 解析后为空——既不是「继承」也不是「清空」，必须拒绝而不是静默清空整份覆盖。
    await expect(service.setTicketEnvTemplate(a.id, { services: [] }, 'main'))
      .rejects.toMatchObject({ code: 'empty_env_override', status: 422 })
    expect((await service.read()).state.tickets.find((ticket) => ticket.id === a.id)?.envOverride?.services?.[0]?.name).toBe('mobile')
    // 归档票不可写。
    await store.update((state) => {
      state.tickets.find((ticket) => ticket.id === a.id)!.archived = true
    })
    await expect(service.setTicketEnvTemplate(a.id, { services: [svcDef('web')] }, 'main'))
      .rejects.toMatchObject({ code: 'ticket_archived', status: 422 })
  })

  it('#9 P2-3：服务起不来时步骤详情带脱敏后的日志尾部（读取时脱敏），密钥值不进租约步骤；spawnShell 收到脱敏词表', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const secret = 'sk-live-0123456789'
    await createSecretStore(root).set(projectId, { API_TOKEN: secret })
    rt.logTexts.set(join(root, 'env', a.id, 'service-web.log'), `启动失败：API_TOKEN=${secret} 端口被占用`)
    rt.healthOk = false
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    const detail = (r.lease.steps ?? []).map((step) => step.detail ?? '').join('\n')
    expect(detail).toContain('服务日志尾部（已脱敏）')
    expect(detail).toContain('启动失败')
    expect(detail).toContain('***')
    expect(detail).not.toContain(secret)
    // 日志头写入前也要脱敏：spawnShell 拿到的是本票注入子进程 env 的密钥值。
    expect(rt.spawns.at(-1)?.redact).toContain(secret)
  })

  it('任务模板可引用关联仓库 worktree 路径，并通过 ALFLOW_* 环境变量传给服务', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const nestedWorktree = join(root, 'associated-workbench')
    await store.update((state) => {
      const project = state.projects.find((item) => item.id === projectId)
      if (project) {
        project.repositories = [{ id: 'repo-wb', name: 'example-workbench', relativePath: 'example-workbench' }]
      }
      const ticket = state.tickets.find((item) => item.id === a.id)
      if (ticket) {
        ticket.repositoryWorktrees = {
          'repo-wb': { path: nestedWorktree, branch: 'alflow/t-1', base: 'main' },
        }
      }
    })
    await service.setTicketEnvTemplate(a.id, {
      services: [
        {
          name: 'sync',
          start: 'run ${REPO_WORKTREE_EXAMPLE_WORKBENCH}/sync --port ${PORT}',
          health: 'http://127.0.0.1:${PORT}/',
        },
      ],
    })
    await service.acquireEnv(a.id)
    expect(rt.spawns.at(-1)?.command).toBe(`run ${nestedWorktree}/sync --port 8700`)
    expect(rt.spawns.at(-1)?.env?.ALFLOW_REPO_WORKTREE_EXAMPLE_WORKBENCH).toBe(nestedWorktree)
  })
})

describe('每票独立库', () => {
  it('command：建库 + init + 释放删库；两票库名不同；服务进程拿到 ALFLOW_DB_NAME / ALFLOW_PORT_*', async () => {
    await setTemplate({
      portPool: { from: 8700, count: 4 },
      services: [{ name: 'web', start: 'run --port ${PORT} --db ${DB_NAME}', health: 'http://127.0.0.1:${PORT}/health' }],
      db: {
        kind: 'command',
        namePattern: 'alflow_t${TICKET_NUMBER}',
        create: 'createdb ${DB_NAME}',
        init: ['migrate ${DB_NAME}'],
        drop: 'dropdb ${DB_NAME}',
        dsnPattern: 'postgres://localhost:5432/${DB_NAME}',
      },
    })
    const a = await newTicket('A')
    const b = await newTicket('B')
    const ra = await service.acquireEnv(a.id)
    const rb = await service.acquireEnv(b.id)
    expect(ra.lease.db).toEqual({ kind: 'command', name: `alflow_t${a.number}`, dsn: `postgres://localhost:5432/alflow_t${a.number}` })
    expect(rb.lease.db?.name).toBe(`alflow_t${b.number}`)
    expect(rt.shells).toEqual([`createdb alflow_t${a.number}`, `migrate alflow_t${a.number}`, `createdb alflow_t${b.number}`, `migrate alflow_t${b.number}`])
    const env = rt.spawns[0]?.env ?? {}
    expect(env.ALFLOW_DB_NAME).toBe(`alflow_t${a.number}`)
    expect(env.ALFLOW_PORT_WEB).toBe(String(ra.lease.services?.[0]?.port))
    await service.releaseEnv(a.id)
    expect(rt.shells).toContain(`dropdb alflow_t${a.number}`)
    expect(rt.shells).not.toContain(`dropdb alflow_t${b.number}`)
  })

  it('sqlite：建文件 + 释放删文件；没有 worktree 时失败并记 env_failed', async () => {
    await setTemplate({ db: { kind: 'sqlite', pathPattern: '.alflow-env/t${TICKET_NUMBER}.db' } })
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    const ra = await service.acquireEnv(a.id)
    const dbPath = join(wt, `.alflow-env/t${a.number}.db`)
    expect(ra.lease.status).toBe('active')
    expect(ra.lease.db?.path).toBe(dbPath)
    expect(rt.files.has(dbPath)).toBe(true)
    await service.releaseEnv(a.id)
    expect(rt.files.has(dbPath)).toBe(false)

    const b = await newTicketNoWorktree('B')
    const rb = await service.acquireEnv(b.id)
    expect(rb.lease.status).toBe('failed')
    expect(rb.lease.error).toMatch(/worktree/)
    expect((await inboxOf('env_failed')).map((e) => e.ticketId)).toEqual([b.id])
  })

  it('command：没有 worktree 时拒绝开通，不在宿主 cwd 里执行建库命令', async () => {
    await setTemplate({
      db: { kind: 'command', namePattern: 'alflow_t${TICKET_NUMBER}', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' },
    })
    const a = await newTicketNoWorktree('A')
    await expect(service.acquireEnv(a.id)).rejects.toMatchObject({ code: 'worktree_missing', status: 422 })
    expect(rt.shells).toEqual([])
    expect((await leaseOf(a.id))?.status).toBeUndefined()
    expect((await inboxOf('env_failed')).length).toBe(0)
  })

  it('库名撞车 → 409 env_db_conflict', async () => {
    await setTemplate({ db: { kind: 'command', namePattern: 'shared_db', create: 'createdb ${DB_NAME}' } })
    const a = await newTicket('A')
    const b = await newTicket('B')
    await service.acquireEnv(a.id)
    await expect(service.acquireEnv(b.id)).rejects.toMatchObject({ code: 'env_db_conflict', status: 409 })
  })
})

describe('MuMu：每票 clone 一个实例', () => {
  it('两票各 clone 一个实例（index / adb 端口不同），reverse + 装 APK；基线实例 0 不动', async () => {
    await setTemplate(mumuTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    const wtA = await withWorktree(a.id)
    const wtB = await withWorktree(b.id)
    rt.files.add(join(wtA, APK))
    rt.files.add(join(wtB, APK))
    const ra = await service.acquireEnv(a.id)
    const rb = await service.acquireEnv(b.id)
    expect(ra.lease.status).toBe('active')
    expect(ra.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 1, serial: '127.0.0.1:16416', adbPort: 16416 })
    expect(rb.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 2, serial: '127.0.0.1:16448', adbPort: 16448 })
    expect(rt.cloned).toEqual([1, 2])
    expect(rt.reversed).toEqual([`127.0.0.1:16416 tcp:${ra.lease.services?.[0]?.port}`, `127.0.0.1:16448 tcp:${rb.lease.services?.[0]?.port}`])
    expect(rt.installed).toEqual([`127.0.0.1:16416 ${join(wtA, APK)}`, `127.0.0.1:16448 ${join(wtB, APK)}`])
    // 基线实例从头到尾不被 open / close / delete
    expect(rt.opened).not.toContain(0)
    expect(rt.closed).not.toContain(0)
    expect(rt.deleted).not.toContain(0)
  })

  it('释放：停服务 → reverse --remove → close + delete 自己的实例 → 删库；别的票的实例不动', async () => {
    await setTemplate(mumuTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }))
    const a = await newTicket('A')
    const b = await newTicket('B')
    const wtA = await withWorktree(a.id)
    const wtB = await withWorktree(b.id)
    rt.files.add(join(wtA, APK))
    rt.files.add(join(wtB, APK))
    const ra = await service.acquireEnv(a.id)
    await service.acquireEnv(b.id)
    const pidA = rt.spawns[0]?.pid
    const rel = await service.releaseEnv(a.id)
    expect(rel.ok).toBe(true)
    expect(rt.killed).toEqual([pidA])
    expect(rt.reversed).toContain(`remove 127.0.0.1:16416 tcp:${ra.lease.services?.[0]?.port}`)
    expect(rt.closed).toEqual([1])
    expect(rt.deleted).toEqual([1])
    expect(rt.shells).toContain(`dropdb alflow_t${a.number}`)
    expect(rt.instances.get(2)).toBe('running')
  })

  it('clone 失败 → failed + env_failed，不留半成品', async () => {
    await setTemplate(mumuTemplate())
    const a = await newTicket('A')
    await markExecutingRequiresEnv()
    rt.failExec.push('mumutool clone')
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.error).toMatch(/clone/)
    expect(r.lease.device).toBeUndefined()
    expect(rt.deleted).toEqual([])
    expect(rt.spawns).toEqual([])
    expect((await inboxOf('env_failed')).length).toBe(1)
    const failedState = (await service.read()).state
    const failed = failedState.tickets.find((ticket) => ticket.id === a.id)
    expect(failed?.waitReason).toBe('waiting_env')
    const activityCount = failedState.activities.filter((activity) => activity.ticketId === a.id).length

    // failed 环境不能被周期扫描清掉 waiting_env，否则 worker 会无限重试并
    // 反复写活动、waitReason、updatedAt，制造同步噪声和假冲突。
    await service.scanEnv()
    await service.scanEnv()
    const afterScanState = (await service.read()).state
    const afterScans = afterScanState.tickets.find((ticket) => ticket.id === a.id)
    expect(afterScans?.waitReason).toBe('waiting_env')
    expect(afterScanState.activities.filter((activity) => activity.ticketId === a.id).length).toBe(activityCount)
    expect((await leaseOf(a.id))?.status).toBe('failed')

    // 用户/agent 可以显式重试；底层问题仍在时继续停在 waiting_env，不会转回自动循环。
    const retried = await service.acquireEnv(a.id)
    expect(retried.lease.status).toBe('failed')
    expect((await service.read()).state.tickets.find((ticket) => ticket.id === a.id)?.waitReason).toBe('waiting_env')
  })

  it('L7：env_failed 收件箱按票去重——同票再次开通失败只重开原提醒（置未读、更新原因），不新增；别的票各一条', async () => {
    await setTemplate(mumuTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    rt.failExec.push('mumutool clone')
    expect((await service.acquireEnv(a.id)).lease.status).toBe('failed')
    const first = await inboxOf('env_failed')
    expect(first.map((e) => e.ticketId)).toEqual([a.id])
    await service.markInboxRead([first[0]!.id])
    expect((await inboxOf('env_failed'))[0]!.read).toBe(true)
    // 用户已读后又一次开通失败（#30 父任务集成预览每 5 分钟自动重试）：重开同一条，不写第二条。
    expect((await service.acquireEnv(a.id)).lease.status).toBe('failed')
    const reopened = await inboxOf('env_failed')
    expect(reopened).toHaveLength(1)
    expect(reopened[0]!.id).toBe(first[0]!.id)
    expect(reopened[0]!.read).toBe(false)
    expect(reopened[0]!.detail).toMatch(/clone/)
    // 另一张票失败 → 自己一条，不串票。
    expect((await service.acquireEnv(b.id)).lease.status).toBe('failed')
    expect((await inboxOf('env_failed')).map((e) => e.ticketId)).toEqual([a.id, b.id])
  })

  it('adb connect 前两次失败、第三次成功也认（MuMu 报 running 后端口要几秒才接受连接）', async () => {
    await setTemplate(mumuTemplate({ device: { kind: 'mumu', baseIndex: 0, shared: false } }))
    const a = await newTicket('A')
    let attempts = 0
    rt.execHook = (line) => {
      if (!line.includes('adb connect')) return undefined
      attempts += 1
      return attempts <= 2 ? { code: 1, stdout: 'failed to connect to 127.0.0.1:16416', stderr: '' } : undefined
    }
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('active')
    expect(attempts).toBe(3)
    expect(r.lease.device?.serial).toBe('127.0.0.1:16416')
  })

  it('adb 一直连不上 → failed + 回滚（删 clone / 删库）', async () => {
    await setTemplate(mumuTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }))
    const a = await newTicket('A')
    rt.failExec.push('adb connect')
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.error).toMatch(/没连上/)
    expect(rt.deleted).toEqual([1])
    expect(rt.shells.some((s) => s.startsWith('dropdb'))).toBe(true)
  })

  it('模板配了设备就能按票切换：mumu 模板要真机 / 真机模板要 MuMu', async () => {
    await setTemplate(mumuTemplate({ device: { kind: 'mumu', baseIndex: 0, shared: false } }))
    const a = await newTicket('A')
    const b = await newTicket('B')
    const ra = await service.acquireEnv(a.id, { device: 'real' })
    expect(ra.lease.status).toBe('active')
    expect(ra.lease.device).toMatchObject({ kind: 'real', serial: 'FEC0219A18013970' })
    const rb = await service.acquireEnv(b.id, { device: 'mumu' })
    expect(rb.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 1 })

    await setTemplate(realTemplate())
    const c = await newTicket('C')
    const rc = await service.acquireEnv(c.id, { device: 'mumu' })
    expect(rc.lease.device?.kind).toBe('mumu')
  })
})

describe('MuMu：默认共享已注册实例', () => {
  it('两票共享实例 0（不 clone）；reverse + 装 APK；释放不关闭/删除实例', async () => {
    await setTemplate(mumuTemplate({ device: { kind: 'mumu', baseIndex: 0, packageName: 'com.example.app', apk: APK } }))
    const a = await newTicket('A')
    const b = await newTicket('B')
    const wtA = await withWorktree(a.id)
    const wtB = await withWorktree(b.id)
    rt.files.add(join(wtA, APK))
    rt.files.add(join(wtB, APK))
    const ra = await service.acquireEnv(a.id)
    const rb = await service.acquireEnv(b.id)
    expect(ra.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 0, serial: '127.0.0.1:16384', adbPort: 16384, shared: true })
    expect(rb.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 0, serial: '127.0.0.1:16384', adbPort: 16384, shared: true })
    expect(rt.cloned).toEqual([])
    expect(rt.opened).toContain(0)
    expect(rt.reversed).toEqual([
      `127.0.0.1:16384 tcp:${ra.lease.services?.[0]?.port}`,
      `127.0.0.1:16384 tcp:${rb.lease.services?.[0]?.port}`,
    ])
    expect(rt.installed).toEqual([`127.0.0.1:16384 ${join(wtA, APK)}`, `127.0.0.1:16384 ${join(wtB, APK)}`])
    await service.releaseEnv(a.id)
    expect(rt.deleted).toEqual([])
    expect(rt.closed).toEqual([])
    expect(rt.instances.get(0)).toBe('running')
  })

  it('实例本来就开着时 open 报“已在运行”（不代表被占用）→ 仍然成功', async () => {
    await setTemplate(mumuTemplate({ device: { kind: 'mumu', baseIndex: 0, packageName: 'com.example.app' } }))
    const a = await newTicket('A')
    let firstOpen = true
    rt.execHook = (line) => {
      if (line === 'mumutool open 0' && firstOpen) {
        firstOpen = false
        rt.instances.set(0, 'running')
        return { code: 1, stdout: '', stderr: 'already running' }
      }
      return undefined
    }
    const ra = await service.acquireEnv(a.id)
    expect(ra.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 0, shared: true })
    expect(ra.lease.error).toBeUndefined()
  })
})

describe('AVD：Android 官方模拟器', () => {
  it('模板只写 deviceId：从设备表解析 MuMu 实例', async () => {
    const record = await service.registerDevice({ kind: 'mumu', instanceIndex: 0, label: 'mumu-0' })
    await setTemplate({ portPool: { from: 8700, count: 6 }, services: [svcDef('api')], device: { deviceId: record.id } })
    const a = await newTicket('A')
    const r = await service.acquireEnv(a.id)
    expect(r.lease.device).toMatchObject({ kind: 'mumu', instanceIndex: 0 })
  })

  it('启动 AVD → 等 adb 就绪 → reverse + 装 APK；shared=false 释放时关闭', async () => {
    await setTemplate({
      portPool: { from: 8700, count: 6 },
      services: [svcDef('api')],
      device: { kind: 'avd', avdName: 'Pixel_7_API_34', shared: false, packageName: 'com.example.app', apk: APK },
    })
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    rt.files.add(join(wt, APK))
    rt.spawnHook = (command) => {
      if (command.includes('emulator')) rt.devices.push({ serial: 'emulator-5554', state: 'device', usb: false })
    }
    const r = await service.acquireEnv(a.id)
    expect(r.lease.device).toMatchObject({ kind: 'avd', avdName: 'Pixel_7_API_34', serial: 'emulator-5554' })
    expect(rt.installed).toContain(`emulator-5554 ${join(wt, APK)}`)
    expect(rt.reversed).toContain(`emulator-5554 tcp:${r.lease.services?.[0]?.port}`)
    await service.releaseEnv(a.id)
    expect(rt.killed.length).toBeGreaterThan(0)
  })
})

describe('iOS 模拟器', () => {
  it('boot → install .app → launch bundle；不需要 reverse；shared=true 释放时保留', async () => {
    const app = 'ios/build/Build/Products/Debug-iphonesimulator/App.app'
    await setTemplate({
      portPool: { from: 8700, count: 6 },
      services: [svcDef('api')],
      device: { kind: 'ios-simulator', udid: 'SIM-UDID', shared: true, appPath: app, bundleId: 'com.example.app' },
    })
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    rt.files.add(join(wt, app))
    rt.bootedUdid = 'SIM-UDID'
    const r = await service.acquireEnv(a.id)
    expect(r.lease.device).toMatchObject({ kind: 'ios-simulator', udid: 'SIM-UDID', shared: true })
    expect(r.lease.device?.reversePorts).toBeUndefined()
    expect(rt.execs.some((x) => x.includes('simctl install SIM-UDID'))).toBe(true)
    expect(rt.execs.some((x) => x.includes('simctl launch SIM-UDID com.example.app'))).toBe(true)
    await service.releaseEnv(a.id)
    expect(rt.execs.some((x) => x.includes('simctl shutdown'))).toBe(false)
  })
})

describe('真机：排队独占', () => {
  it('用户确认后设备表按 serial 去重，重复扫描不产生重复真机', async () => {
    await setTemplate(realTemplate())
    rt.devices = [{ serial: 'FEC0219A18013970', state: 'device', usb: true }]
    await service.registerDevice({ kind: 'real', serial: 'FEC0219A18013970', shared: true })
    await service.scanEnv()
    await service.scanEnv()
    const devices = await service.listDevices()
    expect(devices.filter((d) => d.serial === 'FEC0219A18013970')).toHaveLength(1)
  })

  it('A 占用 → B 排队（不占端口不建库）→ A 释放 → scanEnv 放行 B + env_ready', async () => {
    await setTemplate(realTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }))
    const a = await newTicket('A')
    const b = await newTicket('B')
    const ra = await service.acquireEnv(a.id)
    expect(ra.lease.device).toMatchObject({ kind: 'real', serial: 'FEC0219A18013970' })

    const shellsBefore = rt.shells.length
    const execsBefore = rt.execs.length
    const rb = await service.acquireEnv(b.id)
    expect(rb.waiting).toBe(true)
    expect(rb.lease.status).toBe('waiting')
    expect(rb.queue).toEqual([{ resource: 'real-device', position: 1 }])
    expect(rb.lease.services).toBeUndefined()
    expect(rb.lease.db).toBeUndefined()
    // 排队期间不占端口、不建库、不碰设备
    expect(rt.shells.length).toBe(shellsBefore)
    expect(rt.execs.length).toBe(execsBefore)

    const rel = await service.releaseEnv(a.id)
    expect(rel.ok).toBe(true)
    // 真机只清 reverse，不装不卸 App（Owner 登录态不能动）
    expect(rt.installed).toEqual([])
    expect(rel.steps.some((s) => s.name === '真机不卸载 App')).toBe(true)

    const scan = await service.scanEnv()
    expect(scan.promoted).toEqual([b.id])
    const lb = await leaseOf(b.id)
    expect(lb?.status).toBe('active')
    expect(lb?.device?.serial).toBe('FEC0219A18013970')
    expect((await inboxOf('env_ready')).map((e) => e.ticketId)).toEqual([b.id])
  })

  it('FIFO：两张排队，放行最早申请的那张，另一张继续等', async () => {
    await setTemplate(realTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    const c = await newTicket('C')
    await service.acquireEnv(a.id)
    clock.t += 1000
    await service.acquireEnv(b.id)
    clock.t += 1000
    const rc = await service.acquireEnv(c.id)
    expect(rc.queue?.[0]?.position).toBe(2)
    await service.releaseEnv(a.id)
    const scan = await service.scanEnv()
    expect(scan.promoted).toEqual([b.id])
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === c.id)?.env?.status).toBe('waiting')
    expect(queuePosition(state.tickets, c.id, 'real-device')).toBe(1)
  })

  it('没有在线真机 → 等待；连上后只给候选，用户确认登记后 scanEnv 放行', async () => {
    await setTemplate(realTemplate())
    rt.devices = []
    const a = await newTicket('A')
    const r = await service.acquireEnv(a.id)
    expect(r.waiting).toBe(true)
    expect(r.lease.status).toBe('waiting')
    expect(r.queue).toEqual([{ resource: 'real-device', position: 1 }])
    expect((await service.envStatus({ ticketId: a.id })).devices).toEqual([])

    // 自动检测不会静默改设备表。
    rt.devices = [{ serial: 'FEC0219A18013970', state: 'device', usb: true }]
    const discovered = await service.discoverDevices()
    expect(discovered.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'real', serial: 'FEC0219A18013970', online: true }),
    ]))
    expect((await service.listDevices())).toEqual([])

    await service.registerDevice({ kind: 'real', serial: 'FEC0219A18013970', shared: true })
    const scan = await service.scanEnv()
    expect(scan.promoted).toEqual([a.id])
    expect((await leaseOf(a.id))?.status).toBe('active')
    expect((await service.envStatus({ ticketId: a.id })).devices).toMatchObject([{ serial: 'FEC0219A18013970', online: true }])
  })

  it('自动发现真机、MuMu、AVD、iOS 模拟器，但都必须由用户确认后才登记', async () => {
    rt.devices = [
      { serial: 'FEC0219A18013970', state: 'device', usb: true },
      { serial: 'emulator-5554', state: 'device', usb: false },
    ]
    rt.instances.set(0, 'running')
    rt.bootedUdid = 'SIM-UDID-1'

    const discovered = await service.discoverDevices()
    expect(new Set(discovered.candidates.map((item) => item.kind))).toEqual(
      new Set(['real', 'mumu', 'avd', 'ios-simulator']),
    )
    expect(discovered.devices).toEqual([])

    const real = discovered.candidates.find((item) => item.kind === 'real')!
    await service.registerDevice({
      kind: real.kind,
      ...(real.label ? { label: real.label } : {}),
      ...(real.serial ? { serial: real.serial } : {}),
      shared: true,
    })
    const confirmed = await service.discoverDevices()
    expect(confirmed.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'real', serial: 'FEC0219A18013970', online: true }),
    ]))
    expect(confirmed.candidates.find((item) => item.kind === 'real' && item.serial === 'FEC0219A18013970'))
      .toMatchObject({ registeredDeviceId: expect.any(String) })
  })

  it('项目 android/local.properties 指定的非默认 Android SDK 也能发现真机', async () => {
    const repoPath = join(root, 'repo-with-custom-sdk')
    const sdkDir = join(root, 'custom-android-sdk')
    const adb = join(sdkDir, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')
    await mkdir(join(repoPath, 'android'), { recursive: true })
    await mkdir(join(sdkDir, 'platform-tools'), { recursive: true })
    await writeFile(adb, '')
    await writeFile(join(repoPath, 'android', 'local.properties'), `sdk.dir=${sdkDir.replaceAll('\\', '\\\\')}\n`)
    await service.updateProject({ id: projectId, repoPath })

    const discovered = await service.discoverDevices(projectId)
    expect(discovered.diagnostics).toEqual([])
    expect(rt.execFiles).toContain(adb)
    expect(discovered.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'real', serial: 'FEC0219A18013970', online: true }),
    ]))
  })

  it('注册表只登记真机：MuMu 的 127.0.0.1:port 不登记，Wi-Fi ADB 真机确认后登记', async () => {
    await setTemplate(realTemplate())
    rt.devices = [
      { serial: '127.0.0.1:16384', state: 'device', usb: false },
      { serial: '192.168.1.5:5555', state: 'device', usb: false },
    ]
    const a = await newTicket('A')
    const r = await service.acquireEnv(a.id)
    expect(r.lease.device?.serial).toBe('192.168.1.5:5555')
    await service.registerDevice({ kind: 'real', serial: '192.168.1.5:5555', shared: true })
    expect((await service.envStatus({ ticketId: a.id })).devices.map((d) => d.serial)).toEqual(['192.168.1.5:5555'])
  })
})

describe('线上环境：排队独占', () => {
  it('持有 → 排队 → 释放 → 放行；持有者记 name / baseUrl / heldAt', async () => {
    await setTemplate({ online: { name: 'staging', baseUrl: 'https://staging.example.com' } })
    const a = await newTicket('A')
    const b = await newTicket('B')
    const ra = await service.acquireEnv(a.id, { online: true })
    expect(ra.lease.status).toBe('active')
    expect(ra.lease.online).toMatchObject({ name: 'staging', baseUrl: 'https://staging.example.com' })
    expect(ra.lease.online?.heldAt).toBe(clock.t)
    const rb = await service.acquireEnv(b.id, { online: true })
    expect(rb.waiting).toBe(true)
    expect(rb.queue).toEqual([{ resource: 'online', position: 1 }])
    await service.releaseEnv(a.id)
    const scan = await service.scanEnv()
    expect(scan.promoted).toEqual([b.id])
    expect((await leaseOf(b.id))?.online?.name).toBe('staging')
    expect((await inboxOf('env_ready')).length).toBe(1)
  })

  it('模板没配 online / 设备不匹配 / 没配模板 → 422', async () => {
    const a = await newTicket('A')
    await expect(service.acquireEnv(a.id)).rejects.toMatchObject({ code: 'env_template_missing', status: 422 })
    await setTemplate(baseTemplate())
    await expect(service.acquireEnv(a.id, { online: true })).rejects.toMatchObject({ code: 'env_online_not_configured', status: 422 })
    await expect(service.acquireEnv(a.id, { device: 'mumu' })).rejects.toMatchObject({ code: 'env_device_not_configured', status: 422 })
  })
})

describe('回收与提醒（scanEnv）', () => {
  it('停止服务后端口仍被监听时，释放步骤失败而不是假报成功', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const acquired = await service.acquireEnv(a.id)
    rt.busyPorts.add(acquired.lease.services![0]!.port)
    const released = await service.releaseEnv(a.id)
    expect(released.ok).toBe(false)
    expect(released.error).toContain('仍被进程监听')
    expect(released.steps.find((step) => step.name.startsWith('停服务'))?.ok).toBe(false)
  })

  it('终态 / 归档 → 自动释放，原因写进活动', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    await service.acquireEnv(a.id)
    await service.acquireEnv(b.id)
    await service.moveTicket({ ticketId: a.id, to: 'done', actor: 'user', skipRemaining: true, skipReason: '测试' })
    await service.setTicketArchived(b.id, true)
    const scan = await service.scanEnv()
    expect(scan.released.sort()).toEqual([a.id, b.id].sort())
    expect((await leaseOf(a.id))?.status).toBe('released')
    expect((await leaseOf(b.id))?.status).toBe('released')
    const { state } = await service.read()
    expect(state.activities.some((x) => x.type === 'env' && x.text.includes('任务已 done'))).toBe(true)
    expect(state.activities.some((x) => x.type === 'env' && x.text.includes('任务已归档'))).toBe(true)
  })

  it('空闲 24 小时回收；keep=true 跳过，取消 keep 后回收', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    await service.setEnvKeep(a.id, true)
    clock.t += 25 * 60 * 60_000
    expect((await service.scanEnv()).released).toEqual([])
    expect((await leaseOf(a.id))?.status).toBe('active')
    await service.setEnvKeep(a.id, false)
    expect((await service.scanEnv()).released).toEqual([a.id])
  })

  it('有活动就刷新 lastActiveAt：空闲回收不会误杀正在干活的票', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    clock.t += 23 * 60 * 60_000
    await service.comment(a.id, '还在干活', 'main')
    clock.t += 2 * 60 * 60_000
    expect((await service.scanEnv()).released).toEqual([])
    expect((await leaseOf(a.id))?.status).toBe('active')
  })

  it('provisioning 卡 15 分钟 → 判失败 + env_failed + 拆掉已建资源', async () => {
    await setTemplate(baseTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }))
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    // 手工把租约打回 provisioning（模拟开通中途进程挂了）
    await store.update((state) => {
      const ticket = state.tickets.find((t) => t.id === a.id)
      if (!ticket?.env) throw new Error('没有租约')
      ticket.env = {
        ...ticket.env,
        status: 'provisioning',
        requestedAt: clock.t - 16 * 60_000,
        services: [{ name: 'web', port: 8700, pid: 9999 }],
        db: { kind: 'command', name: `alflow_t${a.number}` },
      }
    })
    const scan = await service.scanEnv()
    expect(scan.failed).toEqual([a.id])
    const lease = await leaseOf(a.id)
    expect(lease?.status).toBe('failed')
    expect(lease?.error).toMatch(/15 分钟/)
    expect(rt.killed).toContain(9999)
    expect(rt.shells.some((s) => s.startsWith('dropdb'))).toBe(true)
    expect((await inboxOf('env_failed')).length).toBe(1)
  })

  it('持有者 30 分钟无活动 + 有人排队 → user_action_required，且去重', async () => {
    await setTemplate(realTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    await service.acquireEnv(a.id)
    await service.acquireEnv(b.id)
    clock.t += 31 * 60_000
    const scan = await service.scanEnv()
    expect(scan.events.map((e) => e.type)).toEqual(['user_action_required'])
    expect(scan.events[0]?.detail).toMatch(new RegExp(`真机被 #${a.number} 占用`))
    expect((await service.scanEnv()).events).toEqual([])
    expect((await inboxOf('user_action_required')).length).toBe(1)
  })
})

describe('幂等与失败回滚', () => {
  it('acquire 幂等：已有 active 直接返回，不再开通一次', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const r1 = await service.acquireEnv(a.id)
    const shells = rt.shells.length
    const spawns = rt.spawns.length
    const r2 = await service.acquireEnv(a.id)
    expect(r2.waiting).toBe(false)
    expect(r2.lease.status).toBe('active')
    expect(r2.lease.services?.[0]?.port).toBe(r1.lease.services?.[0]?.port)
    expect(rt.spawns.length).toBe(spawns)
    expect(rt.shells.length).toBe(shells)
  })

  it('并发两次 acquire 只开通一次（锁内复查已有租约）', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const [r1, r2] = await Promise.all([service.acquireEnv(a.id), service.acquireEnv(a.id)])
    expect(r1.lease.services?.[0]?.port).toBe(r2.lease.services?.[0]?.port)
    expect(rt.spawns.length).toBe(1)
    expect((await leaseOf(a.id))?.status).toBe('active')
  })

  it('已有 active 租约时幂等返回，即使 worktree 后来没了', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    const r1 = await service.acquireEnv(a.id)
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.worktree = undefined
    })
    const r2 = await service.acquireEnv(a.id)
    expect(r2.lease.status).toBe('active')
    expect(r2.lease.services?.[0]?.port).toBe(r1.lease.services?.[0]?.port)
    expect(rt.spawns.length).toBe(1)
  })

  it('release 幂等：第二次 released=false；没有租约也 ok', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    expect(await service.releaseEnv(a.id)).toMatchObject({ released: false, ok: true })
    await service.acquireEnv(a.id)
    expect((await service.releaseEnv(a.id)).released).toBe(true)
    expect((await service.releaseEnv(a.id)).released).toBe(false)
  })

  it('释放租约后清掉 waiting_env，避免看板一直显示「等待环境」', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.waitReason = 'waiting_env'
    })
    await service.releaseEnv(a.id)
    expect((await service.read()).state.tickets.find((t) => t.id === a.id)?.waitReason).toBeUndefined()
  })

  it('scanEnv 修复历史遗留的 waiting_env（env 已 released）', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === a.id)!
      current.waitReason = 'waiting_env'
      if (current.env) current.env.status = 'released'
    })
    await service.scanEnv()
    expect((await service.read()).state.tickets.find((t) => t.id === a.id)?.waitReason).toBeUndefined()
  })

  it('服务起不来 → 回滚（停进程 / 删 clone / 删库）+ failed + env_failed', async () => {
    await setTemplate(mumuTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', drop: 'dropdb ${DB_NAME}' } }))
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    rt.files.add(join(wt, APK))
    rt.healthOk = false
    const r = await service.acquireEnv(a.id)
    expect(r.lease.status).toBe('failed')
    expect(r.lease.services).toBeUndefined()
    expect(r.lease.device).toBeUndefined()
    expect(r.lease.db).toBeUndefined()
    // 等健康失败时 pid 不能丢：回滚必须把它停掉
    expect(rt.killed).toEqual([rt.spawns[0]?.pid])
    expect(rt.deleted).toEqual([1])
    expect(rt.shells.some((s) => s.startsWith('dropdb'))).toBe(true)
    expect((await inboxOf('env_failed')).length).toBe(1)
  })

  it('真机持有者开通失败 → 占位让出，排队的票能直接申请', async () => {
    await setTemplate(realTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    rt.healthOk = false
    const ra = await service.acquireEnv(a.id)
    expect(ra.lease.status).toBe('failed')
    rt.healthOk = true
    const rb = await service.acquireEnv(b.id)
    expect(rb.waiting).toBe(false)
    expect(rb.lease.status).toBe('active')
    expect(rb.lease.device?.serial).toBe('FEC0219A18013970')
  })

  it('删票前先释放环境', async () => {
    await setTemplate(mumuTemplate())
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    rt.files.add(join(wt, APK))
    await service.acquireEnv(a.id)
    await service.deleteTicket(a.id)
    expect(rt.deleted).toEqual([1])
    expect(rt.killed.length).toBe(1)
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === a.id)).toBeUndefined()
  })
})

describe('派发注入', () => {
  it('派发时自动申请测试环境（requiresEnv 节点，不用点按钮）：prompt 提示正在分配，异步完成后租约 active', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await markExecutingRequiresEnv()
    await withWorktree(a.id)
    const d = await service.dispatch({ ticketId: a.id, nodeId: 'executing', orchestratorSessionId: 's-main' })
    expect(d.launch.prompt).toContain('正在按项目模板自动分配')
    await new Promise((r) => setTimeout(r, 80))
    const { state } = await service.read()
    const lease = state.tickets.find((t) => t.id === a.id)?.env
    expect(lease?.status).toBe('active')
    expect(lease?.services?.[0]?.port).toBe(8700)
    // 再派发不会重复申请（已 active 幂等）。
    await service.dispatch({ ticketId: a.id, nodeId: 'executing', orchestratorSessionId: 's-main', force: true })
    await new Promise((r) => setTimeout(r, 30))
    expect(rt.spawns.length).toBe(1)
  })

  it('派发时没有 worktree：不自动申请测试环境，prompt 说明原因，不产生失败租约', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicketNoWorktree('A')
    await markExecutingRequiresEnv()
    const d = await service.dispatch({ ticketId: a.id, nodeId: 'executing', orchestratorSessionId: 's-main' })
    expect(d.launch.prompt).toContain('还没有 worktree')
    expect(d.launch.prompt).not.toContain('正在按项目模板自动分配')
    await new Promise((r) => setTimeout(r, 50))
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === a.id)?.env).toBeUndefined()
    expect(rt.spawns.length).toBe(0)
    expect((await inboxOf('env_failed')).length).toBe(0)
  })

  it('dispatch 的 context.env 带端口 / 库 / 设备，launch 提示不许另起服务；不含 secret 值', async () => {
    await service.setEnvSecrets(projectId, { DB_PASSWORD: 'p@ssw0rd' })
    await setTemplate(mumuTemplate({ db: { kind: 'command', create: 'createdb ${DB_NAME}', dsnPattern: 'postgres://localhost/${DB_NAME}' } }))
    const a = await newTicket('A')
    const wt = await withWorktree(a.id)
    rt.files.add(join(wt, APK))
    const ra = await service.acquireEnv(a.id)
    expect(rt.spawns[0]?.env?.DB_PASSWORD).toBe('p@ssw0rd')
    const { task, launch } = await service.dispatch({ ticketId: a.id, nodeId: 'executing', orchestratorSessionId: 's-main' })
    expect(task.context.env?.services?.[0]?.port).toBe(ra.lease.services?.[0]?.port)
    expect(task.context.env?.db?.name).toBe(`alflow_t${a.number}`)
    expect(task.context.env?.device?.serial).toBe('127.0.0.1:16416')
    expect(task.context.env?.worktree).toBe(wt)
    expect(task.context.envKeys).toEqual(['DB_PASSWORD'])
    expect(JSON.stringify(task)).not.toContain('p@ssw0rd')
    expect(launch.prompt).toContain('测试环境（已按任务分配')
    expect(launch.prompt).toContain('不要自己另起服务或换端口')
    expect(launch.prompt).toContain('adb 一律加 -s 127.0.0.1:16416')
  })

  it('没有环境时不注入 env，prompt 里也没有环境段', async () => {
    const a = await newTicket('A')
    const { task, launch } = await service.dispatch({ ticketId: a.id, nodeId: 'executing' })
    expect(task.context.env).toBeUndefined()
    expect(launch.prompt).not.toContain('测试环境（已按任务分配')
  })
})

describe('存储收敛与状态总览', () => {
  it('模板 / 租约落盘再读回来一致；坏数据被丢掉', async () => {
    await setTemplate(baseTemplate())
    const a = await newTicket('A')
    await service.acquireEnv(a.id)
    const { state } = await createStore(root).read()
    expect(state.projects.find((p) => p.id === projectId)?.envTemplate?.services?.[0]?.name).toBe('web')
    const ticket = state.tickets.find((t) => t.id === a.id)
    expect(ticket?.env?.status).toBe('active')
    expect(ticket?.env?.services?.[0]?.port).toBe(8700)

    expect(normalizeEnvLease({ status: 'bogus', requestedAt: 1 })).toBeUndefined()
    expect(normalizeEnvLease({ status: 'active' })).toBeUndefined()
    const cleaned = normalizeEnvLease({
      status: 'active',
      requestedAt: 1,
      services: [{ name: 'web', port: 'x' }, { name: 'api', port: 8701 }],
      device: { kind: 'mumu', serial: '' },
      queue: [{ resource: 'gpu', requestedAt: 1 }],
    })
    expect(cleaned?.services).toEqual([{ name: 'api', port: 8701 }])
    expect(cleaned?.device).toBeUndefined()
    expect(cleaned?.queue).toBeUndefined()
    expect(parseEnvTemplate({ services: [{ name: 'web', start: 'run', port: 99999 }] }).template.services).toBeUndefined()
  })

  it('envStatus：端口池占用 / 独占持有者 / 排队 / 各票租约', async () => {
    await setTemplate(realTemplate())
    const a = await newTicket('A')
    const b = await newTicket('B')
    await service.acquireEnv(a.id)
    await service.acquireEnv(b.id)
    const status = await service.envStatus({ projectId })
    expect(status.pool).toEqual({ from: 8700, count: 6, used: [8700] })
    expect(status.exclusive['real-device'].holder?.ticketId).toBe(a.id)
    expect(status.exclusive['real-device'].waiters.map((w) => w.ticketId)).toEqual([b.id])
    expect(status.exclusive.online.holder).toBeUndefined()
    expect(status.leases.map((l) => [l.number, l.status])).toEqual([
      [a.number, 'active'],
      [b.number, 'waiting'],
    ])
    const one = await service.envStatus({ ticketId: a.id })
    expect(one.lease?.device?.serial).toBe('FEC0219A18013970')
  })
})
