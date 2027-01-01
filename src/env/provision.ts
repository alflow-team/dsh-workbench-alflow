// M13 开通 / 拆除：按「库 → 设备 → 线上 → 服务」顺序开通，按「服务 → 设备 → 库」逆序拆除。
// 每一步都记 EnvStep；失败时 best-effort 回滚已建资源，绝不把半成品留在机器上。
import { join } from 'node:path'
import type {
  EnvDbLease,
  EnvDeviceDef,
  EnvDeviceLease,
  EnvFailureCategory,
  EnvFailureInfo,
  EnvLease,
  EnvServiceLease,
  EnvStep,
  EnvTemplate,
} from '../domain/types'
import { redactSecretValues, type EnvRuntime } from './runtime'
import { envTemplateNeedsWorktree, renderTemplate, type TemplateVars } from './template'
import {
  adbConnect,
  adbDevices,
  adbDisconnect,
  adbInstall,
  adbReverse,
  adbReverseRemove,
  adbWaitDevice,
  defaultAdbPath,
  defaultMumuTool,
  isRealAdbDevice,
  mumuClone,
  mumuClose,
  mumuDelete,
  mumuInfo,
  mumuOpen,
  waitMumuRunning,
} from './mumu'
import { avdLogFile, avdStart, avdWaitReady, defaultEmulatorPath, freeAvdPort } from './avd'
import { defaultSimctlPath, simctlBoot, simctlInstall, simctlLaunch, simctlShutdown, simctlWaitBooted } from './ios'

export interface ProvisionInput {
  runtime: EnvRuntime
  /** 数据目录：服务日志落在 <root>/env/<ticketId>/。 */
  root: string
  ticketId: string
  template: EnvTemplate
  /** 基础变量：TICKET_NUMBER / TICKET_ID / PROJECT_ID / WORKTREE。 */
  vars: TemplateVars
  /** 预留阶段分好的端口（服务名 → 端口）。 */
  ports: Record<string, number>
  dbName: string
  worktreePath?: string
  secrets: Record<string, string>
  baseEnv?: NodeJS.ProcessEnv
  /** #150 D13：注入服务的 ALFLOW_PREVIEW_BASE_PATH（accountId 为空时缺省 = 不注入）。 */
  previewBasePath?: string
  device?: EnvDeviceDef
  online?: { name: string; baseUrl?: string }
  /** #58：上次释放 / 回滚没删掉的同票库；开通前先尝试删除（best-effort）。 */
  orphanedDb?: EnvDbLease
}

export interface ProvisionResult {
  ok: boolean
  steps: EnvStep[]
  services: EnvServiceLease[]
  db?: EnvDbLease
  device?: EnvDeviceLease
  online?: { name: string; baseUrl?: string; heldAt: number }
  error?: string
  /** #58：结构化失败诊断（成功时不存在）。 */
  failure?: EnvFailureInfo
}

export interface TeardownInput {
  runtime: EnvRuntime
  root: string
  ticketId: string
  template?: EnvTemplate
  vars: TemplateVars
  worktreePath?: string
  secrets: Record<string, string>
  baseEnv?: NodeJS.ProcessEnv
  lease: EnvLease
  device?: EnvDeviceDef
}

export interface TeardownResult {
  ok: boolean
  steps: EnvStep[]
  error?: string
}

/** #58：按失败 step 名归类（PRD R4）。默认归为资源不可用。 */
export function classifyEnvFailureStep(name: string): EnvFailureCategory {
  if (name.startsWith('启动服务 ')) return 'service_health'
  if (
    name.startsWith('建库') ||
    name.startsWith('初始化库') ||
    name.startsWith('clone') ||
    name.startsWith('启动 AVD') ||
    name.startsWith('安装') ||
    (name.startsWith('启动 ') && !name.startsWith('启动服务 ') && !name.startsWith('启动 iOS 模拟器'))
  ) return 'template_command'
  return 'resource'
}

/**
 * #58：日志尾部统一格式——脱敏后按行取最后 20 行，单行 ≤300 字，总长 ≤2000 字。
 * 先脱敏再截断，避免密钥被截成半段仍泄漏。
 */
export function redactedLogTail(text: string | undefined, secrets: readonly string[]): string | undefined {
  if (!text?.trim()) return undefined
  const redacted = redactSecretValues(text, secrets).replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (!redacted.trim()) return undefined
  const lines = redacted.split('\n').slice(-20).map((line) => [...line].slice(0, 300).join(''))
  let tail = lines.join('\n')
  const chars = [...tail]
  if (chars.length > 2000) tail = chars.slice(-2000).join('')
  return tail || undefined
}

class Steps {
  readonly list: EnvStep[] = []
  /** #58：第一次失败步骤的结构化诊断（回滚步骤的失败不覆盖）。 */
  failure?: EnvFailureInfo
  constructor(
    private readonly rt: EnvRuntime,
    /** #58 B1 复审 L3：所有步骤明细统一脱敏（device / online / 模板命令的 stderr 也会落盘、上云）。 */
    private readonly secrets: readonly string[] = [],
  ) {}
  add(name: string, ok: boolean, detail?: string): void {
    const clipped = detail ? redactSecretValues(detail, this.secrets).slice(0, 2000) : undefined
    this.list.push({ at: this.rt.now(), name, ok, ...(clipped ? { detail: clipped } : {}) })
    if (!ok && !this.failure) {
      this.failure = {
        category: classifyEnvFailureStep(name),
        step: name,
        ...(clipped ? { summary: clipped.slice(0, 1000) } : {}),
      }
    }
  }
  async attempt(name: string, fn: () => Promise<string | void>): Promise<boolean> {
    try {
      const detail = await fn()
      this.add(name, true, typeof detail === 'string' ? detail : undefined)
      return true
    } catch (error) {
      this.add(name, false, error instanceof Error ? error.message : String(error))
      return false
    }
  }
}

function envFor(
  input: { vars: TemplateVars; secrets: Record<string, string>; baseEnv?: NodeJS.ProcessEnv; worktreePath?: string; ports?: Record<string, number>; dbName?: string },
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...(input.baseEnv ?? {}), ...input.secrets, ...extra }
  if (input.vars.TICKET_NUMBER !== undefined) out.ALFLOW_TICKET_NUMBER = String(input.vars.TICKET_NUMBER)
  if (input.vars.TICKET_ID) out.ALFLOW_TICKET_ID = String(input.vars.TICKET_ID)
  if (input.vars.PROJECT_ID) out.ALFLOW_PROJECT_ID = String(input.vars.PROJECT_ID)
  for (const [name, value] of Object.entries(input.vars)) {
    if (value !== undefined && name.startsWith('REPO_WORKTREE_')) out[`ALFLOW_${name}`] = String(value)
  }
  if (input.worktreePath) out.ALFLOW_WORKTREE = input.worktreePath
  if (input.dbName) out.ALFLOW_DB_NAME = input.dbName
  for (const [name, port] of Object.entries(input.ports ?? {})) out[`ALFLOW_PORT_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] = String(port)
  return out
}

/**
 * #9 P2-3：读服务日志尾部并对已知密钥值脱敏（读取时脱敏——子进程 env 带项目密钥，
 * 任何回显 env 的报错都可能进日志；日志文件本身由 runtime 收紧到 0600 / 目录 0700）。
 * #58：改为按行取最后 20 行（单行 300、总长 2000）。
 */
async function readRedactedLogTail(rt: EnvRuntime, logFile: string, secrets: readonly string[]): Promise<string | undefined> {
  const text = await rt.readText?.(logFile, 64_000).catch(() => undefined)
  return redactedLogTail(text, secrets)
}

async function waitHealthy(
  rt: EnvRuntime,
  input: { healthUrl?: string; port: number; timeoutSec: number },
): Promise<void> {
  const deadline = rt.now() + input.timeoutSec * 1000
  let last = '等待中'
  while (rt.now() < deadline) {
    if (input.healthUrl) {
      if (await rt.httpOk(input.healthUrl)) return
      last = `健康检查 ${input.healthUrl} 未通过`
    } else if (!(await rt.portFree(input.port))) {
      return
    } else {
      last = `端口 ${input.port} 还没人监听`
    }
    await rt.sleep(1000)
  }
  throw new Error(`${input.timeoutSec}s 内服务没有就绪（${last}）。`)
}

/** 开通：库 → 设备 → 线上 → 服务。任一步失败即回滚已建资源并返回 ok=false。 */
export async function provisionEnv(input: ProvisionInput): Promise<ProvisionResult> {
  const { runtime: rt, template } = input
  const secretValues = Object.values(input.secrets ?? {})
  const steps = new Steps(rt, secretValues)
  const result: ProvisionResult = {
    ok: false,
    steps: steps.list,
    services: [],
    get failure() {
      return steps.failure
    },
  }
  const vars: TemplateVars = { ...input.vars, DB_NAME: input.dbName }
  const deviceDef = input.device ?? template.device
  const adb = deviceDef?.adbPath ?? defaultAdbPath()
  const mumuTool = deviceDef?.mumuTool ?? defaultMumuTool()

  // 命令 / 文件都相对 worktree 执行。没有 worktree 时绝不能退回宿主进程的 cwd
  // （那里没有项目的 .env，命令会以“./.env: No such file or directory”失败）。
  if (envTemplateNeedsWorktree(template) && !input.worktreePath) {
    const detail = '任务还没有 worktree：建库 / 起服务需要在 worktree 里执行。先准备 worktree 再申请测试环境。'
    steps.add('检查 worktree', false, detail)
    result.error = detail
    return result
  }

  // #58 R1-b：上次释放 / 回滚没删掉的同票库，开通前先清理（best-effort，失败不阻断）。
  if (template.db && input.orphanedDb && input.orphanedDb.name === input.dbName) {
    const cleanupSteps = new Steps(rt, secretValues)
    await dropDb(input, { ...input.orphanedDb, orphaned: true }, cleanupSteps)
    steps.list.push(...cleanupSteps.list)
  }

  // 1) 库：每票独立库
  if (template.db) {
    const dbDef = template.db
    const lease: EnvDbLease = { kind: dbDef.kind, name: input.dbName }
    if (dbDef.dsnPattern) lease.dsn = renderTemplate(dbDef.dsnPattern, vars)
    if (dbDef.kind === 'command') {
      let exists = false
      if (dbDef.exists) {
        const existsCmd = renderTemplate(dbDef.exists, vars)
        try {
          const probe = await rt.shell(existsCmd, { cwd: input.worktreePath, env: envFor(input), timeoutMs: 300_000 })
          exists = probe.code === 0
        } catch {
          exists = false
        }
      }
      const create = renderTemplate(dbDef.create ?? '', vars)
      if (exists) {
        // #58 B1 复审 H2：复用的库不是这次建的，回滚时不能删。
        lease.reused = true
        steps.add(`建库 ${input.dbName}`, true, '已存在，复用')
        result.db = lease
      } else {
        let r: { code: number; stdout: string; stderr: string } | undefined
        let thrown: string | undefined
        try {
          r = await rt.shell(create, { cwd: input.worktreePath, env: envFor(input), timeoutMs: 300_000 })
        } catch (error) {
          thrown = error instanceof Error ? error.message : String(error)
        }
        if (r?.code === 0) {
          steps.add(`建库 ${input.dbName}`, true, create.slice(0, 200))
          result.db = lease
        } else if (r && /already exists/i.test(`${r.stderr}\n${r.stdout}`)) {
          lease.reused = true
          steps.add(`建库 ${input.dbName}`, true, '已存在（create 报 already exists，按幂等处理）')
          result.db = lease
        } else {
          const firstLine = ((r?.stderr || r?.stdout) ?? '').trim().split('\n')[0] ?? ''
          const summary = redactSecretValues(thrown ?? `建库命令退出码 ${r?.code ?? '?'}：${firstLine}`, secretValues).slice(0, 1000)
          const logTail = thrown ? undefined : redactedLogTail([r?.stdout ?? '', r?.stderr ?? ''].filter((part) => part.trim()).join('\n'), secretValues)
          const detail = `${summary}${logTail ? `\n日志尾部（已脱敏）：\n${logTail}` : ''}`.slice(0, 2000)
          steps.add(`建库 ${input.dbName}`, false, detail)
          if (steps.failure) {
            steps.failure.summary = summary
            if (logTail) steps.failure.logTail = logTail
          }
          // #58 B1 复审 L2：建库命令本身失败，没有建出库，不做 drop（PG 不可达时 drop 也必然失败，只会多一条 orphaned 假记录）。
          result.error = detail
          return result
        }
      }
    } else {
      const rel = renderTemplate(dbDef.pathPattern ?? '.alflow-env/t${TICKET_NUMBER}.db', vars)
      if (!input.worktreePath) {
        steps.add(`建库 ${input.dbName}`, false, 'sqlite 独立库要落在 worktree 里，先准备 worktree。')
        result.error = 'sqlite 独立库需要 worktree。'
        return result
      }
      const path = join(input.worktreePath, rel)
      const sqliteExisted = await rt.exists(path).catch(() => false)
      const ok = await steps.attempt(`建库 ${path}`, async () => {
        await rt.mkdir(path.replace(/\/[^/]*$/, ''))
        await rt.touch(path)
        return rel
      })
      if (!ok) {
        const detail = steps.list.at(-1)?.detail ?? '建库失败'
        result.error = detail
        return result
      }
      lease.path = path
      if (sqliteExisted) lease.reused = true
      result.db = lease
    }
    for (const [i, command] of (dbDef.init ?? []).entries()) {
      const rendered = renderTemplate(command, vars)
      let initSummary: string | undefined
      let initTail: string | undefined
      const ok = await steps.attempt(`初始化库 #${i + 1}`, async () => {
        const r = await rt.shell(rendered, { cwd: input.worktreePath, env: envFor(input), timeoutMs: 600_000 })
        if (r.code !== 0) {
          initSummary = redactSecretValues(
            `初始化命令退出码 ${r.code}：${(r.stderr || r.stdout).trim().split('\n')[0] ?? ''}`,
            secretValues,
          ).slice(0, 1000)
          initTail = redactedLogTail([r.stdout, r.stderr].filter((part) => part.trim()).join('\n'), secretValues)
          throw new Error(`${initSummary}${initTail ? `\n日志尾部（已脱敏）：\n${initTail}` : ''}`)
        }
        return rendered.slice(0, 200)
      })
      if (!ok) {
        // 失败原因要在回滚前取：回滚会往 steps 里追加步骤，最后一条会变成回滚自己的记录。
        const detail = steps.list.at(-1)?.detail ?? '库初始化失败'
        if (steps.failure) {
          if (initSummary) steps.failure.summary = initSummary
          if (initTail) steps.failure.logTail = initTail
        }
        await rollback(input, result, steps)
        result.error = detail
        return result
      }
    }
  }

  // 2) 设备：MuMu 默认复用已注册实例（不 clone）；真机排队独占（只 reverse，不装不卸 App）
  if (input.device) {
    const ports = Object.values(input.ports)
    const wantReverse = deviceDef?.reverse !== false
    if (input.device.kind === 'mumu') {
      const baseIndex = input.device.baseIndex ?? deviceDef?.baseIndex ?? 0
      const shared = deviceDef?.shared !== false
      let index: number | undefined
      let serial = ''
      let adbPort: number | undefined
      if (shared) {
        // 共享模式：直接用 baseIndex 对应的已注册实例，不 clone、不删除。
        // 实例 running 只代表 VM 已开机，不代表被任务占用；占用关系只看租约表。
        index = baseIndex
        let info = await mumuInfo(rt, mumuTool, index)
        if (info?.state === 'running' && info.adbPort) {
          adbPort = info.adbPort
          steps.add(`复用已注册 MuMu 实例 ${index}`, true, `state=running adb_port=${adbPort}`)
        } else {
          const opened = await steps.attempt(info?.state === 'running' ? `等待 MuMu 实例 ${index} 就绪` : `打开 MuMu 实例 ${index}`, async () => {
            if (info?.state !== 'running') {
              await mumuOpen(rt, mumuTool, index!).catch(async (error) => {
                // 实例可能本来就开着（不代表有任务占用），以最终状态为准。
                const again = await mumuInfo(rt, mumuTool, index!)
                if (again?.state !== 'running') throw error
              })
            }
            info = await waitMumuRunning(rt, mumuTool, index!)
            adbPort = info.adbPort
            return `adb_port=${info.adbPort}`
          })
          if (!opened) {
            const detail = steps.list.at(-1)?.detail ?? 'MuMu 实例没有就绪'
            await rollback(input, result, steps)
            result.error = detail
            return result
          }
        }
      } else {
        // 隔离模式：每票 clone 一个实例，释放时删除。
        const cloned = await steps.attempt(`clone MuMu 实例 ${baseIndex}`, async () => {
          const info = await mumuClone(rt, mumuTool, baseIndex)
          index = info.index
          return `新实例 index=${info.index}`
        })
        if (!cloned) {
          const detail = steps.list.at(-1)?.detail ?? 'clone 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
        const opened = await steps.attempt(`打开 MuMu 实例 ${index}`, async () => {
          await mumuOpen(rt, mumuTool, index!)
          const info = await waitMumuRunning(rt, mumuTool, index!)
          adbPort = info.adbPort
          return `adb_port=${info.adbPort}`
        })
        if (!opened) {
          const detail = steps.list.at(-1)?.detail ?? 'MuMu 实例没有就绪'
          await safeDeleteMumu(rt, mumuTool, index, steps)
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      const connected = await steps.attempt(`adb connect 127.0.0.1:${adbPort}`, async () => {
        serial = await adbConnect(rt, adb, adbPort!)
        await adbWaitDevice(rt, adb, serial)
        return serial
      })
      if (!connected) {
        const detail = steps.list.at(-1)?.detail ?? 'adb 连接失败'
        if (!shared) await safeDeleteMumu(rt, mumuTool, index, steps)
        await rollback(input, result, steps)
        result.error = detail
        return result
      }
      const device: EnvDeviceLease = { kind: 'mumu', serial, adbPort, instanceIndex: index, ...(shared ? { shared: true } : {}) }
      if (deviceDef?.packageName) device.packageName = deviceDef.packageName
      result.device = device
      if (wantReverse && ports.length) {
        const ok = await steps.attempt(`adb reverse ${ports.join(', ')}`, async () => {
          for (const port of ports) await adbReverse(rt, adb, serial, port)
          device.reversePorts = ports
          return `reverse ${ports.join(', ')}`
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? 'adb reverse 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      if (deviceDef?.apk) {
        if (!input.worktreePath) {
          steps.add('安装 APK', false, 'APK 路径相对 worktree，先准备 worktree。')
          await rollback(input, result, steps)
          result.error = '安装 APK 需要 worktree。'
          return result
        }
        const rel = renderTemplate(deviceDef.apk, vars)
        const apkPath = join(input.worktreePath, rel)
        const ok = await steps.attempt(`安装 ${rel}`, async () => {
          if (!(await rt.exists(apkPath))) throw new Error(`APK 不存在：${apkPath}`)
          await adbInstall(rt, adb, serial, apkPath)
          device.apk = rel
          return rel
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? '安装 APK 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
    } else if (input.device.kind === 'avd') {
      const avdName = deviceDef?.avdName
      if (!avdName) {
        steps.add('启动 AVD', false, 'device.avdName 没配。')
        result.error = 'AVD 名称（device.avdName）没配。'
        return result
      }
      const emulator = deviceDef?.emulatorPath ?? defaultEmulatorPath()
      const shared = deviceDef?.shared !== false
      const port = deviceDef?.adbPort ?? (await freeAvdPort(rt))
      const serial = `emulator-${port}`
      let pid: number | undefined
      let running = false
      if (shared) {
        const devices = await adbDevices(rt, adb)
        running = devices.some((d) => d.serial === serial && d.state === 'device')
      }
      if (running) {
        steps.add(`复用已运行的 AVD ${avdName}`, true, serial)
      } else {
        const started = await steps.attempt(`启动 AVD ${avdName}`, async () => {
          pid = await avdStart(rt, emulator, avdName, port, avdLogFile(input.root, input.ticketId, port), !shared)
          return `pid=${pid} port=${port}`
        })
        if (!started) {
          const detail = steps.list.at(-1)?.detail ?? 'AVD 启动失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      const ready = await steps.attempt(`等待 AVD ${avdName} 就绪`, async () => {
        await avdWaitReady(rt, adb, serial)
        return serial
      })
      if (!ready) {
        const detail = steps.list.at(-1)?.detail ?? 'AVD 没有就绪'
        if (pid !== undefined && !shared) await rt.kill(pid).catch(() => undefined)
        await rollback(input, result, steps)
        result.error = detail
        return result
      }
      const device: EnvDeviceLease = { kind: 'avd', serial, avdName, emulatorPort: port, ...(shared ? { shared: true } : {}), ...(pid !== undefined ? { pid } : {}) }
      if (deviceDef?.packageName) device.packageName = deviceDef.packageName
      result.device = device
      if (wantReverse && ports.length) {
        const ok = await steps.attempt(`adb reverse ${ports.join(', ')}`, async () => {
          for (const p of ports) await adbReverse(rt, adb, serial, p)
          device.reversePorts = ports
          return `reverse ${ports.join(', ')}`
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? 'adb reverse 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      if (deviceDef?.apk) {
        if (!input.worktreePath) {
          steps.add('安装 APK', false, 'APK 路径相对 worktree，先准备 worktree。')
          await rollback(input, result, steps)
          result.error = '安装 APK 需要 worktree。'
          return result
        }
        const rel = renderTemplate(deviceDef.apk, vars)
        const apkPath = join(input.worktreePath, rel)
        const ok = await steps.attempt(`安装 ${rel}`, async () => {
          if (!(await rt.exists(apkPath))) throw new Error(`APK 不存在：${apkPath}`)
          await adbInstall(rt, adb, serial, apkPath)
          device.apk = rel
          return rel
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? '安装 APK 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
    } else if (input.device.kind === 'ios-simulator') {
      const udid = deviceDef?.udid
      if (!udid) {
        steps.add('启动 iOS 模拟器', false, 'device.udid 没配。')
        result.error = 'iOS 模拟器 UDID（device.udid）没配。'
        return result
      }
      const simctlPath = deviceDef?.simctlPath ?? defaultSimctlPath()
      const shared = deviceDef?.shared !== false
      const booted = await steps.attempt(`启动 iOS 模拟器 ${udid}`, async () => {
        await simctlBoot(rt, simctlPath, udid)
        await simctlWaitBooted(rt, simctlPath, udid)
        return udid
      })
      if (!booted) {
        const detail = steps.list.at(-1)?.detail ?? 'iOS 模拟器没有启动'
        await rollback(input, result, steps)
        result.error = detail
        return result
      }
      const device: EnvDeviceLease = { kind: 'ios-simulator', udid, ...(shared ? { shared: true } : {}) }
      if (deviceDef?.bundleId) device.bundleId = deviceDef.bundleId
      result.device = device
      if (deviceDef?.appPath) {
        if (!input.worktreePath) {
          steps.add('安装 iOS App', false, 'App 路径相对 worktree，先准备 worktree。')
          await rollback(input, result, steps)
          result.error = '安装 iOS App 需要 worktree。'
          return result
        }
        const rel = renderTemplate(deviceDef.appPath, vars)
        const appPath = join(input.worktreePath, rel)
        const ok = await steps.attempt(`安装 ${rel}`, async () => {
          if (!(await rt.exists(appPath))) throw new Error(`App 不存在：${appPath}`)
          await simctlInstall(rt, simctlPath, udid, appPath)
          device.appPath = rel
          return rel
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? '安装 iOS App 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      if (deviceDef?.bundleId) {
        const ok = await steps.attempt(`启动 ${deviceDef.bundleId}`, async () => {
          await simctlLaunch(rt, simctlPath, udid, deviceDef.bundleId!)
          return deviceDef.bundleId!
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? '启动 iOS App 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
    } else {
      const wanted = input.device.serial ?? deviceDef?.serial
      const found = await steps.attempt('占用真机', async () => {
        const devices = (await adbDevices(rt, adb)).filter(isRealAdbDevice)
        const pick = wanted ? devices.find((d) => d.serial === wanted) : devices.find((d) => d.usb) ?? devices[0]
        if (!pick) throw new Error(wanted ? `真机 ${wanted} 不在线。` : '没有在线的真机（adb devices 为空）。')
        result.device = { kind: 'real', serial: pick.serial }
        if (deviceDef?.packageName) result.device.packageName = deviceDef.packageName
        return pick.serial
      })
      if (!found) {
        const detail = steps.list.at(-1)?.detail ?? '没有可用的真机'
        await rollback(input, result, steps)
        result.error = detail
        return result
      }
      const serial = result.device!.serial!
      if (wantReverse && ports.length) {
        const ok = await steps.attempt(`adb reverse ${ports.join(', ')}`, async () => {
          for (const port of ports) await adbReverse(rt, adb, serial, port)
          result.device!.reversePorts = ports
          return `reverse ${ports.join(', ')}`
        })
        if (!ok) {
          const detail = steps.list.at(-1)?.detail ?? 'adb reverse 失败'
          await rollback(input, result, steps)
          result.error = detail
          return result
        }
      }
      steps.add('真机不装不卸 App', true, '只做 reverse；避免动 Owner 的登录态。')
    }
  }

  // 3) 线上：只是持有（排队独占在领域层判断），这里记下 baseUrl
  if (input.online) {
    result.online = { name: input.online.name, ...(input.online.baseUrl ? { baseUrl: input.online.baseUrl } : {}), heldAt: rt.now() }
    steps.add(`持有线上环境 ${input.online.name}`, true, input.online.baseUrl)
  }

  // 4) 服务：起进程 + 等健康
  for (const def of template.services ?? []) {
    const port = input.ports[def.name]
    if (port === undefined) continue
    const serviceVars: TemplateVars = {
      ...vars,
      PORT: port,
      SERVICE_NAME: def.name,
      ...(result.device ? { DEVICE_SERIAL: result.device.serial } : {}),
      ...(result.device?.adbPort ? { ADB_PORT: result.device.adbPort } : {}),
    }
    const command = renderTemplate(def.start, serviceVars)
    const healthUrl = def.health ? renderTemplate(def.health, serviceVars) : undefined
    const logFile = join(input.root, 'env', input.ticketId, `service-${def.name}.log`)
    // #9 P2-3：子进程 env 带项目密钥——日志头写入前脱敏，失败时读日志尾部也脱敏。
    const secretValues = Object.values(input.secrets ?? {})
    let healthSummary: string | undefined
    let healthTail: string | undefined
    const ok = await steps.attempt(`启动服务 ${def.name}:${port}`, async () => {
      await rt.mkdir(join(input.root, 'env', input.ticketId))
      const serviceEnv = input.previewBasePath
        ? envFor(input, { ALFLOW_PREVIEW_BASE_PATH: input.previewBasePath })
        : envFor(input)
      const { pid } = await rt.spawnShell(command, { cwd: input.worktreePath, env: serviceEnv, logFile, redact: secretValues })
      // 先记进 result.services：等健康失败时 rollback 才知道要停哪个进程（否则 pid 丢了，进程留在机器上）。
      const lease: EnvServiceLease = { name: def.name, port, pid, healthy: false, url: healthUrl ?? `http://127.0.0.1:${port}` }
      result.services.push(lease)
      try {
        await waitHealthy(rt, { healthUrl, port, timeoutSec: def.healthTimeoutSec ?? 90 })
      } catch (error) {
        healthSummary = redactSecretValues(error instanceof Error ? error.message : String(error), secretValues)
        healthTail = await readRedactedLogTail(rt, logFile, secretValues)
        throw new Error(`${healthSummary}${healthTail ? `；服务日志尾部（已脱敏）：\n${healthTail}` : ''}`)
      }
      lease.healthy = true
      return `pid=${pid}${healthUrl ? ` health=${healthUrl}` : ''}`
    })
    if (!ok) {
      const detail = steps.list.at(-1)?.detail ?? `服务 ${def.name} 没有就绪`
      if (steps.failure) {
        if (healthSummary) steps.failure.summary = healthSummary.slice(0, 1000)
        if (healthTail) steps.failure.logTail = healthTail
      }
      await rollback(input, result, steps)
      result.error = detail
      return result
    }
  }

  result.ok = true
  return result
}

async function safeDeleteMumu(rt: EnvRuntime, tool: string, index: number | undefined, steps: Steps): Promise<void> {
  if (index === undefined) return
  await steps.attempt(`回滚：删除 MuMu 实例 ${index}`, async () => {
    await mumuClose(rt, tool, index).catch(() => undefined)
    await mumuDelete(rt, tool, index)
  })
}

/**
 * 停服务并验证端口确实释放。
 *
 * detached shell 会创建独立进程组，命令里的 node / python 可能不是记录的
 * 父 PID。runtime.kill 负责结束整个组；这里再以端口不可连接作为最终验收，
 * 避免“kill 返回成功但端口还被遗留子进程占着”的假释放。
 */
async function stopService(rt: EnvRuntime, service: EnvServiceLease): Promise<void> {
  if (service.pid) await rt.kill(service.pid)
  if (!(await rt.portFree(service.port))) {
    throw new Error(`停止服务 ${service.name} 后端口 ${service.port} 仍被进程监听。`)
  }
}

/** 失败回滚：按已建资源逆序拆（服务 → 设备 → 库）。 */
async function rollback(input: ProvisionInput, result: ProvisionResult, steps: Steps): Promise<void> {
  const { runtime: rt } = input
  for (const service of result.services) {
    // P1-6：按进程组停（见 runtime.kill），步骤名带 pid 供审计 / 对账；停完复查端口确实释放（codex 分支能力）。
    if (service.pid) await steps.attempt(`回滚：停服务 ${service.name} pid=${service.pid}`, () => stopService(rt, service))
  }
  result.services = []
  const deviceDef = input.device ?? input.template.device
  const adb = deviceDef?.adbPath ?? defaultAdbPath()
  const mumuTool = deviceDef?.mumuTool ?? defaultMumuTool()
  if (result.device) {
    const device = result.device
    for (const port of device.reversePorts ?? []) {
      if (device.serial) await steps.attempt(`回滚：移除 reverse ${port}`, () => adbReverseRemove(rt, adb, device.serial!, port))
    }
    if (device.kind === 'mumu') {
      if (device.shared) {
        steps.add('共享 MuMu 实例保留', true, `实例 ${device.instanceIndex ?? '?'} 不关闭/不删除`)
      } else {
        await steps.attempt(`回滚：断开 ${device.serial}`, () => adbDisconnect(rt, adb, device.serial!))
        await safeDeleteMumu(rt, mumuTool, device.instanceIndex, steps)
      }
    } else if (device.kind === 'avd') {
      if (device.shared) {
        steps.add('共享 AVD 保留', true, `${device.avdName} 不关闭`)
      } else if (device.pid !== undefined) {
        await steps.attempt(`回滚：关闭 AVD ${device.avdName}`, () => rt.kill(device.pid!).then(() => undefined))
      }
    } else if (device.kind === 'ios-simulator') {
      if (device.shared) {
        steps.add('共享 iOS 模拟器保留', true, `${device.udid} 不关闭`)
      } else {
        await steps.attempt(`回滚：关闭 iOS 模拟器 ${device.udid}`, async () => {
          await simctlShutdown(rt, deviceDef?.simctlPath ?? defaultSimctlPath(), device.udid!)
        })
      }
    }
    result.device = undefined
  }
  if (result.db) {
    if (result.db.reused) {
      // #58 B1 复审 H2：复用的既有库不属于这次开通，回滚不删；留 orphaned 记录供下次开通先清理（幂等建库）。
      steps.add(`复用已存在的库 ${result.db.name}，回滚保留`, true, '不是这次新建的库，不在回滚时删除')
      result.db = { ...result.db, orphaned: true }
    } else {
      const dropped = await dropDb(input, result.db, steps)
      if (dropped) result.db = undefined
      else result.db = { ...result.db, orphaned: true }
    }
  }
}

async function dropDb(input: TeardownInput | ProvisionInput, db: EnvDbLease, steps: Steps): Promise<boolean> {
  const { runtime: rt } = input
  if (db.kind === 'sqlite') {
    if (!db.path) return true
    await steps.attempt(`删库 ${db.path}`, async () => {
      await rt.removeFile(db.path!)
    })
    return steps.list.at(-1)?.ok === true
  }
  const drop = input.template?.db?.drop
  if (!drop) {
    steps.add(`删库 ${db.name}`, true, '模板没有配 db.drop，保留库。')
    return true
  }
  const vars: TemplateVars = { ...input.vars, DB_NAME: db.name }
  const command = renderTemplate(drop, vars)
  await steps.attempt(`删库 ${db.name}`, async () => {
    const r = await rt.shell(command, { cwd: input.worktreePath, env: envFor(input), timeoutMs: 300_000 })
    if (r.code !== 0) throw new Error(`删库命令退出码 ${r.code}：${(r.stderr || r.stdout).trim()}`)
    return command.slice(0, 200)
  })
  return steps.list.at(-1)?.ok === true
}

/** 拆除：服务 → 设备 → 库。best-effort，不抛。 */
export async function teardownEnv(input: TeardownInput): Promise<TeardownResult> {
  const { runtime: rt, lease } = input
  const steps = new Steps(rt, Object.values(input.secrets ?? {}))
  const deviceDef = input.device ?? input.template?.device
  const adb = deviceDef?.adbPath ?? defaultAdbPath()
  const mumuTool = deviceDef?.mumuTool ?? defaultMumuTool()

  for (const service of lease.services ?? []) {
    if (!service.pid) continue
    // P1-6：按进程组停（见 runtime.kill），步骤名带 pid 供审计 / 对账；停完复查端口确实释放（codex 分支能力）。
    await steps.attempt(`停服务 ${service.name}:${service.port} pid=${service.pid}`, async () => {
      await stopService(rt, service)
    })
  }

  if (lease.device) {
    const device = lease.device
    for (const port of device.reversePorts ?? []) {
      if (device.serial) await steps.attempt(`移除 reverse ${port}`, () => adbReverseRemove(rt, adb, device.serial!, port))
    }
    if (device.kind === 'mumu') {
      if (device.shared) {
        steps.add('共享 MuMu 实例保留', true, `实例 ${device.instanceIndex ?? '?'} 不关闭/不删除`)
      } else {
        await steps.attempt(`断开 ${device.serial}`, () => adbDisconnect(rt, adb, device.serial!))
        await safeDeleteMumu(rt, mumuTool, device.instanceIndex, steps)
      }
    } else if (device.kind === 'avd') {
      if (device.shared) {
        steps.add('共享 AVD 保留', true, `${device.avdName} 不关闭`)
      } else if (device.pid !== undefined) {
        await steps.attempt(`关闭 AVD ${device.avdName}`, () => rt.kill(device.pid!).then(() => undefined))
      }
    } else if (device.kind === 'ios-simulator') {
      if (device.shared) {
        steps.add('共享 iOS 模拟器保留', true, `${device.udid} 不关闭`)
      } else {
        await steps.attempt(`关闭 iOS 模拟器 ${device.udid}`, async () => {
          await simctlShutdown(rt, deviceDef?.simctlPath ?? defaultSimctlPath(), device.udid!)
        })
      }
    } else {
      steps.add('真机不卸载 App', true, '只清 reverse；Owner 的登录态不动。')
    }
  }

  if (lease.db) await dropDb(input, lease.db, steps)

  const failed = steps.list.filter((s) => !s.ok)
  return { ok: failed.length === 0, steps: steps.list, ...(failed.length ? { error: failed.map((s) => `${s.name}: ${s.detail ?? ''}`).join('；').slice(0, 600) } : {}) }
}
