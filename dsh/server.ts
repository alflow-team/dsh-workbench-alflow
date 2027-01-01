/**
 * host 侧入口（在 Harness 进程里跑，有文件 IO）。
 *
 * - 注入 `connection`，用 `ctx.connection.fetch.register` 暴露 HTTP 风格路由（已验证：不是 Typert）。
 * - 数据目录由 cordis.patch.yml 的 `root: !!js dshHomePath('alflow-workbench')` 注入，
 *   与插件安装目录分离，卸载不删数据。
 * - 所有写操作走 `/api/alflow/command`，对应 WorkbenchService 的唯一写入口。
 */
import Schema from '@deepseek-ai/schemastery'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, readdir, readFile, realpath, rm, stat, statfs } from 'node:fs/promises'
import { homedir, platform as osPlatform, release as osRelease } from 'node:os'
import { fileURLToPath } from 'node:url'
import { isAbsolute, join } from 'node:path'
import { sessionWorkspaceIdFromRegistry, sessionWorkspacePathFromRegistry, workspacePathsFromRegistry } from '../src/host/workspace-registry'
import { projectScope, workflowInScope } from '../src/domain/workspace-scope'
import { createStore, StoreError } from '../src/store/json-store'
import { WorkbenchService, ServiceError, isOrphanNodeRound } from '../src/domain/service'
import { filterUserPendingInbox, isUserPendingMessage } from '../src/domain/message-lifecycle'
import { ALFLOW_TOOLS, allowNodeSession, automationSessionRegistrationConflict, createLiveMainSessionSet, isIntakeBlockedTool, registerAlflowTools, runMergeWithJournal, syncAutomationSessions, type ToolRuntimeLike } from '../src/tools'
import {
  ALFLOW_WORKBENCH_SERVICE,
  createAlflowWorkbenchService,
  type NavigateAckInput,
  type NavigateInput,
  type NavigationClientInput,
  type TicketStatusInput,
} from '../src/host/alflow-workbench'
import type { WorkflowOperation } from '../src/domain/workflow-edit'
import { RoleRegistry, type RoleModelConfig } from '../src/roles/registry'
import { createSecretStore } from '../src/store/secrets'
import { readChildSurface, resolveChildByCatalog } from '../src/host/child-session'
import { PlatformServices, agentIsRunning, interruptChild, sessionIdentityOf } from '../src/host/platform-services'
import { createHostMemoryGovernor, resolveHostMemoryThresholds } from '../src/host/host-memory'
import { getHeapStatistics } from 'node:v8'
import { createAgentLeaseRegistry, pickDisposeOwned } from '../src/host/agent-lease'
import { createSessionExistenceChecker } from '../src/host/session-existence'
import { checkAutomationSessionId, readAutomationPrompt, readProjectAutomations, setAutomationActive } from '../src/host/automation'
import { createSettlementWatcher } from '../src/host/settlement'
import { RELEASE_FACTS_INTERVAL_MS, runReleaseFactsReconciliation } from '../src/host/release-facts'
import { createPersistCheckScheduler } from '../src/domain/persist-check'
import { createSessionEventWatcher, sessionIdOf } from '../src/host/session-events'
import { createRoleModelHook } from '../src/host/role-model-hook'
import { installRoleSkills, MAIN_ROLE_SKILL_NAME, readWorkflowBuilderSkill, type RuntimeSkillRegistryLike } from '../src/host/role-skills'
import {
  activeProjectsForWorkspace,
  buildIntakeSeedForProjects,
  createIntakeSeedLedger,
  intakeSessionHeaderOf,
  intakeSessionIdOf,
  isIntakeSeedEligible,
  isMainRoleSeedText,
  promptIntakeSeed,
  resolveIntakeWorkspaceId,
} from '../src/host/intake-seed'
import { createAlflowVisibilityManager, isAlflowVisible } from '../src/host/alflow-visibility'
import { resolveBuilderInjectionPlan } from '../src/host/builder-onboarding'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import { repairUnboundCurrentRounds } from '../src/host/unbound-repair'
import { shouldBlockDirectSubagentCall } from '../src/host/subagent-dispatch-context'
import { applyRoleModelToSession, readPlatformModelCatalog, sendSessionReply } from '../src/host/agent-session'
import { parseTranscript, type LiveNode } from '../src/host/surface'
import { createNodeEnvRuntime } from '../src/env/runtime'
import { backfillRounds, knownSessionIds, mergeExecutionRecordRounds, roundsWithLiveness } from '../src/host/rounds'
import {
  classifyStopStatus,
  deriveExecutionStatus,
  deriveRemoteExecutionStatus,
  type TicketExecutionStatus,
} from '../src/host/stop-status'
import type { RoundEvent } from '../src/host/round-outcome'
import { docsCacheRoot, docsCacheTicketDir, resolveLocalDocForTicket, secretRuleFor } from '../src/host/local-docs'
import { applyModeToTicket, continueTicketNode, modeStatus, replyToTicket, setModeAndApply, syncTicketModes } from '../src/host/ticket-session'
import type { ExecMode, Ticket, WorkflowDef } from '../src/domain/types'
import { SESSION_CONTROL_OPERATIONS, sessionBridgePolicy } from '../src/domain/session-bridge'
import { RuntimeStore } from '../src/runtime/store'
import { compareVersions, HotUpdateManager, type HotUpdateHmr } from '../src/runtime/hot-update'
import { createProfileSync, type ProfilePluginManagerLike } from '../src/runtime/profile-pin'
import {
  AutoUpdateManager,
  HOT_UPDATE_NOTICE_CODES,
  bootHotUpdates,
  hasActiveRuntimeWork,
  hotUpdateIncidentKey,
} from '../src/runtime/auto-update'
import type { HotUpdateNotice } from '../src/runtime/hot-update'
import { sanitizeGitCommandLineConfig } from '../src/runtime/git-environment'
import { planMacDesktopRestart } from '../src/runtime/restart-via-shell'
import { createHostRuntimeRecovery } from '../src/host/runtime-recovery'
import { createHostEffectVerifier } from '../src/host/effect-verifier'
import type { ToolEffectExecution, ToolEffectResult } from '../src/runtime/effects'
// #133：构建时由 scripts/build.mjs 用 package.json.version 内联（esbuild define），
// 产物里是稳定的 `WORKBENCH_VERSION = "<version>"` 字面量，check-package /
// verify-release-tgz 会校验它等于包版本。不要改回 JSON 默认导入（变量名会被 bundler 改写）。
declare const __WORKBENCH_VERSION__: string
const WORKBENCH_VERSION = __WORKBENCH_VERSION__

export const name = 'dsh-workbench-alflow'
export const inject = ['connection']
export const Config = Schema.object({
  root: Schema.string().required(),
})

const PREFIX = '/api/alflow'


// 只声明用到的最小结构，避免把 @deepseek-ai/cordis 拉进运行时依赖。
interface FetchRoute {
  path: string
  methods?: string[]
  requestBody?: 'buffered'
  fetch(request: Request): Promise<Response> | Response
}
interface HostContext {
  connection: { fetch: { register(route: FetchRoute): unknown } }
  inject?(deps: string[], callback: (scoped: { tools: ToolRuntimeLike; skills?: unknown; get?(name: string): unknown }) => void): unknown
  get?(name: string, strict?: boolean): unknown
  /** cordis ctx.provide：把 alflowWorkbench 服务暴露给 bot adapter（#15）。 */
  provide?(name: string, value: unknown): unknown
  /** Cordis 事件订阅（subagent/end 等）；headless 测试环境没有。返回取消函数。 */
  on?(name: string, handler: (...args: any[]) => unknown): () => void
  effect?(fn: () => () => void): void
  /** Cordis 插件注册表（#90 写桥令牌身份校验：确认申请方是 dutybot 插件的真实 fiber）。 */
  registry?: { values?(): Iterable<unknown> } | undefined
}

async function readJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader()
  if (!reader) throw new ServiceError('请求需要一个 JSON 请求体。')
  const chunks: Uint8Array[] = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    length += value.length
    if (length > 1024 * 1024) {
      await reader.cancel()
      throw new ServiceError('请求体过大。', 413)
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ServiceError('请求体不是合法 JSON。')
  }
}

export interface OperationErrorDisposition {
  status: number
  code: string
  message: string
  capture: boolean
  source: 'plugin' | 'sync'
}

/**
 * 业务错误和同步 API 错误必须保留原始 code / message。只有真正需要排查的
 * 运行故障才进问题账本，避免把普通校验错误刷成事故。
 */
export function operationErrorDisposition(error: unknown): OperationErrorDisposition | undefined {
  if (error instanceof ServiceError || error instanceof StoreError) {
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      capture:
        error.status >= 500
        || error.code === 'too_large'
        || error.code === 'store_error'
        || error.code === 'corrupt',
      source: 'plugin',
    }
  }
  return undefined
}

interface ResolvedFile {
  path: string
  size: number
}

function expandHomePath(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

/**
 * 解析任务详情里引用的本地文件（util.open / util.resolvePath / util.image 共用）。
 * 绝对路径直接用；相对路径 / 裸文件名复用 docs 的同一套解析：任务 worktree → 已合并主仓 → 裸文件名在 worktree 内搜索。
 * 旧的「项目仓库任意路径 / .dsh-worktrees/* / 进程 cwd」兜底已删除：它们会把主干上的旧版本当成产出打开（#21 C12）。
 * 只返回普通文件，目录交给打开命令自己处理。
 * 绝对路径分支同样过密钥文件名规则：文档链路（href + realpath）本来就判，任务详情直接打开时不能比它更宽。
 * 命中即按「不存在」返回（404），不确认文件是否存在。
 */
async function resolveTicketFile(service: WorkbenchService, rawPath: string, ticketId?: string): Promise<ResolvedFile | undefined> {
  const rel = expandHomePath(rawPath.replace(/^file:\/\//, ''))
  if (isAbsolute(rel)) {
    if (secretRuleFor(rel)) return undefined
    const info = await stat(rel).catch(() => undefined)
    if (!info?.isFile()) return undefined
    const canonical = await realpath(rel).catch(() => rel)
    // 符号链接按真实目标再判一次（与 local-docs 的 found() 同一口径）。
    if (secretRuleFor(canonical)) return undefined
    return { path: canonical, size: info.size }
  }
  if (!ticketId) return undefined
  const { state } = await service.snapshot()
  const ticket = state.tickets.find((t) => t.id === ticketId)
  if (!ticket) return undefined
  const resolved = await resolveTicketDocPath(service, ticket, rel)
  if (!resolved) return undefined
  const info = await stat(resolved).catch(() => undefined)
  if (!info?.isFile()) return undefined
  // 旧路径可能是符号链接（迁移后旧目录指向新目录）；统一返回真实路径，
  // 让 document preview 的 workspace-root 判断和 dsh-resource 地址都用规范路径。
  const canonical = await realpath(resolved).catch(() => resolved)
  return { path: canonical, size: info.size }
}

/** docs 模块的本机解析（绝对路径已在调用方处理）：相对路径按 worktree → 已合并主仓 → 缓存 → 裸文件名。 */
async function resolveTicketDocPath(service: WorkbenchService, ticket: Ticket, rel: string): Promise<string | undefined> {
  return await resolveLocalDocForTicket(service, ticket, rel)
}

/** 删除某票的文档缓存目录（<worktreesRoot>/<projectId>/docs-cache/<ticketId>）。 */
async function dropDocsCache(service: WorkbenchService, projectId: string, ticketId: string): Promise<void> {
  const { state } = await service.snapshot()
  const project = state.projects.find((item) => item.id === projectId)
  if (!project) return
  const cacheRoot = docsCacheRoot({ worktreesRoot: project.worktreesRoot ?? service.worktreesRootForProject(project) }, project.id)
  await rm(docsCacheTicketDir(cacheRoot, ticketId), { recursive: true, force: true }).catch(() => undefined)
}

/** 用系统默认应用打开文件 / URL（macOS open、Windows start、Linux xdg-open）。 */
function openWithSystem(target: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const platform = process.platform
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd.exe' : 'xdg-open'
    const args = platform === 'win32' ? ['/c', 'start', '', target] : [target]
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolvePromise()
    })
  })
}

/** 读取随包发布的内置模板。 */
async function loadBuiltinTemplates(): Promise<WorkflowDef[]> {
  const dir = fileURLToPath(new URL('../templates/', import.meta.url))
  const out: WorkflowDef[] = []
  const files = await readdir(dir).catch(() => [] as string[])
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    try {
      out.push(JSON.parse(await readFile(`${dir}/${file}`, 'utf8')) as WorkflowDef)
    } catch {
      // 单个模板坏了不影响启动；导入时 validateWorkflow 还会再拦一次。
    }
  }
  return out
}

type Command =
  | { op: 'project.create'; input: Parameters<WorkbenchService['createProject']>[0] }
  | { op: 'workflow.import'; input: WorkflowDef & { projectId?: string; workspaceId?: string; overwrite?: boolean; autoFix?: boolean; expectedRevision?: number; strict?: boolean } }
  | { op: 'ticket.create'; input: Parameters<WorkbenchService['createTicket']>[0] }
  | { op: 'ticket.move'; input: Parameters<WorkbenchService['moveTicket']>[0] }
  | { op: 'ticket.targets'; input: { ticketId: string } }
  | { op: 'ticket.comment'; input: { ticketId: string; text: string; actor?: string } }
  | { op: 'session.bind'; input: { ticketId: string; sessionId: string } }
  // #142：面板「改绑给当前会话」（显式确认）——不受 ticket_already_bound 限制，原 owner 收到通知。
  | { op: 'ticket.rebind'; input: { ticketId: string; sessionId: string } }
  | { op: 'ticket.dispatch'; input: Parameters<WorkbenchService['dispatch']>[0] }
  | { op: 'ticket.recordResult'; input: Parameters<WorkbenchService['recordResult']>[0] }
  | { op: 'ticket.bindChild'; input: { ticketId: string; nodeId: string; childSessionId: string } }
  | {
      op: 'ticket.reply'
      input: {
        ticketId: string
        text: string
        target?: 'ticket' | 'node'
        nodeId?: string
        round?: number
        delivery?: 'steer' | 'queue'
        replyTo?: string
        attachments?: Array<{ name: string; path: string }>
      }
    }
  | { op: 'ticket.bindCreator'; input: { ticketId: string; sessionId: string } }
  | { op: 'ticket.setMode'; input: { ticketId: string; mode: ExecMode; objective?: string } }
  | { op: 'ticket.applyMode'; input: { ticketId: string; sessionId?: string } }
  | { op: 'ticket.modeStatus'; input: { ticketId: string } }
  | { op: 'project.update'; input: Parameters<WorkbenchService['updateProject']>[0] }
  | { op: 'project.workflows'; input: Omit<Parameters<WorkbenchService['setProjectWorkflows']>[0], 'actorSessionId'> }
  | { op: 'automation.list'; input: { projectId: string } }
  | { op: 'automation.prompt'; input: { projectId: string; scheduleId: string } }
  | { op: 'automation.bind'; input: Omit<Parameters<WorkbenchService['setProjectAutomation']>[0], 'actorSessionId'> }
  | { op: 'automation.setActive'; input: { projectId: string; scheduleId: string; active: boolean } }
  | { op: 'project.migrateWorktrees'; input: { projectId: string } }
  | { op: 'project.clone'; input: { projectId: string; parentDir?: string } }
  | { op: 'ticket.mergeCheck'; input: { ticketId: string } }
  | { op: 'ticket.merge'; input: { ticketId: string; mode?: 'no-ff' | 'squash'; force?: boolean } }
  | { op: 'ticket.mergeAbort'; input: { ticketId: string } }
  | { op: 'ticket.deployPreview'; input: { ticketId: string; device?: 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none' } }
  | { op: 'ticket.decideAcceptance'; input: { ticketId: string; decision: 'pass' | 'fail'; note?: string; to?: string } }
  | { op: 'ticket.prepareRelease'; input: { ticketId: string } }
  | { op: 'ticket.decideReleaseApproval'; input: { ticketId: string; decision: 'pass' | 'fail'; note?: string; to?: string } }
  | { op: 'ticket.executeRelease'; input: { ticketId: string } }
  | { op: 'ticket.confirmReleaseTarget'; input: { ticketId: string; targetId: string; status: 'live' | 'failed'; evidence?: string } }
  | { op: 'ticket.revertMerge'; input: { ticketId: string; reason: string } }
  | { op: 'ticket.rollbackRelease'; input: { ticketId: string; reason: string } }
  | { op: 'ticket.deployCheck'; input: { ticketId: string; rev?: string } }
  | { op: 'ticket.recordDeploy'; input: { ticketId: string; summary: string; rev?: string; artifactMd5?: string; environment?: string } }
  | {
      op: 'ticket.update'
      input: { ticketId: string; patch: Parameters<WorkbenchService['updateTicket']>[1] }
    }
  | { op: 'ticket.archive'; input: { ticketId: string; archived: boolean } }
  | { op: 'ticket.delete'; input: { ticketId: string } }
  | { op: 'ticket.readNodeSession'; input: { ticketId: string; nodeId: string; round?: number; raw?: boolean } }
  | { op: 'ticket.nodeRounds'; input: { ticketId: string; snapshotRequest?: boolean } }
  | { op: 'tickets.executionStatuses'; input: { ticketIds: string[] } }
  | { op: 'ticket.redispatch'; input: { ticketId: string; nodeId: string } }
  | { op: 'ticket.requestDispatch'; input: { ticketId: string; nodeId: string } }
  | { op: 'ticket.requestDeploy'; input: { ticketId: string; targetId: string } }
  | { op: 'device.list'; input: Record<string, never> }
  | { op: 'device.discover'; input: { projectId?: string } }
  | { op: 'device.register'; input: Parameters<WorkbenchService['registerDevice']>[0] }
  | { op: 'device.remove'; input: { id: string } }
  | { op: 'ticket.setWaitReason'; input: { ticketId: string; reason: 'waiting_human' | 'waiting_env' | null; note?: string } }
  | { op: 'tickets.liveNodes'; input: { ticketIds: string[] } }
  | { op: 'ticket.undo'; input: { ticketId: string } }
  | { op: 'ticket.interruptNode'; input: { ticketId: string; nodeId: string } }
  | { op: 'ticket.finishNode'; input: { ticketId: string; nodeId: string; note?: string } }
  | { op: 'ticket.continueNode'; input: { ticketId: string; nodeId?: string; text?: string } }
  | { op: 'ticket.setParent'; input: { ticketId: string; parentId?: string | null } }
  | { op: 'project.archive'; input: { projectId: string; archived: boolean } }
  | { op: 'store.import'; input: unknown }
  | { op: 'store.exportFile'; input: Record<string, never> }
  | { op: 'store.backup'; input: { label?: string } }
  | { op: 'store.backups'; input: Record<string, never> }
  | { op: 'store.restore'; input: { id: string; confirm: boolean } }
  | { op: 'workflow.get'; input: { workflowId?: string; projectId?: string; workspaceId?: string } }
  | { op: 'workflow.edit'; input: { workflowId: string; operations: WorkflowOperation[]; force?: boolean; actorSessionId?: string; expectedRevision?: number; projectId?: string; workspaceId?: string; strict?: boolean } }
  | { op: 'workflow.delete'; input: { workflowId: string; projectId?: string; workspaceId?: string } }
  | { op: 'ticket.remap'; input: { ticketId: string; to?: string; reason?: string } }
  | { op: 'roles.list'; input: { projectTypeId?: string } }
  | { op: 'roles.create'; input: Parameters<RoleRegistry['create']>[0] }
  | { op: 'roles.update'; input: { id: string; patch: Parameters<RoleRegistry['update']>[1] } }
  | { op: 'roles.setModel'; input: { id: string; model: RoleModelConfig | null } }
  | { op: 'roles.setExecution'; input: { id: string; newChildDefault: boolean } }
  | { op: 'roles.delete'; input: { id: string } }
  | { op: 'platform.modelCatalog'; input: Record<string, never> }
  | { op: 'platform.applyModel'; input: { sessionId: string; model: RoleModelConfig } }
  | { op: 'platform.renameSession'; input: { sessionId: string; title: string } }
  | { op: 'platform.promptSession'; input: { sessionId: string; text: string } }
  | { op: 'util.image'; input: { path: string; ticketId?: string } }
  | { op: 'util.open'; input: { path: string; ticketId?: string } }
  | { op: 'util.resolvePath'; input: { path: string; ticketId?: string } }
  | { op: 'project.setSetup'; input: { projectId: string; setupCommands: string[] } }
  | { op: 'secrets.list'; input: { projectId: string } }
  | { op: 'secrets.set'; input: { projectId: string; values: Record<string, string | null> } }
  | { op: 'secrets.delete'; input: { projectId: string } }
  | {
      op: 'ticket.prepareWorktree'
      input: {
        ticketId: string
        confirmSetup?: boolean
        syncBase?: boolean
        allowStaleBase?: boolean
        fromBranch?: string
        expectedCommit?: string
      }
    }
  | { op: 'inbox.list'; input: { unreadOnly?: boolean } }
  | { op: 'inbox.markRead'; input: { ids?: string[] | 'all' } }
  | { op: 'inbox.ack'; input: { id: string } }
  | { op: 'settings.get'; input: Record<string, never> }
  | {
      op: 'settings.update'
      input: {
        diskWarnBytes?: number | null
        cleanupAfterDays?: number | null
        syncEnabled?: boolean
        syncServerUrl?: string | null
        /** #9 D3：P0-1 未绑定超时（毫秒）；null 恢复默认 10 分钟。 */
        unboundRoundExpireMs?: number | null
        /** #9 D3：P1-6 孤儿监听对账模式；null 恢复默认 reclaim。 */
        envReconcileMode?: 'report' | 'reclaim' | null
        /** #80：本机并发派发上限（1–32 的整数）；null 恢复默认 6。 */
        maxConcurrentDispatches?: number | null
        /** #112 R2：held 超时阈值（毫秒）；null 恢复默认 10 分钟。 */
        heldReleaseMs?: number | null
        /** #155：AI 介入频率（全局三档）；null 恢复默认 有疑必问。非法值 422。 */
        aiIntervention?: 'autonomous' | 'key_only' | 'ask_on_doubt' | null
      }
    }
  | { op: 'runtime.state'; input: Record<string, never> }
  | { op: 'runtime.confirmSideEffect'; input: { effectId: string; outcome: 'executed' | 'not_executed'; evidence: string } }
  | { op: 'runtime.installUpdate'; input: { tgzPath: string; expectedSha256?: string } }
  | { op: 'workbench.checkUpdate'; input: Record<string, never> }
  | { op: 'workbench.confirmUpdate'; input: Record<string, never> }
  | { op: 'workbench.chooseRestart'; input: { mode: 'now' | 'when_idle' } }
  | { op: 'workbench.retryRestart'; input: Record<string, never> }
  | { op: 'workbench.restartFailed'; input: { message?: string } }
  /** #138：DSH 无 restartHarness 桥时的兜底——由 Host（Node）用系统命令退出并重新拉起 DSH。 */
  | { op: 'workbench.restartViaShell'; input: Record<string, never> }
  | { op: 'disk.scan'; input: Record<string, never> }
  | { op: 'disk.candidates'; input: { projectId: string } }
  | { op: 'disk.cleanup'; input: { ticketIds: string[]; force?: boolean } }
  | { op: 'disk.cleanupAll'; input: { projectId?: string; force?: boolean } }
  | { op: 'project.setEnvTemplate'; input: { projectId: string; template: unknown } }
  | { op: 'ticket.setEnvTemplate'; input: { ticketId: string; template: unknown } }
  | { op: 'project.setDelivery'; input: { projectId: string; config: unknown } }
  /** #142 规则 8：项目配置 / 流程模板 / 全局配置只能由用户在面板确认后经宿主命令执行。 */
  | { op: 'project.setRepo'; input: { projectId: string; repoPath: string; worktreesRoot?: string; baseBranch?: string } }
  | { op: 'project.setEvidencePolicy'; input: { projectId: string; alternativeEvidence: 'ask' | 'accept' } }
  | { op: 'secrets.export'; input: { projectId: string; passphrase: string } }
  | { op: 'secrets.import'; input: { file: string; passphrase: string } }
  | { op: 'ticket.verifyDelivery'; input: { ticketId: string; quiet?: boolean } }
  | { op: 'env.acquire'; input: { ticketId: string; device?: 'mumu' | 'real' | 'none'; online?: boolean } }
  | { op: 'env.release'; input: { ticketId: string } }
  | { op: 'env.keep'; input: { ticketId: string; keep: boolean } }
  | { op: 'env.status'; input: { ticketId?: string; projectId?: string } }
  | { op: 'env.scan'; input: Record<string, never> }
  | { op: 'ticket.remotePreview.run'; input: { ticketId: string; trigger?: 'click' | 'auto' | 'limited' } }
  | { op: 'ticket.remotePreview.expire'; input: { ticketId: string } }
  | {
      op: 'node.record'
      input: Parameters<WorkbenchService['recordNodeSession']>[2] & { ticketId: string; nodeId: string }
    }
  | { op: 'ui.navigate'; input: NavigateInput & { source?: 'ui' | 'agent'; clientId?: string; waitMs?: number } }
  | { op: 'ui.navigate.next'; input: NavigationClientInput }
  | { op: 'ui.navigate.ack'; input: NavigateAckInput }
  | { op: 'ui.status'; input: TicketStatusInput }

export function apply(ctx: HostContext, config: { root: string }) {
  const clearedGitEnvironment = sanitizeGitCommandLineConfig()
  if (clearedGitEnvironment.length > 0) {
    console.log(`[alflow-workbench] 已清理孤立的 Git command-line 环境变量：${clearedGitEnvironment.length} 项`)
  }
  const store = createStore(config.root)
  const service = new WorkbenchService(store)
  // #53：宿主按 intent 的只读核实器（运行账本 + 同步账本共用）。
  const hostEffectVerifier = createHostEffectVerifier(service)
  // #59：worktree GC 的宿主入口（定时器与 alflow_gc_worktrees 共用；单飞）。每清一张票把文档缓存也删掉。
  type HostGcResult = Awaited<ReturnType<WorkbenchService['gcWorktrees']>>
  // S6：只有入参相同且非 dryRun 才复用进行中的一轮；不同入参 / dryRun 排队等它结束后再跑。
  let worktreeGcInFlight: { key: string; run: Promise<HostGcResult> } | undefined
  const hostGcKey = (input: { ticketIds?: string[]; projectId?: string; dryRun?: boolean; force?: boolean }): string =>
    JSON.stringify({
      ticketIds: input.ticketIds === undefined ? null : input.ticketIds.map((id) => String(id)),
      projectId: input.projectId ?? null,
      dryRun: input.dryRun === true,
      force: input.force === true,
    })
  const runHostWorktreeGc = async (
    input: { ticketIds?: string[]; projectId?: string; dryRun?: boolean; force?: boolean } = {},
  ): Promise<HostGcResult> => {
    const key = hostGcKey(input)
    for (;;) {
      const current = worktreeGcInFlight
      if (current) {
        if (input.dryRun !== true && current.key === key) return current.run
        await current.run.then(() => undefined, () => undefined)
        continue
      }
      const run = (async () => {
        const result = await service.gcWorktrees(input)
        for (const cleaned of result.cleaned) {
          await dropDocsCache(service, cleaned.projectId, cleaned.ticketId).catch((error) => {
            console.warn(`[alflow-workbench] 清理 worktree 文档缓存失败（${cleaned.ticketId}）：`, error)
          })
        }
        return result
      })()
      const entry = { key, run }
      worktreeGcInFlight = entry
      try {
        return await run
      } finally {
        if (worktreeGcInFlight === entry) worktreeGcInFlight = undefined
      }
    }
  }
  const builtinTemplatesPromise = loadBuiltinTemplates()
  const runtimeStore = new RuntimeStore(config.root)
  const roles = RoleRegistry.loadBuiltinSync(fileURLToPath(new URL('../roles/', import.meta.url)), join(config.root, 'roles', 'user.json'))
  service.setRoles(roles)
  // #161：工作区会话（dutybot / 面板会话）按 DSH workspace registry 归属参与「本工作区项目配置」授权与审计来源。
  service.setSessionWorkspaceResolver((sessionId) => (
    sessionWorkspaceIdFromRegistry(PlatformServices.workspaceRegistry(ctx), sessionId)
  ))
  const bundledRolesDir = fileURLToPath(new URL('../roles/', import.meta.url))
  let roleSkills: ReturnType<typeof installRoleSkills> | undefined
  let alflowVisibility: ReturnType<typeof createAlflowVisibilityManager> | undefined
  const workspacePathsForVisibility = (): ReadonlyMap<string, string> | undefined => {
    try {
      // DSH 0.4 起 workspace 行不再带 path，路径要经 defaultEnvironmentId 从环境解析；旧形状仍兼容。
      return workspacePathsFromRegistry(PlatformServices.workspaceRegistry(ctx))
    } catch {
      return undefined
    }
  }
  // #161：建模板 skill 首会话 / 零可用流程自动加载（第一轮模型请求前注入上下文，不靠 slash / 用户输入）。
  const builderInjectedSessions = new Set<string>()
  const maybeInjectBuilder = async (agent: unknown, projectId?: string): Promise<void> => {
    const handle = agent as {
      id?: string
      sessionId?: string
      inject?: (message: Record<string, unknown>) => void
      followup?: (message: Record<string, unknown>) => void
      session?: { header?: { id?: string; origin?: string; parentSession?: string; cwd?: string } }
    } | undefined
    if (!handle) return
    const header = handle.session?.header
    if (header?.origin === 'subagent' || header?.parentSession) return
    const sessionId = header?.id || handle.id || handle.sessionId
    if (!sessionId) return
    if (typeof handle.inject !== 'function' && typeof handle.followup !== 'function') return
    const { state } = await service.snapshot()
    try {
      if (!isAlflowVisible({
        agent: handle,
        ...(header?.cwd ? { cwd: header.cwd } : {}),
        workspacePaths: workspacePathsForVisibility(),
      }, state)) return
    } catch {
      return
    }
    const registryWs = sessionWorkspaceIdFromRegistry(PlatformServices.workspaceRegistry(ctx), sessionId)
    // 判定口径（PRD §4.3 / AC-161-22）：
    // - 首会话（建项目会话；面板创建项目的第一个关联会话）一次性完整引导，写入 builderOnboarding；
    // - 首会话之外，项目 workflowReady=false 时任何关联 / 同工作区会话（含 dutybot）自动加载，不改标记；
    // - 已持久化送达的首会话重启 / 再开会话不重复注入。
    const plan = resolveBuilderInjectionPlan({
      sessionId,
      projects: state.projects,
      tickets: state.tickets,
      workflows: state.workflows,
      ...(registryWs ? { workspaceId: registryWs } : {}),
      ...(projectId ? { forcedProjectId: projectId } : {}),
    })
    if (!plan.inject) return
    // 同一进程同一会话只注入一次：早先（如建项目前）已注入过则不重复塞同一段 builder 正文，
    // 但仍要把本次判定出的首会话标记落盘（例如建项目会话刚创建了项目）。
    if (!builderInjectedSessions.has(sessionId)) {
      const content = await readWorkflowBuilderSkill(bundledRolesDir)
      if (!content.trim()) return
      const text = [
        '【AlFlow 建模板引导 · alflow-workflow-builder 已自动加载】',
        '当前工作区 / 项目还没有可用流程（或这是项目首会话）。请按用户任务优先设计流程并设为默认，然后配置环境、诊断问题；',
        '全程直接调用本工作区模板 / 环境写工具并留痕，不需要用户到面板确认；对用户只汇报进度，不要输出「请先建流程」这类禁止式文案。',
        '用户随时可以做别的，本引导不是阻塞步骤。',
        '',
        content,
      ].join('\n')
      const message = {
        id: `alflow-builder-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        content: [{ type: 'text', text }],
        // 安全审查 r1 S-5 核对结论：DSH MessageSourceMap 是 merge-extensible 的来源联合类型
        //（@deepseek-ai/dsh-llm/lib/types/message.d.ts：每个 producer 在自己的模块里声明 kind，
        // consumers 对未知 kind 走 fall-through；inbox schema 只要求对象且 id 为 string）。
        // 'alflow-builder' 是本插件声明的 producer kind，不是伪造用户来源；不改成 kind:'user'——
        // 那会让 DSH 侧（标题 / 搜索等）把它误当人类输入，也破坏 AlFlow「不是用户回复」的语义。
        // 若未来 DSH 改为封闭校验导致 inject 抛错，本函数 catch 后不写 builderOnboarding 标记，下轮重试。
        source: { kind: 'alflow-builder' },
      }
      try {
        if (typeof handle.inject === 'function') handle.inject(message)
        else if (typeof handle.followup === 'function') handle.followup(message)
      } catch {
        return
      }
      builderInjectedSessions.add(sessionId)
    }
    // 引导已送达当前会话 → 持久化首会话标记（注入失败不写标记，下次重试）。
    for (const id of plan.markProjectIds) {
      await service.markBuilderOnboarding(id, sessionId).catch(() => undefined)
    }
  }
  const activeWorkspaceIds = (): string[] | undefined => {
    try {
      const rows = PlatformServices.workspaceRegistry(ctx)?.list?.() ?? []
      const ids = rows
        .map((row) => row.workspaceId ?? (row.id ? String(row.id) : ''))
        .filter((id): id is string => !!id)
      return ids.length > 0 ? [...new Set(ids)] : undefined
    } catch {
      return undefined
    }
  }
  const modelCatalogServices = (host: HostContext | { get?(name: string, strict?: boolean): unknown } = ctx) => ({
    sessionController: PlatformServices.sessionController(host),
    modelController: PlatformServices.modelController(host),
    llm: PlatformServices.llm(host),
    agentDefaultModel: PlatformServices.agentDefaultModel(host),
  })
  const failedSessionReads = new Map<string, { until: number; message: string }>()
  const cachedSessionEvents = new Map<string, { until: number; events: unknown[] }>()
  /** #157：同一会话的并发读取合并成一次，避免多个轮询各自把整段日志拉进堆。 */
  const inflightSessionReads = new Map<string, Promise<{ events?: unknown[] } | undefined>>()
  const memoryLog = (message: string) => console.log(`[alflow-workbench] ${message}`)
  const memoryWarn = (message: string) => console.warn(`[alflow-workbench] ${message}`)
  /**
   * #157：把 1.32.0 的单一 2.5 GB 软阈值换成有级别的调节器（normal / elevated / critical）。
   * elevated 起停止大型历史会话读取 / 轮次回填 / 实时快照；critical 再停冷恢复探测与运行恢复波次，
   * 并释放 AlFlow 自己冷恢复出来且已空闲的 agent（会话日志换出堆）。
   */
  const hostMemory = createHostMemoryGovernor({
    log: memoryLog,
    // 阈值按 V8 堆上限缩放（4 GB 上限 → 1.8 / 2.4 GB），可用环境变量覆盖。
    ...resolveHostMemoryThresholds({
      heapLimitBytes: (() => {
        try {
          return getHeapStatistics().heap_size_limit
        } catch {
          return undefined
        }
      })(),
      env: process.env,
    }),
  })
  const agentLeases = createAgentLeaseRegistry()
  const sessionExistence = createSessionExistenceChecker({
    query: () => PlatformServices.sessionQuery(ctx),
    log: memoryLog,
  })
  const hostUnderMemoryPressure = () => hostMemory.isElevated()
  /** 压力下清空 AlFlow 自己的会话缓存：缓存里是整段事件数组，留着只会继续占堆。 */
  const dropSessionCaches = () => {
    cachedSessionEvents.clear()
    failedSessionReads.clear()
  }
  const pruneSessionCaches = (now: number) => {
    for (const [sessionId, entry] of failedSessionReads) if (entry.until <= now) failedSessionReads.delete(sessionId)
    for (const [sessionId, entry] of cachedSessionEvents) if (entry.until <= now) cachedSessionEvents.delete(sessionId)
    while (failedSessionReads.size > 600) failedSessionReads.delete(failedSessionReads.keys().next().value!)
    // 事件缓存每条都是整段会话日志：600 条上限在多票并行时足以吃掉上 GB，这里收紧到 32。
    while (cachedSessionEvents.size > 32) cachedSessionEvents.delete(cachedSessionEvents.keys().next().value!)
  }
  /**
   * #157：内存压力清扫。elevated 起清空会话缓存，并按 LRU 释放 AlFlow 自己冷恢复出来、
   * 当前没有活动租约且宿主确认空闲的 agent；critical 时一个都不留。
   */
  let disposeUnavailableLogged = false
  const sweepHostMemory = async (): Promise<void> => {
    if (!hostMemory.isElevated()) return
    dropSessionCaches()
    const agents = PlatformServices.agents(ctx)
    for (const entry of agentLeases.entries()) {
      if (!agents?.get(entry.sessionId)) agentLeases.forget(entry.sessionId)
    }
    const disposeOwned = pickDisposeOwned(PlatformServices.sessionController(ctx))
    if (!disposeOwned) {
      if (!disposeUnavailableLogged) {
        disposeUnavailableLogged = true
        memoryLog('宿主内存压力：当前 DSH 不提供 disposeOwned，只清空 AlFlow 会话缓存，不释放冷恢复 agent。')
      }
      return
    }
    const released = await agentLeases.releaseIdle({
      maxKeep: hostMemory.isCritical() ? 0 : 1,
      isIdle: (sessionId) => {
        const agent = agents?.get(sessionId)
        return !!agent && !agentIsRunning(agent)
      },
      dispose: disposeOwned,
    })
    if (released.length) {
      memoryLog(`宿主内存 ${hostMemory.level()}：释放 ${released.length} 个已空闲的冷恢复会话（${released.map((id) => id.slice(0, 8)).join('、')}）`)
    }
  }
  const memorySweepTimer = setInterval(() => {
    void sweepHostMemory().catch((error: unknown) => {
      memoryWarn(`内存压力清扫失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }, 30_000)
  memorySweepTimer.unref?.()
  ctx.effect?.(() => () => clearInterval(memorySweepTimer))
  const readSessionCached = async (
    query: ReturnType<typeof PlatformServices.sessionQuery>,
    sessionId: string,
    ttlMs = 0,
  ): Promise<{ events?: unknown[] } | undefined> => {
    if (!query?.readSession) return undefined
    // 闭包里再取会丢类型收窄；这里先绑定一次。
    const readSession = query.readSession.bind(query)
    const now = Date.now()
    const failed = failedSessionReads.get(sessionId)
    if (failed && failed.until > now) throw new Error(failed.message)
    if (ttlMs > 0) {
      const hit = cachedSessionEvents.get(sessionId)
      if (hit && hit.until > now) return { events: hit.events }
    }
    if (hostUnderMemoryPressure()) {
      const message = 'DSH 宿主内存接近上限，暂缓读取大型历史会话。'
      failedSessionReads.set(sessionId, { until: now + 30_000, message })
      // 压力下连缓存一起丢：留着只会让堆继续居高不下。
      dropSessionCaches()
      pruneSessionCaches(now)
      throw new Error(message)
    }
    // #157：同一会话的并发读取合并成一次（多个轮询 / 结算 / 详情同时读同一大日志）。
    const inflight = inflightSessionReads.get(sessionId)
    if (inflight) return inflight
    const pending = (async () => {
      try {
        const data = await readSession(sessionId)
        failedSessionReads.delete(sessionId)
        if (ttlMs > 0 && Array.isArray(data?.events) && !hostUnderMemoryPressure()) {
          cachedSessionEvents.set(sessionId, { until: Date.now() + ttlMs, events: data.events })
        }
        pruneSessionCaches(Date.now())
        return data
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // 损坏/早已删除的会话在 60 秒内直接复用失败结果，避免每 2~3 秒反复解压大日志。
        failedSessionReads.set(sessionId, { until: Date.now() + 60_000, message })
        pruneSessionCaches(Date.now())
        throw error
      }
    })()
    inflightSessionReads.set(sessionId, pending)
    try {
      return await pending
    } finally {
      if (inflightSessionReads.get(sessionId) === pending) inflightSessionReads.delete(sessionId)
    }
  }
  /** 本票 DSH 会话的工作区：归属设备侧作用域 ③（按当前 owner sessionId 在 workspaceRegistry 里反查，缺 owner 才回落 creator）。 */
  const sessionWorkspacePathFor = (ticket: Ticket): string | undefined => {
    const sessionId = ticket.sessionId ?? ticket.creatorSessionId
    if (!sessionId) return undefined
    try {
      return sessionWorkspacePathFromRegistry(PlatformServices.workspaceRegistry(ctx), sessionId)
    } catch {
      return undefined
    }
  }
  const publishSharedRolesIfSynced = async () => {
  }
  // 08 Q6：清掉历史真机验证留下的测试角色（只动自定义角色）。
  void roles
    .pruneTestRoles(['security_reviewer', 'marker_reviewer', 'm13_smoke_role'])
    .then(async (removed) => {
      if (removed.length) console.log(`[alflow-workbench] 已清理测试角色：${removed.join('、')}`)
      if (removed.length) await publishSharedRolesIfSynced()
    })
    .catch((error) => console.error('[alflow-workbench] 清理测试角色失败：', error))
  const secrets = createSecretStore(config.root)
  service.setPaths({ root: config.root })
  service.setDiskProbe(async (path) => {
    const st = await statfs(path)
    return Number(st.bavail) * Number(st.bsize)
  })
  service.setSecretStore(secrets)
  // M13：测试环境运行期（端口探测 / 命令 / 进程 / 健康检查）。headless 测试不注入，走假实现。
  service.setEnvRuntime(createNodeEnvRuntime())
  // P1-5：轮次被取代（流转带走 / 终态 / force 重派）时由宿主中断对应子代理（best-effort，失败只留痕）。
  service.setInterruptNodeSession(async (sessionId, ticketId) => {
    const { state } = await service.snapshot()
    const ticket = state.tickets.find((item) => item.id === ticketId)
    const subagents = PlatformServices.subagents(ctx)
    if (!subagents) throw new Error('宿主没有提供 subagents 服务，无法中断子代理。')
    return interruptChild(subagents, sessionId, ticket?.sessionId)
  })
  // AlFlow 的角色定义以 DSH scoped skill provider 暴露。新会话用 `/alflow-role-*`
  // 触发真实 skill 注入，非 AlFlow scope 的 catalog 必须为空。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['skills'], (scoped) => {
      const registry = (scoped.skills ?? scoped.get?.('skills') ?? ctx.get?.('skills')) as RuntimeSkillRegistryLike | undefined
      if (typeof registry?.registerProvider !== 'function') {
        console.warn('[alflow-workbench] DSH skills 不支持 scoped provider，角色 skill 未注册（不会回退到全局注入）')
        return
      }
      roleSkills = installRoleSkills({
        registry,
        roles,
        rolesDir: bundledRolesDir,
        builderSkillPath: join(bundledRolesDir, 'skills', 'workflow-builder.md'),
        isScopeVisible: async (options) => {
          const { state } = await service.snapshot()
          return isAlflowVisible({
            agent: options.scope,
            ...(options.cwd ? { cwd: options.cwd } : {}),
            workspacePaths: workspacePathsForVisibility(),
          }, state)
        },
        log: (message) => console.log(`[alflow-workbench] ${message}`),
        warn: (message) => console.warn(`[alflow-workbench] ${message}`),
      })
      void roleSkills.refresh().catch((error) => {
        console.warn('[alflow-workbench] 注册角色 skill 失败：', error)
      })
    })
    ctx.effect?.(() => () => roleSkills?.dispose())
  }
  // 工作台自更新必须同时更新 profile 的 package.json / pnpm-lock.yaml，否则下一次
  // pnpm install（安装别的插件、重启时的依赖校验）会按旧清单把插件降级回旧版本。
  // 只用 DSH 的受锁安装路径：pluginManager 的 change + runPnpm（不触发 HMR
  // 重载，并在同一把锁内完成校验 / 失败回滚）。pluginManager 在每次安装时
  // 重新解析；尚未激活 / 已被替换 / 缺少方法时失败关闭，绝不回退到裸 pnpm。
  const serviceOf = (name: string): unknown => {
    try {
      return ctx.get?.(name)
    } catch {
      return undefined
    }
  }
  const profileContext = (serviceOf('profileContext')
    ?? (ctx as unknown as { profileContext?: unknown }).profileContext) as
    | { dir?: string }
    | undefined
  const profileSync = typeof profileContext?.dir === 'string'
    ? createProfileSync({
        profileDir: profileContext.dir,
        getPluginManager: () => serviceOf('pluginManager') as ProfilePluginManagerLike | undefined,
        log: (message) => console.log(`[alflow-workbench] ${message}`),
      })
    : undefined
  if (!profileSync) {
    // #133：profile 上下文缺失会让自更新只改 node_modules、不同步依赖钉/imports，
    // 下一次 pnpm install 静默降级。启动时明确留一条诊断日志（结果里另有 warning）。
    console.warn('[alflow-workbench] 未获取到 DSH profileContext.dir：工作台自更新的 profile 依赖钉同步不可用（下次 pnpm install 可能降级，需整包重装）')
  }
  const hotUpdates = new HotUpdateManager(
    config.root,
    fileURLToPath(new URL('..', import.meta.url)),
    profileSync,
  )
  const hmrForUpdate = (): HotUpdateHmr | undefined => {
    try {
      return ctx.get?.('hmr') as HotUpdateHmr | undefined
    } catch {
      return undefined
    }
  }
  const autoUpdateSetting = String(process.env.ALFLOW_WORKBENCH_AUTO_UPDATE ?? '').trim().toLowerCase()
  const autoUpdateFeed = process.env.ALFLOW_WORKBENCH_UPDATE_FEED?.trim()
  // #133：收件箱事件必须带 ticketId 或 projectId 才会落盘 / 同步（sanitizeStore 与同步服务
  // 都这样要求）。describeActiveWork 顺手记下首个阻塞任务所属项目，超时提醒按项目级收件箱事件写。
  let activeWorkProjectId: string | undefined
  // #133：waiting 超时要能告诉用户是哪些票 / 节点在跑，不能只显示「任务运行中」。
  const describeActiveWork = async (): Promise<string[]> => {
    activeWorkProjectId = undefined
    const items: string[] = []
    try {
      const runtime = await runtimeStore.read()
      const { state } = await service.snapshot()
      for (const run of Object.values(runtime.runs)) {
        if (run.phase !== 'active' && run.phase !== 'recovering') continue
        const ticket = state.tickets.find((item) => item.id === run.ticketId)
        if (ticket?.projectId) activeWorkProjectId ??= ticket.projectId
        const step = run.nodeId ? ticket?.workflowSteps?.find((item) => item.id === run.nodeId) : undefined
        const ticketLabel = ticket ? `#${ticket.number} ${ticket.title}` : run.ticketId
        const nodeLabel = run.nodeId ? (step?.title || step?.name || run.nodeId) : undefined
        const label = nodeLabel ? `${ticketLabel} · ${nodeLabel}` : ticketLabel
        if (!items.includes(label)) items.push(label)
        if (items.length >= 8) break
      }
    } catch {
      // 读取运行账本失败时退回下面的代理会话计数。
    }
    if (items.length === 0) {
      try {
        const agents = PlatformServices.agents(ctx)
        if (agents?.list) {
          const running = agents.list().filter((agent) => agentIsRunning(agent)).length
          if (running > 0) items.push(`${running} 个运行中的代理会话`)
        }
      } catch {
        // 无法枚举代理会话时保持空列表。
      }
      if (items.length === 0 && !runtimeRecovery.recoverySettled()) items.push('DSH 正在恢复上次运行的任务')
    }
    return items
  }
  const autoUpdates = new AutoUpdateManager({
    hotUpdates,
    currentVersion: WORKBENCH_VERSION,
    ...(autoUpdateFeed ? { feedUrl: autoUpdateFeed } : {}),
    enabled: !['0', 'false', 'off', 'disabled'].includes(autoUpdateSetting),
    describeActiveWork,
    // #133：等待空闲超时 → 收件箱提醒（host 系统留言，不占 agent 留言额度）。
    onRestartTimeout: async (info) => {
      await service.notifyUpdateRestartTimeout({
        ...info,
        ...(activeWorkProjectId ? { projectId: activeWorkProjectId } : {}),
      })
    },
    hasActiveWork: async () => {
      // Do not race startup recovery: before agents are re-attached/resumed,
      // an empty agents.list() is not evidence that the host is idle.
      if (!runtimeRecovery.recoverySettled()) return true
      try {
        const agents = PlatformServices.agents(ctx)
        if (agents?.list) return agents.list().some((agent) => agentIsRunning(agent))
      } catch {}
      try {
        const state = await runtimeStore.read()
        return hasActiveRuntimeWork(state)
      } catch {
        // 无法确认空闲时宁可延后，也不在可能运行任务时重启。
        return true
      }
    },
    log: (message) => console.log(`[alflow-workbench] ${message}`),
  })
  const runtimeRecovery = createHostRuntimeRecovery({
    ctx,
    service,
    store: runtimeStore,
    // #157：内存临界时整波推迟恢复；冷恢复出来的 agent 登记租约，压力下可释放。
    memory: hostMemory,
    leases: agentLeases,
    // Minimal host-test doubles have neither service lookup nor effects. A real
    // DSH context exposes ctx.get even when its Cordis effect helper is absent.
    ...(typeof ctx.get === 'function' || typeof ctx.effect === 'function'
      ? {}
      : { bootAfterMs: null, heartbeatMs: null }),
    log: (message) => console.log(`[alflow-workbench] ${message}`),
    warn: (message) => console.warn(`[alflow-workbench] ${message}`),
  })
  ctx.effect?.(() => () => runtimeRecovery.dispose())
  ctx.effect?.(() => () => autoUpdates.dispose())
  // #41 B1：更新对账挂在宿主启动路径上，不受自动更新开关影响；遗留的 staged 包在这里
  // 写盘，损坏 / 失败 / 依赖变更变成「问题与诊断中心」里可见的 incident，不再静默。
  if (typeof ctx.inject === 'function') {
    const updateNotice = async (notice: HotUpdateNotice, version: string | undefined) => {
    }
    void bootHotUpdates({
      hotUpdates,
      autoUpdates,
      currentVersion: WORKBENCH_VERSION,
      onNotice: updateNotice,
      clearNotices: async () => {
      },
      onIncident: (error) => updateNotice({
        code: 'update_install_failed',
        severity: 'error',
        title: '工作台更新对账失败',
        message: `启动时核对工作台更新状态失败：${error instanceof Error ? error.message : String(error)}。当前版本不受影响，请重新检查更新或按发版流程整包重装。`,
        actionRequired: true,
      }, undefined),
      log: (message) => console.log(`[alflow-workbench] ${message}`),
      warn: (message) => console.warn(`[alflow-workbench] ${message}`),
    })
  }
  // #142：票 owner 会话注册表（兼容旧调用名）；guard 不再用它做放行白名单。
  const mainSessions = createLiveMainSessionSet()
  // #69 / #163：项目自动化会话的同步快路径（sessionId → projectId）；与 mainSessions 同生命周期。
  const automationSessions = new Map<string, string>()
  const intakeSessions = new Set<string>()
  // #162：新会话种子（/alflow-role-main）的 sessionId 去重账本；session/created 与 platform.promptSession 共用。
  const intakeSeedLedger = createIntakeSeedLedger()
  const resyncMainSessions = async () => {
    const { state } = await service.snapshot()
    mainSessions.sync(state)
    syncAutomationSessions(automationSessions, state)
  }
  void resyncMainSessions().catch(() => undefined)
  // 状态变化后重建票 owner 会话集合（仅兼容查询用）。
  store.onChange(() => {
    void resyncMainSessions().catch(() => undefined)
  })
  const noStore = { 'cache-control': 'no-store' }
  const json = (payload: unknown, status = 200) => Response.json(payload, { status, headers: noStore })
  const fail = (
    error: unknown,
    fallback: string,
  ) => {
    const errorRecord = error && typeof error === 'object' ? error as { name?: unknown; code?: unknown; stack?: unknown } : {}
    const errorName = typeof errorRecord.name === 'string' ? errorRecord.name.slice(0, 80) : 'Error'
    const traceId = randomUUID().slice(0, 8)
    const disposition = operationErrorDisposition(error)
    if (disposition) {
      if (disposition.capture) {
        // ServiceError / StoreError 原先直接返回，导致“文件过大”等关键现场
        // 根本不进问题账本。界面仍看到原始业务错误，同时留存操作上下文。
        console.error(`[alflow-workbench] ${fallback}`, error)
      }
      return json({
        ok: false,
        error: { code: disposition.code, message: disposition.message },
      }, disposition.status)
    }
    // 非业务错误（平台异常等）只给客户端一句兜底，详情进 harness 日志，否则真机排查无从下手。
    console.error(`[alflow-workbench] ${fallback}`, error)
    return json({
      ok: false,
      error: {
        code: 'internal',
        message: `${fallback}（追踪码 ${traceId}）`,
        traceId,
      },
    }, 500)
  }
  // 平台服务自述：真机排查用（哪些服务在、长什么样），不暴露任何数据。
  const describeService = (value: unknown): unknown => {
    try {
      if (!value || typeof value !== 'object') return typeof value
      const proto = Object.getPrototypeOf(value) as { constructor?: { name?: string } } | null
      const protoKeys = proto ? Object.getOwnPropertyNames(proto) : []
      const methods = protoKeys.filter((key) => typeof (value as Record<string, unknown>)[key] === 'function')
      return { ctor: proto?.constructor?.name, ownKeys: Object.keys(value).slice(0, 20), protoKeys: protoKeys.sort().slice(0, 80), methods: methods.sort().slice(0, 60) }
    } catch (error) {
      return { error: String(error) }
    }
  }
  const platformInfo = () => ({
    sessionQuery: describeService(PlatformServices.sessionQuery(ctx)),
    subagents: describeService(PlatformServices.subagents(ctx)),
    agents: describeService(PlatformServices.agents(ctx)),
    sessionController: describeService(PlatformServices.sessionController(ctx)),
    commands: describeService(PlatformServices.commands(ctx)),
    goals: describeService(PlatformServices.goals(ctx)),
    // P1 spike：这两个服务不在 PlatformServices 的已知清单里，直接探测是否可取。
    sessionProjectionCache: (() => {
      try {
        return describeService((ctx as unknown as { get(name: string): unknown }).get('sessionProjectionCache'))
      } catch (error) {
        return { error: String(error) }
      }
    })(),
    sessionProjections: (() => {
      try {
        return describeService((ctx as unknown as { get(name: string): unknown }).get('sessionProjections'))
      } catch (error) {
        return { error: String(error) }
      }
    })(),
  })

  // 会话级操作（回复 / 执行模式）共用：宿主服务一律按需从 ctx 取，取不到由 ticket-session 报 503。
  const sessionDeps = {
    service,
    ctx,
    log: (message: string) => console.log(`[alflow-workbench] ${message}`),
  }

  /**
   * 共享任务移交后，任务详情里的会话入口只能读取和回复。绑定、继续、重派、模式与
   * 中断/结束轮次都会直接控制旧会话或任务状态，因此在宿主入口统一拒绝，避免只靠
   * UI 隐藏而被其它调用绕过。
   */
  const assertSessionCommandAllowed = async (command: Command): Promise<void> => {
    if (!SESSION_CONTROL_OPERATIONS.has(command.op)) return
    const ticketId = (command.input as { ticketId?: unknown }).ticketId
    if (typeof ticketId !== 'string' || !ticketId) return
    const { state } = await service.snapshot()
    const ticket = state.tickets.find((item) => item.id === ticketId)
    if (!ticket) return
    let bridgeDeviceId: string | undefined
    const policy = sessionBridgePolicy(ticket, bridgeDeviceId ?? ticket.executionDeviceId)
    if (!policy.readOnly) return
    throw new ServiceError(
      policy.transferred
        ? '任务已经移交，会话入口只支持查看内容和回复消息。'
        : '任务由其他设备执行，会话入口只支持查看内容和回复消息。',
      409,
      'session_bridge_read_only',
    )
  }

  // #15：页面操作 Host 服务。一个操作两个调用方；只读 snapshot + 内存导航意图，零写入。
  // bot adapter 通过 inject: ['alflowWorkbench'] 使用它的 navigate / ticketStatus / resolveTicket，
  // 以及 #90 QA r1 的只读 projectInfo；本服务没有任何写入口。
  const alflowWorkbench = createAlflowWorkbenchService({
    snapshot: () => service.snapshot(),
    agents: () => PlatformServices.agents(ctx),
    readSessionEvents: async (sessionId, ttlMs) => {
      try {
        const data = await readSessionCached(PlatformServices.sessionQuery(ctx), sessionId, ttlMs)
        return data?.events as RoundEvent[] | undefined
      } catch {
        return undefined
      }
    },
    version: WORKBENCH_VERSION,
  })
  try {
    ctx.provide?.(ALFLOW_WORKBENCH_SERVICE, alflowWorkbench)
  } catch (error) {
    console.warn('[alflow-workbench] 提供 alflowWorkbench 服务失败：', error instanceof Error ? error.message : String(error))
  }
  ctx.effect?.(() => () => alflowWorkbench.dispose())

  ctx.connection.fetch.register({
    path: `${PREFIX}/meta`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      try {
        return json({ plugin: name, ...(await service.meta()), platform: platformInfo() })
      } catch (error) {
        return fail(error, '无法读取数据目录。')
      }
    },
  })

  ctx.connection.fetch.register({
    path: `${PREFIX}/runtime`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      try {
        return json({
          ok: true,
          ...(await runtimeRecovery.state()),
          update: await hotUpdates.current(),
          autoUpdate: autoUpdates.status(),
        })
      } catch (error) {
        return fail(error, '无法读取运行恢复状态。')
      }
    },
  })

  ctx.connection.fetch.register({
    path: `${PREFIX}/state`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const url = new URL(request.url)
        const view = url.searchParams.get('view')
        const workspaceId = url.searchParams.get('workspaceId') || undefined
        const { revision, state: full } = await service.snapshot()
        if (view === 'board') {
          const projectId = url.searchParams.get('projectId')
            || (workspaceId ? full.projects.find((project) => !project.archived && project.workspaceId === workspaceId)?.id : undefined)
          const revisionParam = url.searchParams.get('revision')
          const knownRevision = revisionParam === null ? Number.NaN : Number(revisionParam)
          if (Number.isSafeInteger(knownRevision) && knownRevision === revision) {
            return json({ ok: true, revision, unchanged: true, ...(projectId ? { projectId } : {}) })
          }
          const ticketProjects = new Map(full.tickets.map((ticket) => [ticket.id, ticket.projectId]))
          const workflowSnapshots: Record<string, { steps: unknown; edges: unknown }> = {}
          const workflowSnapshotIds = new Map<string, string>()
          // 没有解析出当前项目时只返回项目目录供 UI 绑定工作区；不能为了一次首屏请求把所有项目的票全发一遍。
          const tickets = (projectId ? full.tickets.filter((ticket) => ticket.projectId === projectId) : [])
            .map(({ executionRecords: _executionRecords, nodeHistory: _nodeHistory, workflowSteps, workflowEdges, ...ticket }) => {
              const key = JSON.stringify([workflowSteps, workflowEdges])
              let snapshotId = workflowSnapshotIds.get(key)
              if (!snapshotId) {
                snapshotId = `wf-${workflowSnapshotIds.size + 1}`
                workflowSnapshotIds.set(key, snapshotId)
                workflowSnapshots[snapshotId] = { steps: workflowSteps, edges: workflowEdges }
              }
              const nodeSessions = ticket.nodeSessions
                ? Object.fromEntries(Object.entries(ticket.nodeSessions).filter(([nodeId, ref]) => (
                    !ref.finishedAt || nodeId === ticket.status
                  )))
                : undefined
              return { ...ticket, ...(nodeSessions ? { nodeSessions } : {}), workflowSnapshotId: snapshotId }
            })
          const projectActivity = projectId
            ? full.activities.filter((activity) => (
                activity.projectId === projectId ||
                (!!activity.ticketId && ticketProjects.get(activity.ticketId) === projectId)
              ))
            : []
          const inboxAll = filterUserPendingInbox(full.inbox)
          const inbox = projectId
            ? inboxAll.filter((event) => (
                event.projectId === projectId ||
                (!!event.ticketId && ticketProjects.get(event.ticketId) === projectId)
              ))
            : []
          const boardProject = projectId ? full.projects.find((p) => p.id === projectId) : undefined
          const boardScope = boardProject ? projectScope(boardProject) : (workspaceId || undefined)
          const scopedWorkflows = boardScope
            ? full.workflows.filter((w) => workflowInScope(w, boardScope))
            : []
          return json({
            ok: true,
            revision,
            ...(projectId ? { projectId } : {}),
            state: {
              ...full,
              workflows: scopedWorkflows,
              tickets,
              // 详情页按票读取活动；看板只需要设置页用到的最近 secret 审计。
              activities: projectActivity.filter((activity) => activity.type === 'secret').slice(-3),
              ...(inbox ? { inbox } : {}),
              ...(Object.keys(workflowSnapshots).length ? { workflowSnapshots } : {}),
            },
          })
        }
        // #161：没有项目 / 工作区上下文时不泄露其它工作区模板（返回无归属的历史模板或空）。
        const { projectId: stateProjectId, workspaceId: stateWorkspaceId } = (() => {
          const urlObj = new URL(request.url)
          return { projectId: urlObj.searchParams.get('projectId') || undefined, workspaceId: urlObj.searchParams.get('workspaceId') || undefined }
        })()
        const stateProject = stateProjectId ? full.projects.find((p) => p.id === stateProjectId) : undefined
        const stateScope = stateProject ? projectScope(stateProject) : stateWorkspaceId || undefined
        const filteredWorkflows = stateScope
          ? full.workflows.filter((w) => workflowInScope(w, stateScope))
          : []
        // #130：用户态 API 只暴露 recipient=user && status=pending；main/log/已关闭保留在 store 供同步与 main 队列。
        return json({ ok: true, revision, state: { ...full, workflows: filteredWorkflows, inbox: filterUserPendingInbox(full.inbox) } })
      } catch (error) {
        return fail(error, '无法读取数据。')
      }
    },
  })

  ctx.connection.fetch.register({
    path: `${PREFIX}/export`,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      try {
        return json({ ok: true, ...(await service.exportAll()) })
      } catch (error) {
        return fail(error, '导出失败。')
      }
    },
  })

  // 一个路径只能注册一条路由，所以所有写操作共用一个入口、按 op 分发。
  ctx.connection.fetch.register({
    path: `${PREFIX}/command`,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const command = (await readJson(request)) as Command
        await assertSessionCommandAllowed(command)
        let result: unknown
        switch (command?.op) {
          case 'project.create':
            result = await service.createProject(command.input)
            break
          case 'workflow.import': {
            // #161：面板导入直接写本工作区模板（不再有内置保护 / 面板确认）；归属由项目 / 工作区参数解析，模板自己带的不认。
            const { projectId, workspaceId, overwrite, autoFix, expectedRevision, ...def } = command.input as WorkflowDef & {
              projectId?: string; workspaceId?: string; overwrite?: boolean; autoFix?: boolean; expectedRevision?: number
            }
            const { state } = await service.snapshot()
            const project = projectId ? state.projects.find((p) => p.id === projectId) : undefined
            if (projectId && !project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            const scope = project ? projectScope(project) : workspaceId || undefined
            // #161 P1：面板写路径必须带作用域——没有 projectId / workspaceId 一律拒绝，绝不落「无归属」模板。
            if (!scope) {
              throw new ServiceError('无法确定模板归属的工作区（缺少 projectId / workspaceId），本次未写入。请在本工作区 / 项目里新建或导入模板。', 422, 'workflow_scope_required')
            }
            result = await service.importWorkflow(def as WorkflowDef, {
              ...(overwrite === true ? { overwrite: true } : {}),
              ...(autoFix === true ? { autoFix: true } : {}),
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
              workspaceId: scope,
              ...(projectId ? { projectId } : {}),
              // 面板导入与工具层同一把尺子：写路径强制跑 validator（结构 + 角色 + gate + 完成方式）。
              strict: true,
            })
            break
          }
          case 'workflow.delete': {
            const { state } = await service.snapshot()
            const project = command.input.projectId ? state.projects.find((p) => p.id === command.input.projectId) : undefined
            if (command.input.projectId && !project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            const scope = project ? projectScope(project) : command.input.workspaceId || undefined
            if (!scope) {
              throw new ServiceError('无法确定模板归属的工作区（缺少 projectId / workspaceId），本次未删除。请在本工作区 / 项目里管理模板。', 422, 'workflow_scope_required')
            }
            result = await service.deleteWorkflow(command.input.workflowId, {
              workspaceId: scope,
              actor: 'user',
            })
            break
          }
          case 'ticket.create': {
            // #161：无可用流程且非子任务 → 非错误结构化引导（不抛 no_workflow、不建票），供面板 / 其它调用方开 builder 会话。
            const guidance = await service.createTicketGuidance(command.input)
            result = guidance ?? await service.createTicket(command.input)
            break
          }
          case 'ticket.move':
            result = await service.moveTicket({
              ticketId: command.input.ticketId,
              to: command.input.to,
              actor: command.input.actor || 'user',
              ...(command.input.reason ? { reason: command.input.reason } : {}),
              ...(command.input.verdict === 'pass' || command.input.verdict === 'fail' ? { verdict: command.input.verdict } : {}),
              ...(command.input.expectedVersion !== undefined ? { expectedVersion: command.input.expectedVersion } : {}),
              ...(command.input.skipRemaining ? { skipRemaining: true, skipReason: command.input.skipReason } : {}),
              ...(command.input.allowOpenRound ? { allowOpenRound: true } : {}),
              ...(command.input.completion ? { completion: command.input.completion } : {}),
              ...(command.input.releaseRecord ? { releaseRecord: command.input.releaseRecord } : {}),
            })
            break
          case 'project.workflows': {
            // 与工具层 alflow_set_project_workflows 同一口径：模板必须已存在；默认流程必须在列表里。
            // workflowIds 不是数组时交给 setProjectWorkflows 自己报 invalid_workflow_ids。
            if (Array.isArray(command.input.workflowIds)) {
              const { state } = await service.snapshot()
              const ids = command.input.workflowIds.map((id) => String(id))
              const project = state.projects.find((p) => p.id === command.input.projectId)
              if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
              const scope = projectScope(project)
              const missing = ids.filter((id) => !state.workflows.some((w) => w.templateId === id))
              if (missing.length) throw new ServiceError(`流程模板不存在：${missing.join('、')}`, 404, 'workflow_not_found')
              const other = ids.filter((id) => {
                const w = state.workflows.find((item) => item.templateId === id)
                return !!w && !workflowInScope(w, scope)
              })
              if (other.length) throw new ServiceError(`流程模板属于其它工作区，不能登记到本项目：${other.join('、')}`, 403, 'workflow_other_workspace')
              const defaultWorkflowId = command.input.defaultWorkflowId ? String(command.input.defaultWorkflowId) : ''
              if (defaultWorkflowId && !ids.includes(defaultWorkflowId)) {
                throw new ServiceError('defaultWorkflowId 必须包含在 workflowIds 里。', 422, 'workflow_not_registered')
              }
            }
            // M-S2：面板命令不认调用会话——actorSessionId 只由工具层传，界面传什么都不能冒充归属。
            const { actorSessionId: _workflowsActorSessionId, ...workflowsInput } =
              command.input as Parameters<WorkbenchService['setProjectWorkflows']>[0]
            result = await service.setProjectWorkflows({ ...workflowsInput, actor: command.input.actor || 'user' })
            break
          }
          case 'automation.list': {
            const { state } = await service.snapshot()
            const project = state.projects.find((item) => item.id === command.input.projectId)
            if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            result = await readProjectAutomations(ctx, project)
            break
          }
          case 'automation.prompt': {
            // #24 FR-13.2：prompt 全文按需读——scheduleId 必须已绑定本项目，未绑定 → schedule_not_bound（422）。
            const { state } = await service.snapshot()
            const project = state.projects.find((item) => item.id === command.input.projectId)
            if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            const promptResult = await readAutomationPrompt(ctx, project, String(command.input.scheduleId ?? ''))
            if (!promptResult.ok) throw new ServiceError(promptResult.message, 422, promptResult.code)
            result = { prompt: promptResult.prompt }
            break
          }
          case 'automation.bind':
            // M-S2：同上，面板不能自带 actorSessionId。
            {
              const { actorSessionId: _automationActorSessionId, ...automationInput } =
                command.input as Parameters<WorkbenchService['setProjectAutomation']>[0]
              // #163 §4.4 ③：面板绑定前，宿主从 schedule 目录的 target.sessionId 补齐自动化会话登记；
              // 现有面板动作即用户确认（不新增 UI），alflow_bind_automation 保持 host_confirmation_required。
              if (automationInput.sessionId !== undefined && typeof automationInput.sessionId !== 'string') {
                throw new ServiceError('sessionId 必须是字符串（平台会话 id 原样）。', 422, 'invalid_session_id')
              }
              const scheduleId = String(automationInput.scheduleId ?? '').trim().slice(0, 120)
              let nextSessionId = automationInput.sessionId as string | undefined
              if (automationInput.remove !== true && scheduleId) {
                const { state } = await service.snapshot()
                const current = state.projects.find((p) => p.id === automationInput.projectId)
                if (current) {
                  const existing = (current.automations ?? []).find((a) => a.scheduleId === scheduleId)
                  // ② 已有绑定 sessionId 由 service 保留；只有显式未传且本地没有时，才走 ③ 目录回退。
                  if (nextSessionId === undefined && !existing?.sessionId) {
                    try {
                      const entries = await PlatformServices.schedule(ctx)?.catalog?.()
                      const target = entries?.find((e) => e.id === scheduleId)?.target?.sessionId?.trim().slice(0, 128)
                      if (target) nextSessionId = target
                    } catch {
                      // 目录不可用 → 绑定照存，sessionPending=true（不静默成功）。
                    }
                  }
                  if (typeof nextSessionId === 'string' && nextSessionId.trim()) {
                    const candidate = nextSessionId.trim().slice(0, 128)
                    // 冲突类 id（票 owner / 子代理 / 别的项目的自动化会话）交给 service 报 automation_session_conflict。
                    if (!automationSessionRegistrationConflict(state, automationInput.projectId, candidate, undefined)) {
                      const problem = await checkAutomationSessionId(ctx, scheduleId, candidate)
                      if (problem) throw new ServiceError(problem.message, 422, problem.code)
                    }
                  }
                }
              }
              result = await service.setProjectAutomation({
                ...automationInput,
                ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
                actor: command.input.actor || 'user',
              })
              // 绑定 / 清空 / 解绑后同步 guard 的同步快路径（立即生效）。
              syncAutomationSessions(automationSessions, (await service.snapshot()).state)
            }
            break
          case 'automation.setActive': {
            // L-S3：按项目校验归属——只能启停本项目绑定过的 scheduleId（不在绑定里 → schedule_not_bound 422）。
            const { state } = await service.snapshot()
            const project = state.projects.find((p) => p.id === command.input.projectId)
            if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            const toggled = await setAutomationActive(
              ctx,
              command.input.scheduleId,
              command.input.active === true,
              project,
            )
            if (!toggled.ok && toggled.code === 'schedule_not_bound') {
              throw new ServiceError(toggled.message ?? '这个定时任务没有绑定到当前项目。', 422, toggled.code)
            }
            result = toggled
            break
          }
          case 'ticket.targets':
            result = await service.legalTargets(command.input.ticketId)
            break
          case 'ticket.comment':
            result = await service.comment(command.input.ticketId, command.input.text, command.input.actor)
            break
          case 'session.bind': {
            // R3-2（#23）：面板的 session.bind 是用户显式改绑（宿主授权），可以越过「原绑定冲突」；
            // 跨项目归属校验仍然生效（不能把别的项目的会话绑到本项目的票上）。
            // #77 R1-1：目标会话必须可解析；空 sessionId 沿用服务层「sessionId 不能为空」的既有校验
            // （session.bind / bindSession 没有解绑语义，不因新增校验而引入）。
            const sessionId = command.input.sessionId
            if (sessionId) {
              const target = PlatformServices.agents(ctx)?.get?.(sessionId)
              if (!target) {
                throw new ServiceError('目标会话不存在或已结束，不能绑定为编排会话。', 404, 'session_not_found')
              }
              // #77 R1-2：子代理 origin（含尚未写进 nodeSessions 的派发中 / 嵌套子代理）一律拒绝。
              const header = target.session?.header
              // #114：rewind 子会话接替源会话（同一段对话的新 id），不是子代理，允许绑定。
              if (header?.origin === 'subagent' || (!!header?.parentSession && header.origin !== 'rewind')) {
                throw new ServiceError('这是节点子代理的会话，不能绑定为编排会话。', 422, 'subagent_session')
              }
            }
            // #55 SR-M1：同时带本机设备 id，否则 executionDeviceId 守门在这条路径上整体失效；
            // 读不到就留空，service 会跳过 executionDeviceId 已设置的票。
            let localDeviceId: string | undefined
            result = await service.bindSession(command.input.ticketId, sessionId, {
              hostAuthorized: true,
              ...(localDeviceId ? { localDeviceId } : {}),
            })
            if (sessionId) mainSessions.add(sessionId)
            break
          }
          case 'ticket.dispatch':
            result = await service.dispatch(command.input)
            break
          case 'ticket.recordResult':
            result = await service.recordResult(command.input)
            break
          case 'ticket.bindChild':
            result = await service.bindNodeChild(command.input.ticketId, command.input.nodeId, command.input.childSessionId)
            // 子代理会话刚绑上：如果这张票设了执行模式（plan / 目标），立刻给它应用上。
            void syncTicketModes(sessionDeps).catch((error) => console.error('[alflow-workbench] 执行模式应用失败：', error))
            break
          case 'ticket.reply':
            {
              // #142 安全审查 B-1：宿主 ticket.reply 命令 = 真实用户渠道（面板 / 跨设备 / IM 机器人渠道）。
              const userReply = { ...command.input, actor: { kind: 'user' as const } }
              let delivered = false
              if (!delivered) result = await replyToTicket(sessionDeps, userReply)
            }
            break
          case 'ticket.redispatch': {
            const r = await service.redispatchNode(command.input.ticketId, command.input.nodeId)
            const { state } = await service.snapshot()
            const current = state.tickets.find((t) => t.id === r.ticket.id)
            const step = current?.workflowSteps.find((s) => (s.id || s.name || s.title) === command.input.nodeId)
            const nodeTitle = step?.title || step?.name || command.input.nodeId
            try {
              await replyToTicket(sessionDeps, {
                ticketId: r.ticket.id,
                actor: { kind: 'user' },
                target: 'ticket',
                toBound: true,
                text:
                  `[AlFlow 用户操作 · 重新派发] 节点「${nodeTitle}」上一轮因 Plan 模式受限结束；` +
                  `用户要求重新派发。请根据上一轮计划和当前会话能力自行选择执行模式，再用 alflow_dispatch 重新派发该节点；` +
                  `选择 goal 时同时填写由你判断的 goalObjective。` +
                  `extraBrief 带上一轮已经给出的实施计划，不要重做已完成的调研。`,
              })
            } catch {
              // 指令投递失败不阻塞状态修改；详情页会提示用户检查 main 会话。
            }
            result = r
            break
          }
          case 'ticket.requestDispatch': {
            const r = await service.requestDispatch(command.input.ticketId, command.input.nodeId)
            const { state } = await service.snapshot()
            const current = state.tickets.find((t) => t.id === r.ticket.id)
            const step = current?.workflowSteps.find((s) => (s.id || s.name || s.title) === command.input.nodeId)
            const nodeTitle = step?.title || step?.name || command.input.nodeId
            try {
              await replyToTicket(sessionDeps, {
                ticketId: r.ticket.id,
                actor: { kind: 'user' },
                target: 'ticket',
                text:
                  `[AlFlow 用户操作 · 请求派发] 任务 #${r.ticket.number}「${r.ticket.title}」当前在节点「${nodeTitle}」，` +
                  `但还没有子代理轮次。请用 alflow_dispatch 派发该节点；如果环境未准备好，先 alflow_prepare_worktree。`,
              })
            } catch {
              // 投递失败不阻塞状态修改；详情页会提示用户检查 main 会话。
            }
            result = r
            break
          }
          case 'ticket.requestDeploy': {
            const r = await service.requestDeploy(command.input.ticketId, command.input.targetId)
            const { state } = await service.snapshot()
            const current = state.tickets.find((t) => t.id === r.ticket.id)
            const project = state.projects.find((p) => p.id === current?.projectId)
            const build = project?.delivery?.build
            let notified = true
            try {
              await replyToTicket(sessionDeps, {
                ticketId: r.ticket.id,
                actor: { kind: 'user' },
                target: 'ticket',
                text:
                  `[AlFlow 用户操作 · 请求打包部署] 任务 #${r.ticket.number}「${r.ticket.title}」\n` +
                  `目标：${r.target.label || r.target.id}（${r.target.kind}）\n` +
                  `设备：${r.target.deviceSerial || '未配置'}\n` +
                  `构建：${build?.command || '未配置'}${build?.artifact ? `（产物 ${build.artifact}）` : ''}\n` +
                  `构建环境变量：${build?.env ? JSON.stringify(build.env) : '未配置'}\n` +
                  `安装：${r.target.installCommand || '未配置'}\n` +
                  `版本：${r.target.versionCommand || '未配置'}\n` +
                  `这是用户真机 / 模拟器验证：构建时按上面的环境变量连线上（通常是 API_BASE / WEB_BASE），不要连本地。\n` +
                  `如果还没有 worktree，先调用 alflow_prepare_worktree；` +
                  `然后把这张票的代码打包并部署到该目标：先构建，构建后调用 alflow_record_build 记录 commit / 版本 / 产物 hash，再安装；` +
                  `部署后读取版本/commit，确认是否包含本任务；完成后在任务详情点「重新验证」或调用 alflow_verify_delivery。` +
                  `如果环境没准备好（worktree / 设备 / 构建命令缺失），先说明缺什么，不要假装部署成功。`,
              })
            } catch {
              notified = false
            }
            result = { ...r, notified }
            break
          }
          case 'ticket.setWaitReason':
            result = await service.setWaitReason(
              command.input.ticketId,
              command.input.reason,
              command.input.note ?? '',
            )
            break
          case 'ticket.bindCreator':
            // 低-4：面板「绑定当前会话」是用户显式动作（与 session.bind 同口径的宿主授权），
            // 首次写 sessionId 时仍走 bindSession 的跨项目归属 / 子代理校验（不再绕过）。
            result = await service.bindCreator(command.input.ticketId, command.input.sessionId, 'user', { hostAuthorized: true })
            break
          case 'ticket.rebind': {
            // #142：改绑给当前会话（用户在工作台面板显式确认）。不受 ticket_already_bound 限制；
            // 目标会话必须可解析且不是子代理（rewind 子会话接替源会话，允许）。
            const sessionId = command.input.sessionId
            const target = sessionId ? PlatformServices.agents(ctx)?.get?.(sessionId) : undefined
            if (!sessionId || !target) {
              throw new ServiceError('目标会话不存在或已结束，不能改绑为票 owner。', 404, 'session_not_found')
            }
            const header = target.session?.header
            if (header?.origin === 'subagent' || (!!header?.parentSession && header.origin !== 'rewind')) {
              throw new ServiceError('这是子代理会话，不能改绑为票 owner。', 422, 'subagent_session')
            }
            let localDeviceId: string | undefined
            const rebound = await service.rebindTicket(command.input.ticketId, sessionId, {
              ...(localDeviceId ? { localDeviceId } : {}),
            })
            mainSessions.add(sessionId)
            result = { ok: true, ticket: rebound }
            break
          }
          case 'ticket.setMode':
            result = await setModeAndApply(sessionDeps, { ...command.input, actor: 'user' })
            break
          case 'ticket.applyMode':
            result = { applied: await applyModeToTicket(sessionDeps, { ...command.input, force: true }) }
            break
          case 'ticket.modeStatus':
            result = await modeStatus(sessionDeps, command.input)
            break
          case 'project.update':
            result = await service.updateProject(command.input)
            break
          case 'project.migrateWorktrees':
            result = await service.migrateProjectWorktrees(command.input.projectId)
            break
          case 'project.clone':
            result = await service.cloneProject(command.input.projectId, command.input.parentDir)
            break
          case 'ticket.prepareWorktree':
            result = await service.prepareWorktree(command.input.ticketId, undefined, {
              syncBase: command.input.syncBase !== false,
              allowStaleBase: command.input.allowStaleBase === true,
              ...(command.input.fromBranch ? { fromBranch: command.input.fromBranch } : {}),
              ...(command.input.expectedCommit ? { expectedCommit: command.input.expectedCommit } : {}),
            })
            break
          case 'project.setSetup':
            result = await service.updateProject({ id: command.input.projectId, setupCommands: command.input.setupCommands })
            break
          case 'secrets.list':
            result = { keys: await secrets.keys(command.input.projectId) }
            break
          case 'secrets.set':
            // UI 与工具共用 service 入口：写 secret 必有一条只记 key 的审计活动。
            result = await service.setEnvSecrets(command.input.projectId, command.input.values, 'user')
            break
          case 'secrets.delete':
            result = await service.deleteEnvSecrets(command.input.projectId, 'user')
            break
          case 'secrets.export':
            result = await service.exportSecrets(command.input.projectId, command.input.passphrase)
            break
          case 'secrets.import':
            result = await service.importSecrets(command.input.file, command.input.passphrase, 'user')
            break
          case 'inbox.list':
            // 用户收件箱语义：只回 user pending；默认未读筛选兼容旧客户端。
            result = await service.listInbox({ recipient: 'user', scope: 'pending', unreadOnly: command.input.unreadOnly !== false })
            break
          case 'inbox.markRead':
            // 用户渠道读动作：只标 user 消息 read，绝不改变 status、不碰 main/log。
            result = await service.markUserInboxRead(command.input.ids ?? 'all')
            break
          case 'inbox.ack':
            // 用户显式 ack：仅 user 渠道命令；不注册为 alflow_* 工具，不新增 web/H5 写接口。
            result = await service.ackUserMessage(command.input.id, 'user')
            break
          case 'settings.get':
            result = await service.getSettings()
            break
          case 'settings.update':
            result = await service.updateSettings({
              ...(command.input.diskWarnBytes !== undefined ? { diskWarnBytes: command.input.diskWarnBytes } : {}),
              ...(command.input.cleanupAfterDays !== undefined ? { cleanupAfterDays: command.input.cleanupAfterDays } : {}),
              ...(command.input.syncEnabled !== undefined ? { syncEnabled: command.input.syncEnabled } : {}),
              ...(command.input.syncServerUrl !== undefined ? { syncServerUrl: command.input.syncServerUrl } : {}),
              // #9 D3：P0-1 未绑定超时 / P1-6 对账模式（只告警不杀）原先没有写入通道。
              ...(command.input.unboundRoundExpireMs !== undefined ? { unboundRoundExpireMs: command.input.unboundRoundExpireMs } : {}),
              ...(command.input.envReconcileMode !== undefined ? { envReconcileMode: command.input.envReconcileMode } : {}),
              // #80：并发闸门上限（设置即下一周期生效，不需重启）；null 恢复默认 6。
              ...(command.input.maxConcurrentDispatches !== undefined
                ? { maxConcurrentDispatches: command.input.maxConcurrentDispatches }
                : {}),
              ...(command.input.heldReleaseMs !== undefined ? { heldReleaseMs: command.input.heldReleaseMs } : {}),
              // #155：AI 介入频率（全局，本机 WorkbenchSettings）；null 恢复默认。
              ...(command.input.aiIntervention !== undefined ? { aiIntervention: command.input.aiIntervention } : {}),
            })
            break
          case 'runtime.state':
            result = {
              ...(await runtimeRecovery.state()),
              update: await hotUpdates.current(),
              autoUpdate: autoUpdates.status(),
            }
            break
          case 'workbench.checkUpdate':
            result = await autoUpdates.checkNow()
            break
          case 'workbench.confirmUpdate':
            result = await autoUpdates.confirmUpdate()
            break
          case 'workbench.chooseRestart': {
            const mode = command.input.mode
            if (mode !== 'now' && mode !== 'when_idle') {
              throw new ServiceError('重启方式只能是 now 或 when_idle。', 422, 'invalid_restart_mode')
            }
            result = await autoUpdates.chooseRestart(mode)
            break
          }
          case 'workbench.restartFailed':
            result = autoUpdates.markRestartFailed(
              typeof command.input.message === 'string' ? command.input.message.slice(0, 500) : undefined,
            )
            break
          case 'workbench.restartViaShell': {
            // #138：当前 DSH 桌面没有 restartHarness 桥。应用可能叫 DSH Desktop，也可能叫
            // DeepSeek Harness；从 Host 自身 Electron 路径和父进程 PID 定位真实目标，避免写死旧名称。
            // 先返回 ok 再执行（命令响应要先回到面板），detached Shell 在 Host 退出后继续退出并拉起应用。
            const planned = planMacDesktopRestart()
            if (!planned.ok) {
              result = { ok: false, error: planned.error }
              break
            }
            const { plan } = planned
            const child = spawn(plan.executable, plan.args, { detached: true, stdio: 'ignore' })
            const spawned = await new Promise<{ ok: true } | { ok: false; error: string }>((resolve) => {
              child.once('error', (error) => resolve({ ok: false, error: error.message }))
              child.once('spawn', () => {
                child.unref()
                resolve({ ok: true })
              })
            })
            if (!spawned.ok) {
              console.warn('[alflow-workbench] restartViaShell 拉起失败：', spawned.error)
              result = { ok: false, error: `无法启动 DSH 重启进程：${spawned.error}` }
              break
            }
            console.log(`[alflow-workbench] 已请求重启 ${plan.appName}（PID ${plan.parentPid}，应用路径 ${plan.appPath}）`)
            result = { ok: true, method: 'sigterm+open', platform: osPlatform(), appName: plan.appName }
            break
          }
          case 'workbench.retryRestart':
            result = autoUpdates.retryRestart()
            break
          case 'runtime.confirmSideEffect': {
            const effectId = String(command.input.effectId ?? '').trim()
            const evidence = String(command.input.evidence ?? '').trim()
            if (!effectId || !evidence) throw new ServiceError('确认副作用需要 effectId 和实际证据。', 422, 'runtime_confirmation_invalid')
            if (command.input.outcome !== 'executed' && command.input.outcome !== 'not_executed') {
              throw new ServiceError('确认结果只能是 executed 或 not_executed。', 422, 'runtime_confirmation_invalid')
            }
            const updated = await runtimeRecovery.confirmEffect(effectId, command.input.outcome, evidence)
            if (!updated) throw new ServiceError('没有等待确认的副作用，或它已被其它操作处理。', 409, 'runtime_effect_not_pending')
            result = updated
            break
          }
          case 'runtime.installUpdate': {
            const tgzPath = String(command.input.tgzPath ?? '').trim()
            if (!tgzPath) throw new ServiceError('需要本地更新包的绝对路径。', 422, 'runtime_update_path_required')
            const hmr = hmrForUpdate()
            result = await hotUpdates.installFromPackage({
              tgzPath,
              runningVersion: WORKBENCH_VERSION,
              ...(typeof command.input.expectedSha256 === 'string' && command.input.expectedSha256
                ? { expectedSha256: command.input.expectedSha256 }
                : {}),
              ...(hmr ? { hmr } : {}),
            })
            break
          }
          case 'disk.scan':
            result = await service.scanDisk()
            break
          case 'disk.candidates':
            result = await service.listCleanupCandidates(command.input.projectId)
            break
          case 'disk.cleanup': {
            const outcome = await service.cleanupWorktrees({ ticketIds: command.input.ticketIds, force: command.input.force === true, actor: 'user' })
            for (const ticket of outcome.cleaned) await dropDocsCache(service, ticket.projectId, ticket.id)
            result = outcome
            break
          }
          case 'disk.cleanupAll': {
            const outcome = await service.cleanupAllWorktrees({ projectId: command.input.projectId, force: command.input.force === true, actor: 'user' })
            for (const ticket of outcome.cleaned) await dropDocsCache(service, ticket.projectId, ticket.id)
            result = outcome
            break
          }
          case 'project.setEnvTemplate':
            result = await service.setProjectEnvTemplate(command.input.projectId, command.input.template)
            break
          case 'ticket.setEnvTemplate':
            result = await service.setTicketEnvTemplate(command.input.ticketId, command.input.template)
            break
          case 'project.setDelivery':
            result = await service.setProjectDelivery(command.input.projectId, command.input.config)
            break
          case 'project.setRepo':
            result = await service.updateProject({
              id: command.input.projectId,
              repoPath: command.input.repoPath,
              ...(command.input.worktreesRoot !== undefined ? { worktreesRoot: command.input.worktreesRoot } : {}),
              ...(command.input.baseBranch !== undefined ? { baseBranch: command.input.baseBranch, releaseBranch: command.input.baseBranch } : {}),
            })
            break
          case 'project.setEvidencePolicy':
            result = await service.setProjectEvidencePolicy(command.input.projectId, command.input.alternativeEvidence, { actor: 'user' })
            break
          case 'ticket.verifyDelivery':
            result = await service.verifyTicketDelivery(command.input.ticketId, { actor: 'user', quiet: command.input.quiet === true })
            break
          case 'env.acquire':
            result = await service.acquireEnv(command.input.ticketId, {
              ...(command.input.device ? { device: command.input.device } : {}),
              online: command.input.online === true,
              actor: 'user',
            })
            break
          case 'env.release':
            result = await service.releaseEnv(command.input.ticketId, { actor: 'user' })
            break
          case 'env.keep':
            result = await service.setEnvKeep(command.input.ticketId, command.input.keep === true)
            break
          case 'env.status':
            result = await service.envStatus(command.input)
            break
          case 'ticket.remotePreview.run':
            result = await service.remotePreviewRun(command.input.ticketId, {
              ...(command.input.trigger ? { trigger: command.input.trigger } : {}),
            })
            break
          case 'ticket.remotePreview.expire':
            result = await service.remotePreviewExpire(command.input.ticketId)
            break
          case 'device.list':
            result = await service.listDevices()
            break
          case 'device.discover':
            result = await service.discoverDevices(
              typeof command.input.projectId === 'string' && command.input.projectId.trim()
                ? command.input.projectId.trim()
                : undefined,
            )
            break
          case 'device.register':
            result = await service.registerDevice(command.input)
            break
          case 'device.remove':
            result = await service.removeDevice(command.input.id)
            break
          case 'env.scan':
            result = await service.scanEnv()
            break
          case 'ticket.mergeCheck':
            result = await service.mergeCheck(command.input.ticketId)
            break
          case 'ticket.merge':
            result = await service.merge(command.input.ticketId, command.input.mode ?? 'no-ff', { force: command.input.force === true })
            break
          case 'ticket.mergeAbort':
            result = await service.mergeAbort(command.input.ticketId)
            break
          case 'ticket.deployPreview':
            result = await service.deployPreview(command.input.ticketId, {
              actor: 'user',
              ...(command.input.device ? { device: command.input.device } : {}),
            })
            break
          case 'ticket.decideAcceptance':
            result = await service.decideUserAcceptance(command.input.ticketId, command.input.decision, command.input.note, command.input.to)
            break
          case 'ticket.prepareRelease':
            result = await service.prepareReleasePlan(command.input.ticketId, 'user')
            break
          case 'ticket.decideReleaseApproval':
            result = await service.decideReleaseApproval(
              command.input.ticketId,
              command.input.decision,
              command.input.note,
              command.input.to,
            )
            break
          case 'ticket.executeRelease':
            {
              const effects = new Map<string, string>()
              result = await service.executeProductionRelease(command.input.ticketId, 'release-broker', {
                beforeTarget: async ({ ticketId, projectId, planHash, commit, target }) => {
                },
                afterTarget: async ({ targetId, status }) => {
                },
              })
            }
            break
          case 'ticket.confirmReleaseTarget':
            result = await service.confirmReleaseTarget(
              command.input.ticketId,
              command.input.targetId,
              command.input.status,
              command.input.evidence,
            )
            break
          case 'ticket.revertMerge':
            result = await service.revertMergedCommit(command.input.ticketId, command.input.reason, 'user')
            break
          case 'ticket.rollbackRelease':
            result = await service.rollbackProductionRelease(command.input.ticketId, command.input.reason, 'user')
            break
          case 'ticket.deployCheck':
            result = await service.deployCheck(command.input.ticketId, command.input.rev ? { rev: command.input.rev } : {})
            break
          case 'ticket.recordDeploy':
            result = await service.recordDeploy(command.input.ticketId, command.input.summary, 'main', {
              ...(command.input.rev ? { rev: command.input.rev } : {}),
              ...(command.input.artifactMd5 ? { artifactMd5: command.input.artifactMd5 } : {}),
              ...(command.input.environment ? { environment: command.input.environment } : {}),
            })
            break
          case 'ticket.update':
            result = await service.updateTicket(command.input.ticketId, command.input.patch)
            break
          case 'ticket.archive':
            result = await service.setTicketArchived(command.input.ticketId, command.input.archived)
            break
          case 'ticket.delete': {
            const before = (await service.snapshot()).state.tickets.find((t) => t.id === command.input.ticketId)
            result = await service.deleteTicket(command.input.ticketId)
            // 文档缓存按票分目录：删票连带删除（PRD §3.10）。
            if (before?.projectId) await dropDocsCache(service, before.projectId, before.id)
            break
          }
          case 'ticket.readNodeSession': {
            const nodeId: string = command.input.nodeId
            const wantRound = typeof command.input.round === 'number' ? command.input.round : undefined
            const { state } = await service.snapshot()
            let ticket = state.tickets.find((t) => t.id === command.input.ticketId)
            // 不传 round 或 round 等于最新一轮 → 读 nodeSessions；否则读 nodeHistory 里被取代的那一轮。
            const pick = () => {
              const latest = ticket?.nodeSessions?.[nodeId]
              if (wantRound === undefined || wantRound === latest?.round) return latest
              return ticket?.nodeHistory?.find((h) => h.nodeId === nodeId && h.round === wantRound)
            }
            let ref = pick()
            const query = PlatformServices.sessionQuery(ctx)
            const subagents = PlatformServices.subagents(ctx)
            // 历史里还没有这一轮（老票在 nodeHistory 出现前就被覆盖）：按活动流找回一次再读。
            if (!ref?.sessionId && wantRound !== undefined && ticket) {
              const target = ticket
              await backfillRounds({
                ticket: target,
                activities: state.activities.filter((a) => a.ticketId === target.id),
                sources: { query, subagents },
                taken: knownSessionIds(state.tickets),
                remember: (round) => service.rememberNodeRound(target.id, round),
              })
              const after = await service.snapshot()
              ticket = after.state.tickets.find((t) => t.id === command.input.ticketId)
              ref = pick()
            }
            if (!ref?.sessionId) {
              throw new ServiceError(
                wantRound === undefined ? '该节点还没有绑定子代理会话。' : `第 ${wantRound} 轮的会话记录找不到了（平台会话目录里没有它）。`,
                404,
                'no_child_session',
              )
            }
            if (!query) throw new ServiceError('宿主没有提供 sessionQuery。', 503, 'service_unavailable')
            let r: Awaited<ReturnType<typeof readChildSurface>>
            try {
              r = await readChildSurface({ child: ref.sessionId, parentSessionId: ticket?.sessionId, query, subagents })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              if (!/session\s+"[^"]+"\s+not found|SESSION_QUERY_SESSION_NOT_FOUND|session\/not-found/i.test(message)) throw error
              // 块外默认 + 块内赋值：开源版只说本机找不到记录。
              let unavailableText = '当前设备找不到这一轮的会话记录：原工作区 / 会话已被删除。任务本身和历史摘要不受影响。'
              throw new ServiceError(
                unavailableText,
                404,
                'child_session_unavailable',
              )
            }
            if (r.resolvedFromLabel && ref === ticket?.nodeSessions?.[nodeId]) await service.bindNodeChild(command.input.ticketId, nodeId, r.sessionId)
            // 默认只给可读 transcript（原始事件日志很大）；raw=true 才带 surface（调试用）。
            result = {
              nodeId,
              round: ref.round,
              agentName: ref.agentName,
              sessionId: r.sessionId,
              transcript: parseTranscript(r.surface),
              ...(command.input.raw ? { surface: r.surface } : {}),
            }
            break
          }
          case 'tickets.executionStatuses': {
            // 看板 / 列表 / 详情共用的执行状态：与 ticket.nodeRounds 走同一套
            // classifyStopStatus + deriveExecutionStatus，避免列表和详情各猜各的。
            const ids = Array.isArray(command.input.ticketIds) ? command.input.ticketIds.slice(0, 100) : []
            const { state } = await service.snapshot()
            const agents = PlatformServices.agents(ctx)
            const query = PlatformServices.sessionQuery(ctx)
            const out: Record<string, TicketExecutionStatus> = {}
            for (const id of ids) {
              const ticket = state.tickets.find((t) => t.id === id)
              if (!ticket || ticket.archived || ticket.status === 'done' || ticket.status === 'cancelled') continue
              const rounds = roundsWithLiveness(ticket, agents)
              const latest = rounds
                .filter((r) => r.nodeId === ticket.status && !r.supersededAt)
                .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0]
              const eventsBySession: Record<string, RoundEvent[] | undefined> = {}
              // 还在跑、或没有结构化 verdict 的轮次需要读平台事件确认是否停在 plan / 用户输入等待态；
              // 已正常 pass/fail 的轮次用 verdict 就够了，避免每 5s 把所有历史会话都读一遍。
              const needsEvents =
                !!latest?.sessionId &&
                (!latest.finishedAt || !latest.verdict)
              if (needsEvents && latest.sessionId && query?.readSession) {
                try {
                  const logData = await readSessionCached(query, latest.sessionId, latest.finishedAt ? 30_000 : 0)
                  eventsBySession[latest.sessionId] = logData?.events as RoundEvent[] | undefined
                } catch {
                  eventsBySession[latest.sessionId] = undefined
                }
              }
              const unreadInbox = (state.inbox ?? []).filter((e) => e.ticketId === ticket.id)
              const status = deriveExecutionStatus({
                ticket,
                rounds,
                eventsBySession,
                unreadInbox,
                obligations: state.obligations,
                children: state.tickets.filter((t) => t.parentId === ticket.id),
              })
              if (status) out[ticket.id] = status
            }
            result = out
            break
          }
          case 'ticket.nodeRounds': {
            // 详情「执行记录」：历史轮次 + 最新一轮；老票缺的轮次在这里按活动流找回并写进 nodeHistory（幂等，只发生在第一次打开）。
            const { state } = await service.snapshot()
            const ticket = state.tickets.find((t) => t.id === command.input.ticketId)
            if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
            const backfilled = hostUnderMemoryPressure()
              ? false
              : await backfillRounds({
                  ticket,
                  activities: state.activities.filter((a) => a.ticketId === ticket.id),
                  sources: { query: PlatformServices.sessionQuery(ctx), subagents: PlatformServices.subagents(ctx) },
                  taken: knownSessionIds(state.tickets),
                  remember: (round) => service.rememberNodeRound(ticket.id, round),
                })
            const current = backfilled ? ((await service.snapshot()).state.tickets.find((t) => t.id === ticket.id) ?? ticket) : ticket
            let localDeviceId: string | undefined
            let remoteOwner = false
            let remoteDeviceName: string | undefined
            const rounds = mergeExecutionRecordRounds({
              rounds: roundsWithLiveness(current, PlatformServices.agents(ctx)),
              ticket: current,
              activities: state.activities.filter((a) => a.ticketId === current.id),
              localDeviceId,
            })
            const query = PlatformServices.sessionQuery(ctx)
            const eventsBySession: Record<string, RoundEvent[] | undefined> = {}
            const activeRound = remoteOwner
              ? undefined
              : rounds.filter((r) => r.latest && !r.finishedAt && !r.supersededAt).find((r) => r.nodeId === current.status) ?? rounds.filter((r) => r.latest && !r.finishedAt && !r.supersededAt).at(-1)
            if (activeRound?.sessionId && !activeRound.remote && query?.readSession) {
              try {
                const logData = await readSessionCached(query, activeRound.sessionId)
                eventsBySession[activeRound.sessionId] = logData?.events as RoundEvent[] | undefined
              } catch {
                eventsBySession[activeRound.sessionId] = undefined
              }
            }
            const unreadInbox = (state.inbox ?? []).filter((e) => e.ticketId === current.id)
            const stopStatus = remoteOwner ? undefined : classifyStopStatus({ ticket: current, rounds, eventsBySession, unreadInbox, obligations: state.obligations })
            const executionStatus = remoteOwner
              ? deriveRemoteExecutionStatus({
                  ticket: current,
                  ...(remoteDeviceName ? { deviceName: remoteDeviceName } : {}),
                })
              : deriveExecutionStatus({
                  ticket: current,
                  rounds,
                  eventsBySession,
                  unreadInbox,
                  obligations: state.obligations,
                  children: state.tickets.filter((t) => t.parentId === current.id),
                })
            result = {
              rounds,
              executionRecords: current.executionRecords ?? [],
              activities: state.activities.filter((activity) => activity.ticketId === current.id).sort((a, b) => a.at - b.at),
              backfilled,
              ...(stopStatus ? { stopStatus } : {}),
              ...(executionStatus ? { executionStatus } : {}),
            }
            break
          }
          case 'tickets.liveNodes': {
            // 看板实时行：只读运行中（没 finishedAt）的节点，每个读一次 surface 取最新动作；已完成的走详情按需读。
            const ids = Array.isArray(command.input.ticketIds) ? command.input.ticketIds.slice(0, 50) : []
            const { state } = await service.snapshot()
            const query = PlatformServices.sessionQuery(ctx)
            const subagents = PlatformServices.subagents(ctx)
            const agents = PlatformServices.agents(ctx)
            const out: Record<string, Record<string, LiveNode>> = {}
            for (const id of ids) {
              const ticket = state.tickets.find((t) => t.id === id)
              if (!ticket) continue
              const rounds = roundsWithLiveness(ticket, agents)
              const unreadInbox = (state.inbox ?? []).filter((e) => e.ticketId === ticket.id)
              for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
                if (ref.finishedAt) continue
                if (isOrphanNodeRound(ticket, nodeId, ref, state.activities)) continue
                const liveAgent = ref.sessionId ? agents?.get(ref.sessionId) : undefined
                const processRunning = agents ? agentIsRunning(liveAgent) : true
                const base = {
                  agentName: ref.agentName,
                  round: ref.round,
                  sessionId: ref.sessionId,
                  running: processRunning,
                  state: ref.state,
                  bindPending: ref.bindPending,
                  stuckReason: ref.stuckReason,
                }
                out[id] ??= {}
                if (!ref.sessionId) {
                  out[id][nodeId] = {
                    ...base,
                    running: false,
                    stopKind: 'error_blocked',
                    stopLabel: '异常阻塞',
                    stopDetail: '子代理会话未绑定',
                    lastLine: '等待子代理会话绑定…',
                    lastText: '',
                    toolCalls: 0,
                    errors: 0,
                  }
                  continue
                }
                // 没回写结果不等于还在跑：会话已经不在宿主里就如实标出来，看板不再显示「运行中」。
                if (agents && !processRunning) {
                  let events: RoundEvent[] | undefined
                  if (query?.readSession) {
                    try {
                      events = (await readSessionCached(query, ref.sessionId, 30_000))?.events as RoundEvent[] | undefined
                    } catch {
                      events = undefined
                    }
                  }
                  const stop = classifyStopStatus({
                    ticket,
                    rounds: rounds.filter((r) => r.nodeId === nodeId),
                    eventsBySession: { [ref.sessionId]: events },
                    unreadInbox,
                    obligations: state.obligations,
                  })
                  out[id][nodeId] = {
                    ...base,
                    running: false,
                    ...(stop ? { stopKind: stop.kind, stopLabel: stop.label, stopDetail: stop.detail } : {}),
                    lastLine: stop ? `${stop.label} · ${stop.detail}` : '会话已结束，未回写结果',
                    lastText: '',
                    toolCalls: 0,
                    errors: 0,
                  }
                  continue
                }
                if (!query) {
                  out[id][nodeId] = { ...base, lastLine: '宿主没有提供 sessionQuery。', lastText: '', toolCalls: 0, errors: 0 }
                  continue
                }
                if (hostUnderMemoryPressure()) {
                  out[id][nodeId] = {
                    ...base,
                    lastLine: 'DSH 宿主内存紧张，暂缓读取会话输出',
                    lastText: '',
                    toolCalls: 0,
                    errors: 0,
                  }
                  continue
                }
                try {
                  const r = await readChildSurface({ child: ref.sessionId, parentSessionId: ticket.sessionId, query, subagents })
                  if (r.resolvedFromLabel) await service.bindNodeChild(ticket.id, nodeId, r.sessionId)
                  const t = parseTranscript(r.surface)
                  out[id][nodeId] = {
                    ...base,
                    sessionId: r.sessionId,
                    lastLine: t.lastLine || (t.items.length ? '' : '子代理刚启动，还没有输出…'),
                    lastText: t.lastText,
                    toolCalls: t.toolCalls,
                    errors: t.errors,
                    updatedAt: t.updatedAt,
                  }
                } catch (error) {
                  out[id][nodeId] = { ...base, lastLine: '读取输出失败', lastText: '', toolCalls: 0, errors: 1, error: (error as Error).message }
                }
              }
            }
            result = out
            break
          }
          case 'ticket.undo':
            result = await service.undoTransition(command.input.ticketId)
            break
          case 'ticket.interruptNode': {
            const { state } = await service.snapshot()
            const ticket = state.tickets.find((t) => t.id === command.input.ticketId)
            const ref = ticket?.nodeSessions?.[command.input.nodeId]
            if (!ref?.sessionId) throw new ServiceError('该节点还没有绑定子代理会话。', 404, 'no_child_session')
            if (!ticket?.sessionId) throw new ServiceError('任务还没有编排会话。', 422, 'no_orchestrator')
            const subagents = PlatformServices.subagents(ctx)
            const query = PlatformServices.sessionQuery(ctx)
            const real = (await resolveChildByCatalog(ref.sessionId, ticket.sessionId, { subagents, query })) ?? ref.sessionId
            if (real !== ref.sessionId) await service.bindNodeChild(command.input.ticketId, command.input.nodeId, real)
            if (!subagents) throw new ServiceError('宿主没有提供 subagents。', 503, 'service_unavailable')
            result = { nodeId: command.input.nodeId, sessionId: real, receipt: interruptChild(subagents, real, ticket.sessionId) ?? null }
            break
          }
          case 'project.archive':
            result = await service.setProjectArchived(command.input.projectId, command.input.archived)
            // 恢复归档的项目时把票对齐到项目模板（归档期间可能改过默认模板 / 留过别的模板的票）。
            if (!command.input.archived) await service.alignProjectWorkflows(command.input.projectId)
            break
          case 'ticket.finishNode':
            result = await service.finishNodeRound(command.input.ticketId, command.input.nodeId, command.input.note)
            break
          case 'ticket.continueNode':
            result = await continueTicketNode(sessionDeps, command.input)
            break
          case 'ticket.setParent':
            result = await service.setTicketParent(command.input.ticketId, command.input.parentId ?? null)
            break
          case 'store.import':
            result = await service.importAll(command.input)
            await resyncMainSessions()
            break
          case 'store.exportFile':
            result = await service.exportToFile()
            break
          case 'store.backup':
            result = await service.createBackup(command.input.label)
            break
          case 'store.backups':
            result = await service.listBackups()
            break
          case 'store.restore': {
            if (command.input.confirm !== true) throw new ServiceError('恢复快照会覆盖当前全部数据，需要二次确认。', 428, 'confirm_required')
            result = await service.restoreBackup(command.input.id, { confirm: true })
            // 恢复后 main 会话登记表可能变了，按新状态重建（与启动 / 存储变化同一口径：有效租约 + 绑票会话）。
            await resyncMainSessions()
            break
          }
          case 'workflow.get': {
            const { state } = await service.snapshot()
            const project = command.input.projectId ? state.projects.find((p) => p.id === command.input.projectId) : undefined
            const scope = project ? projectScope(project) : command.input.workspaceId || undefined
            const inScope = (w: (typeof state.workflows)[number]): boolean => !!scope && workflowInScope(w, scope)
            if (!command.input.workflowId) {
              result = state.workflows.filter(inScope).map((w) => ({ templateId: w.templateId, name: w.name, revision: w.revision ?? 1 }))
            } else {
              if (!scope) throw new ServiceError('无法确定模板归属的工作区（缺少 projectId / workspaceId）。', 422, 'workflow_scope_required')
              const w = state.workflows.find((x) => x.templateId === command.input.workflowId)
              if (!w) throw new ServiceError(`模板不存在：${command.input.workflowId}`, 404, 'workflow_not_found')
              if (!inScope(w)) throw new ServiceError(`模板不属于当前工作区：${command.input.workflowId}`, 403, 'workflow_other_workspace')
              result = w
            }
            break
          }
          case 'workflow.edit': {
            // #161：面板直接编辑本工作区模板（不再有面板确认门禁）；作用域由 projectId / workspaceId 解析，
            // 面板传的 actorSessionId 仍忽略（宿主可信路径），不进入会话归属校验。
            const { state } = await service.snapshot()
            const project = command.input.projectId ? state.projects.find((p) => p.id === command.input.projectId) : undefined
            if (command.input.projectId && !project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
            const scope = project ? projectScope(project) : command.input.workspaceId || undefined
            if (!scope) {
              throw new ServiceError('无法确定模板归属的工作区（缺少 projectId / workspaceId），本次未保存。请在本工作区 / 项目里编辑模板。', 422, 'workflow_scope_required')
            }
            result = await service.editWorkflow(command.input.workflowId, command.input.operations, {
              force: command.input.force,
              workspaceId: scope,
              ...(command.input.expectedRevision !== undefined ? { expectedRevision: command.input.expectedRevision } : {}),
              // 面板保存与工具层同一把尺子：强制跑 validator（差异宽限，只拦本次新引入的违规）。
              strict: true,
            })
            break
          }
          case 'ticket.remap':
            result = await service.clearNeedsMapping({
              ticketId: command.input.ticketId,
              ...(command.input.to ? { to: command.input.to } : {}),
              ...(command.input.reason ? { reason: command.input.reason } : {}),
              actor: 'user',
            })
            break
          case 'roles.list':
            result = { projectTypes: roles.projectTypes, roles: await roles.list(command.input.projectTypeId) }
            break
          case 'roles.create':
            try {
              result = await roles.create(command.input)
            } catch (error) {
              throw new ServiceError((error as Error).message, 422, 'invalid_role')
            }
            await roleSkills?.refresh()
            await publishSharedRolesIfSynced()
            break
          case 'roles.update':
            try {
              result = await roles.update(command.input.id, command.input.patch)
            } catch (error) {
              throw new ServiceError((error as Error).message, 422, 'invalid_role')
            }
            await roleSkills?.refresh()
            await publishSharedRolesIfSynced()
            break
          case 'roles.setModel':
            try {
              result = await roles.setModel(command.input.id, command.input.model)
            } catch (error) {
              throw new ServiceError((error as Error).message, 422, 'invalid_role')
            }
            break
          case 'roles.setExecution':
            try {
              result = await roles.setExecution(command.input.id, command.input.newChildDefault)
            } catch (error) {
              throw new ServiceError((error as Error).message, 422, 'invalid_role')
            }
            break
          case 'platform.modelCatalog':
            result = await readPlatformModelCatalog(PlatformServices.sessionController(ctx), modelCatalogServices())
            break
          case 'platform.applyModel': {
            const sessionId = String(command.input.sessionId ?? '')
            if (!sessionId) throw new ServiceError('缺少 sessionId。', 422, 'invalid_session')
            // 新会话刚创建时 agent 可能还没挂到宿主，短暂重试几次。
            let applied: Awaited<ReturnType<typeof applyRoleModelToSession>> | undefined
            for (let attempt = 0; attempt < 5; attempt += 1) {
              applied = await applyRoleModelToSession({
                sessionId,
                model: command.input.model,
                services: {
                  agents: PlatformServices.agents(ctx),
                  ...modelCatalogServices(),
                },
              })
              if (applied.ok || applied.fallback !== 'agent_not_found') break
              await new Promise((resolve) => setTimeout(resolve, 200))
            }
            result = applied
            break
          }
          case 'platform.renameSession': {
            const sessionId = String(command.input.sessionId ?? '').trim()
            const title = String(command.input.title ?? '').trim().slice(0, 120)
            if (!sessionId) throw new ServiceError('缺少 sessionId。', 422, 'invalid_session')
            if (!title) throw new ServiceError('会话标题不能为空。', 422, 'invalid_session_title')
            const controller = PlatformServices.sessionController(ctx)
            if (typeof controller?.rename !== 'function') {
              throw new ServiceError('当前 Desktop 不支持修改会话标题。', 503, 'session_rename_unavailable')
            }
            await controller.rename({ sessionId, title })
            result = { ok: true, sessionId, title }
            break
          }
          case 'platform.promptSession': {
            const sessionId = String(command.input.sessionId ?? '').trim()
            const text = String(command.input.text ?? '').trim()
            if (!sessionId) throw new ServiceError('缺少 sessionId。', 422, 'invalid_session')
            if (!text) throw new ServiceError('初始任务说明不能为空。', 422, 'empty_session_prompt')
            const seedText = isMainRoleSeedText(text)
            // #162：种子已由 session/created 投递过时，其它路径再投同一 skill 种子按幂等成功返回，
            // 保证同一 sessionId 只成功投递一次（老客户端仍调用该 op 也不会重复）。
            if (seedText && intakeSeedLedger.isSent(sessionId)) {
              result = { ok: true, sessionId, deduped: true }
              break
            }
            const controller = PlatformServices.sessionController(ctx)
            if (typeof controller?.prompt !== 'function') {
              throw new ServiceError('当前 Desktop 不支持向新会话投递任务说明。', 503, 'session_prompt_unavailable')
            }
            const delivery = await promptIntakeSeed({
              sessionId,
              text,
              prompt: controller.prompt.bind(controller),
              makeRequestId: () => randomUUID(),
            })
            if (!delivery.accepted) {
              throw new ServiceError(
                `初始任务说明投递失败：${delivery.error ?? '未知原因'}`,
                503,
                'session_prompt_failed',
              )
            }
            result = { ok: true, sessionId, ...(delivery.requestId ? { requestId: delivery.requestId } : {}) }
            if (seedText) {
              intakeSeedLedger.confirm(sessionId)
              intakeSessions.add(sessionId)
            }
            break
          }
          case 'util.image': {
            // 任务详情富文本里的本地图片：只允许图片后缀、≤8MB；相对路径按任务 worktree / 项目仓库 / .dsh-worktrees 解析。
            const rawPath = String(command.input.path ?? '')
            if (!/\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(rawPath)) {
              throw new ServiceError('只支持读取图片文件。', 422, 'invalid_image')
            }
            const found = await resolveTicketFile(service, rawPath, command.input.ticketId)
            if (!found) throw new ServiceError('图片不存在。', 404, 'image_not_found')
            if (found.size > 8 * 1024 * 1024) throw new ServiceError('图片超过 8MB，无法在详情里预览。', 422, 'image_too_large')
            const buffer = await readFile(found.path)
            const ext = (found.path.split('.').pop() ?? 'png').toLowerCase()
            const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`
            result = { dataUrl: `data:${mime};base64,${buffer.toString('base64')}` }
            break
          }
          case 'util.open': {
            const rawPath = String(command.input.path ?? '')
            if (!rawPath) throw new ServiceError('缺少要打开的文件或链接。', 422, 'invalid_path')
            if (/^(https?:|mailto:)/i.test(rawPath)) {
              await openWithSystem(rawPath)
              result = { ok: true, target: rawPath }
              break
            }
            const found = await resolveTicketFile(service, rawPath, command.input.ticketId)
            if (!found) throw new ServiceError('文件不存在。', 404, 'file_not_found')
            await openWithSystem(found.path)
            result = { ok: true, path: found.path }
            break
          }
          case 'util.resolvePath': {
            const rawPath = String(command.input.path ?? '')
            if (!rawPath) throw new ServiceError('缺少要解析的路径。', 422, 'invalid_path')
            if (/^(https?:|mailto:)/i.test(rawPath)) {
              result = { path: rawPath }
              break
            }
            const found = await resolveTicketFile(service, rawPath, command.input.ticketId)
            if (!found) throw new ServiceError('文件不存在。', 404, 'file_not_found')
            result = { path: found.path }
            break
          }
          case 'roles.delete':
            try {
              await roles.delete(command.input.id)
              result = { deleted: command.input.id }
            } catch (error) {
              throw new ServiceError((error as Error).message, 422, 'invalid_role')
            }
            await publishSharedRolesIfSynced()
            break
          case 'node.record':
            result = await service.recordNodeSession(command.input.ticketId, command.input.nodeId, command.input)
            break
          case 'ui.navigate':
            result = await alflowWorkbench.navigate(command.input, {
              source: command.input.source === 'ui' ? 'ui' : 'agent',
              ...(command.input.clientId ? { clientId: command.input.clientId } : {}),
              ...(command.input.waitMs !== undefined ? { waitMs: command.input.waitMs } : {}),
            })
            break
          case 'ui.navigate.next':
            result = await alflowWorkbench.nextNavigation(command.input)
            break
          case 'ui.navigate.ack':
            result = await alflowWorkbench.ackNavigation(command.input)
            break
          case 'ui.status':
            result = await alflowWorkbench.ticketStatus(command.input)
            break
          default:
            throw new ServiceError(`未知操作：${String((command as { op?: unknown })?.op)}`, 400, 'unknown_op')
        }
        // claimMain / bind / 项目工作区或仓库路径变更后，同一进程里的 live Agent
        // 要立刻加减 AlFlow 工具与 skill，不能等到 Agent 重建或宿主重启。
        await alflowVisibility?.syncAll().catch((error) => {
          console.warn(`[alflow-workbench] 命令后会话可见性同步失败：${error instanceof Error ? error.message : String(error)}`)
        })
        const { revision } = await service.snapshot()
        return json({ ok: true, revision, result })
      } catch (error) {
        return fail(error, '命令执行失败。')
      }
    },
  })

  // 内置模板幂等灌入；失败只记日志，不阻塞 apply。
  void service.migrateInbox()
    .then((r) => {
      if (r.backfilled || r.read || r.report.totalLegacy || r.report.generatedUserFacts) {
        console.log(`[alflow-workbench] 消息治理迁移：补 projectId ${r.backfilled} 条，保留用户待办 ${r.report.keptUser} 条，转 main ${r.report.movedToMain} 条，转 log ${r.report.movedToLog} 条，生成当前用户事实 ${r.report.generatedUserFacts} 条`)
      }
    })
    // #130 兜底巡检：启动即按当前事实 reconcile 一次，之后由宿主周期任务调用（幂等、无变化不写盘）。
    .then(() => service.reconcileMessages())
    .catch((error) => console.warn('[alflow-workbench] 消息迁移/reconcile 失败（可重试）：', error))
    .then(() => service.migrateWorkflowWorkspaces())
    .then(() => service.alignAllProjects())
    .then((aligned) => {
      const moved = aligned.filter((x) => x.aligned > 0)
      if (moved.length) console.log(`[alflow-workbench] 流程统一：${moved.map((x) => `${x.projectId} 对齐 ${x.aligned} 张`).join('，')}`)
    })
    .then(() => service.repairStaleNeedsMapping())
    .then((repaired) => {
      if (repaired.cleared) console.log(`[alflow-workbench] 陈旧待映射标记清理：${repaired.cleared} 张`)
    })
    .then(() => service.repairLegacyRounds())
    .then((repaired) => {
      if (repaired.superseded || repaired.unbound) {
        console.log(`[alflow-workbench] 历史轮次修复：superseded ${repaired.superseded}，unbound ${repaired.unbound}`)
      }
    })
    // #30 子任务统一交付存量迁移（幂等）：停在交付节点的子任务转 done，父任务重算自动推进（按本机设备过滤，与 worker 一致）。
    .then(async () => {
      // #30 子任务交付迁移：开源版本机没有设备码，不按执行设备过滤（开源版也没有写入方）。
      let localDeviceId: string | undefined
      return service.migrateSubtaskDelivery({ ...(localDeviceId ? { localDeviceId } : {}) })
    })
    .then((migrated) => {
      if (migrated.converted) {
        console.log(`[alflow-workbench] 子任务统一交付存量转换：${migrated.converted} 张子任务转 done，${migrated.parentsEvaluated} 个父任务已重算自动推进`)
      }
    })
    .catch((error) => console.error('[alflow-workbench] 内置模板加载失败：', error))

  // alflow_* 工具只在宿主提供 tools 服务时注册（headless 测试环境没有）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools', 'sessionQuery'], (scoped) => {
      const get = (name: string) => scoped.get?.(name) ?? ctx.get?.(name)
      registerAlflowTools(scoped.tools, service, mainSessions, { get }, {
        // #35：main 用工具确认 unknown effect；与面板按钮走同一结清路径，审计 decidedBy=main。
        // 运行账本（effectId 半边）不依赖登录，开源版同样注入；只有同步 hold 半边依赖下方闭源引擎。
        runtimeConfirm: (input) => runtimeRecovery.confirmSideEffect(input),
        runtimeUpdate: async (input) => {
          const hmr = hmrForUpdate()
          return hotUpdates.installFromPackage({ ...input, runningVersion: WORKBENCH_VERSION, ...(hmr ? { hmr } : {}) })
        },
        runtimeProbe: async () => hotUpdates.probe({ runningVersion: WORKBENCH_VERSION }),
        hostRunsWorkQueue: true,
        intakeSessions,
        automationSessions,
        gcWorktrees: runHostWorktreeGc,
        onRolesChanged: async () => {
          await roleSkills?.refresh()
        },
        injectBuilder: async (exec, projectId) => {
          const agent = (exec as { agent?: unknown } | undefined)?.agent
          await maybeInjectBuilder(agent, projectId)
        },
      })

      // sessionQuery 必须作为 inject 依赖在这里同步解析并捕获：作用域外（apply 阶段 / 定时器回调）
      // ctx.get 会抛 "cannot get property sessionQuery without inject"，被 lookup 吞掉后变成 undefined，
      // 兜底 / 自动续跑就永远读不到子会话。
      const sessionQuery = PlatformServices.sessionQuery(scoped)
      const log = (message: string) => console.log(`[alflow-workbench] ${message}`)
      const warn = (message: string) => console.warn(`[alflow-workbench] ${message}`)

      // 工具 schema 也必须在 Agent scope 裁剪，guard 只负责调用期二道防线。
      // 每次状态变化后 syncAll；agent/pre-step 再兜底，防止同步导入 / 宿主外部改动漏刷新。
      const visibility = createAlflowVisibilityManager({
        snapshot: () => service.snapshot(),
        agents: () => PlatformServices.agents(scoped),
        resolveAgent: async (sessionId) => (
          await PlatformServices.sessionController(scoped)?.resolveAgent?.(sessionId)
        )?.agent,
        workspacePaths: workspacePathsForVisibility,
        denyTools: ALFLOW_TOOLS,
        log,
        warn,
        onChanged: () => roleSkills?.invalidate(),
      })
      alflowVisibility = visibility
      ctx.effect?.(() => () => {
        visibility.dispose()
        if (alflowVisibility === visibility) alflowVisibility = undefined
      })
      void visibility.syncAll()
        .then(() => {
          // 升级前全局注册留下的 skill catalog 可能仍被 DSH 缓存，启动时统一失效一次。
          roleSkills?.invalidate()
        })
        .catch((error) => warn(`初始化会话可见性失败：${error instanceof Error ? error.message : String(error)}`))

      // D3 兜底结算：监听平台 subagent/end；headless 没有 ctx.on 就跳过。卸载时清定时器与订阅。
      // 运行恢复由 durable runtime 账本驱动；旧 M31 只保留 settlement 事件入口，
      // 不再启动启动补扫或周期补扫。周期读取完整 session 会在超长会话上反复
      // 分配数百 MB，并把 host heap 打满。
      if (typeof ctx.on === 'function') {
        const disposeEffectHook = ctx.on('tools/execute', async (exec: unknown, next: unknown) => {
          const call = exec as ToolEffectExecution
          const agents = PlatformServices.agents(scoped)
          // PTC（run_code）里的嵌套工具调用不保证带 exec.agent；DSH 用
          // AsyncLocalStorage 暴露真实发起者，漏掉它会让 main 的直调绕过去重。
          const agentId = call.agent?.id
            ?? call.agent?.session?.id
            ?? call.agent?.session?.header?.id
            ?? agents?.currentInitiator?.()?.id
            ?? ''
          if (isIntakeBlockedTool(call.name) && agentId && intakeSessions.has(agentId)) {
            const message = '这是新会话的需求澄清阶段：先把目标、范围、约束和验收标准问清楚并等用户确认，再创建任务、派发或推进流程。'
            return {
              isError: true,
              error: { message, info: { code: 'alflow_intake_clarification_required' } },
              content: [{ type: 'text', text: message }],
            }
          }
          const blocked = shouldBlockDirectSubagentCall({
            toolName: call.name,
            args: call.arguments,
            hasPendingHostDispatch: call.name === 'subagent' ? await service.hasPendingHostDispatch(agentId) : false,
          })
          if (blocked) {
            return {
              isError: true,
              error: {
                message: 'AlFlow 节点派发由宿主持久工作项接管；请调用 alflow_dispatch，不要直接调用平台 subagent，避免重复派发。',
                info: { code: 'alflow_host_managed_dispatch' },
              },
              content: [{
                type: 'text',
                text: 'AlFlow 节点派发由宿主持久工作项接管；请调用 alflow_dispatch，不要直接调用平台 subagent，避免重复派发。',
              }],
            }
          }
          return runtimeRecovery.toolWatcher.wrap(
            call,
            next as () => Promise<ToolEffectResult>,
          )
        })
        ctx.effect?.(() => () => {
          if (typeof disposeEffectHook === 'function') disposeEffectHook()
        })
        // 启动时先找回「真实子代理已创建、票面漏绑定」的会话；无需读取完整日志。
        const repairPromise = repairUnboundCurrentRounds({
          service,
          subagents: PlatformServices.subagents(scoped),
          log,
          warn: (msg) => console.warn(`[alflow-workbench] ${msg}`),
        }).then((repaired) => {
          if (repaired.bound > 0) log(`未绑定轮次自动找回：${repaired.bound}/${repaired.inspected}`)
          return repaired
        }).catch((error) => {
          console.warn('[alflow-workbench] 未绑定轮次自动找回失败：', error)
        })
        // 机械编排由宿主持久工作项驱动，不再把 dispatch / advance 交给 main 模型。
        // DSH Desktop 与 DSH NEXT 的插件加载顺序不同：NEXT 会先 apply
        // AlFlow，稍后才加载 subagent 服务。worker 不能因为启动瞬间取不到
        // subagents 就永久禁用；每次派发时动态解析，等平台服务就绪后自动接管。
        const workWorker = createWorkObligationWorker({
          service,
          getAgents: () => PlatformServices.agents(ctx),
          getSessionController: () => PlatformServices.sessionController({ get }),
          getSubagents: () => PlatformServices.subagents(scoped),
          // #157：编排会话可达性改查会话目录（不物化 agent）；内存临界不再探测。
          sessionExists: (sessionId) => sessionExistence.check(sessionId),
          memory: hostMemory,
          leases: agentLeases,
          // #80 审查 r5 B2：陈旧 running 预检需要会话事件（结构化 429）；与 settlement 用同一个 sessionQuery。
          readSession: async (id) => sessionQuery?.readSession?.(id),
          bootAfterMs: 15_000,
          intervalMs: 4_000,
          beforeFirstRun: async () => {
            await repairPromise
            await runtimeRecovery.runOnce()
          },
          log,
          warn: (msg) => console.warn(`[alflow-workbench] ${msg}`),
        })
        ctx.effect?.(() => () => workWorker.dispose())
        const watcher = createSettlementWatcher({
          service,
          on: (handler) => ctx.on!('subagent/end', handler as (info: unknown) => void),
          // #40 F2：按平台短名纠正错绑需要 agents（原绑定是否存活）/ subagents（目录）。
          agents: PlatformServices.agents(ctx),
          subagents: PlatformServices.subagents(ctx),
          readSurface: async (id) => sessionQuery?.readSurface(id),
          readSession: async (id) => sessionQuery?.readSession?.(id),
          sweepAfterMs: null,
          sweepEveryMs: null,
          resume: async () => { await runtimeRecovery.runOnce() },
          log,
        })
        log(`D3 静默结算已就绪：sessionQuery=${sessionQuery ? 'ok' : 'missing'}`)
        ctx.effect?.(() => () => watcher.dispose())
        const sessionEvents = createSessionEventWatcher({
          service,
          on: (handler) => ctx.on!('session/event', handler as unknown as (info: unknown) => void),
          settle: (sessionId) => watcher.settle(sessionId),
          sendCheckpoint: async (sessionId, text) => {
            await sendSessionReply({
              sessionId,
              kind: 'ticket',
              text,
              delivery: 'queue',
              services: {
                sessionController: PlatformServices.sessionController(ctx),
                agents: PlatformServices.agents(ctx),
              },
            })
          },
          readSurface: async (sessionId) => {
            const query = PlatformServices.sessionQuery(ctx)
            return query?.readSurface ? query.readSurface(sessionId) : undefined
          },
          readSession: async (sessionId) => {
            const query = PlatformServices.sessionQuery(ctx)
            return query?.readSession ? query.readSession(sessionId) : undefined
          },
          recordMainReply: async (ticketId, sessionId, text, nodeId) => {
            await service.recordMainReply(ticketId, { sessionId, text, ...(nodeId ? { nodeId } : {}) })
          },
          log,
        })
        ctx.effect?.(() => () => sessionEvents.dispose())
        const disposeRuntimeEvents = ctx.on('session/event', (session, event) => {
          if ((event as { type?: string } | undefined)?.type === 'turn/end') {
            intakeSessions.delete(sessionIdOf(session))
          }
          void runtimeRecovery
            .observeSessionEvent(session, event as Parameters<typeof runtimeRecovery.observeSessionEvent>[1])
            .catch((error: unknown) => console.warn(`[alflow-workbench] 运行检查点失败：${error instanceof Error ? error.message : String(error)}`))
        })
        ctx.effect?.(() => () => {
          if (typeof disposeRuntimeEvents === 'function') disposeRuntimeEvents()
        })
        // #162：原生左侧栏 / 工作台「新建任务」统一由宿主投递一次 /alflow-role-main 种子。
        // session/created 是同步创建通告：监听器同步返回、绝不抛错；投递放到异步里，失败只 warn，
        // 不让投递问题否决或回滚会话创建。只放行普通顶层空白会话（恢复 / fork / side / rewind / 子代理过滤）。
        const deliverIntakeSeed = async (session: unknown): Promise<void> => {
          const sessionId = intakeSessionIdOf(session)
          if (!sessionId || intakeSeedLedger.has(sessionId)) return
          const agents = PlatformServices.agents(scoped)
          const boundary = typeof agents?.turnBoundaryOf === 'function'
            ? agents.turnBoundaryOf(session)
            : undefined
          if (!isIntakeSeedEligible(session, boundary ? { boundary } : {})) return
          const header = intakeSessionHeaderOf(session)
          const workspaceId = resolveIntakeWorkspaceId({
            sessionId,
            ...(header?.workspaceId ? { headerWorkspaceId: header.workspaceId } : {}),
            ...(header?.cwd ? { cwd: header.cwd } : {}),
            registry: PlatformServices.workspaceRegistry(scoped),
            caseInsensitive: process.platform === 'win32',
          })
          if (!workspaceId) return
          // 投递前先占位：同一空白会话复用 / 重复事件不会并发重复投；确定未 accepted 才释放。
          if (!intakeSeedLedger.claim(sessionId)) return
          try {
            const { state } = await service.snapshot()
            // 票面已登记的节点 / 子代理会话兜底过滤（不依赖平台 prompt 的拒绝做业务判断）。
            if (knownSessionIds(state.tickets).has(sessionId)) {
              intakeSeedLedger.release(sessionId)
              return
            }
            const projects = activeProjectsForWorkspace(state.projects, workspaceId)
            const seed = buildIntakeSeedForProjects(projects)
            if (!seed) {
              intakeSeedLedger.release(sessionId)
              return
            }
            const controller = PlatformServices.sessionController(scoped)
            const delivery = await promptIntakeSeed({
              sessionId,
              text: seed,
              ...(typeof controller?.prompt === 'function' ? { prompt: controller.prompt.bind(controller) } : {}),
              makeRequestId: () => randomUUID(),
            })
            if (!delivery.accepted) {
              intakeSeedLedger.release(sessionId)
              warn(`新会话种子投递失败（${sessionId}）：${delivery.error ?? '未知原因'}`)
              return
            }
            intakeSeedLedger.confirm(sessionId)
            intakeSessions.add(sessionId)
          } catch (error) {
            intakeSeedLedger.release(sessionId)
            warn(`新会话种子投递异常（${sessionId}）：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const disposeIntakeSeedCreated = ctx.on('session/created', (session: unknown) => {
          try {
            void deliverIntakeSeed(session).catch((error: unknown) => {
              const sessionId = intakeSessionIdOf(session)
              if (sessionId) intakeSeedLedger.release(sessionId)
              warn(`新会话种子投递异常：${error instanceof Error ? error.message : String(error)}`)
            })
          } catch (error) {
            warn(`session/created 监听失败：${error instanceof Error ? error.message : String(error)}`)
          }
        })
        ctx.effect?.(() => () => {
          if (typeof disposeIntakeSeedCreated === 'function') disposeIntakeSeedCreated()
        })
        // 子代理创建瞬间（第一轮请求发出前）串行切到角色专属模型，避免首轮仍跑父会话默认模型。
        const roleModelHook = createRoleModelHook({
          service,
          on: (handler) => ctx.on!('agent/created', handler as unknown as (info: unknown) => void),
          getSessionController: () => PlatformServices.sessionController({ get }),
          getModelCatalogServices: () => {
            const services = modelCatalogServices({ get })
            const { sessionController: _sessionController, ...catalogServices } = services
            return catalogServices
          },
          onNodeSession: allowNodeSession,
          log,
          warn: (msg) => console.warn(`[alflow-workbench] ${msg}`),
        })
        ctx.effect?.(() => () => roleModelHook.dispose())

        const disposeVisibilityCreated = ctx.on('agent/created', async (info: unknown) => {
          const agent = (info as { agent?: unknown } | undefined)?.agent
          if (!agent) return
          try {
            await visibility.syncAgent(agent)
          } catch (error) {
            warn(`agent/created 会话可见性同步失败：${error instanceof Error ? error.message : String(error)}`)
          }
          try {
            await maybeInjectBuilder(agent)
          } catch (error) {
            warn(`agent/created 注入建模板 skill 失败：${error instanceof Error ? error.message : String(error)}`)
          }
        })
        // #142：会话 rewind 后 id 变化 → 宿主权威改写该旧会话名下所有票的 owner（旧 id 进 sessionAliases，
        // 写 owner_rebound 活动）。fork 是旁支，不自动改绑（owner 留在原会话）。
        const disposeOwnerRebindCreated = ctx.on('agent/created', async (info: unknown) => {
          const agent = (info as { agent?: unknown } | undefined)?.agent
          if (!agent) return
          const header = (agent as { session?: { header?: { id?: string; origin?: string; parentSession?: string } } })
            .session?.header
          if (header?.origin !== 'rewind' || !header.parentSession) return
          const newId = typeof header.id === 'string' ? header.id : undefined
          if (!newId || newId === header.parentSession) return
          try {
            const { changed } = await service.alignOwnerIdentity(newId, [header.parentSession])
            if (changed) mainSessions.add(newId)
          } catch (error) {
            warn(`agent/created owner 改绑失败：${error instanceof Error ? error.message : String(error)}`)
          }
        })
        const disposeVisibilityPreStep = ctx.on('agent/pre-step', async (info: unknown, next: unknown) => {
          const agent = (info as { agent?: unknown } | undefined)?.agent
          if (agent) {
            try {
              await visibility.syncAgent(agent)
            } catch (error) {
              warn(`agent/pre-step 会话可见性同步失败：${error instanceof Error ? error.message : String(error)}`)
            }
          }
          return typeof next === 'function' ? (next as () => unknown)() : undefined
        })
        const disposeVisibilityDisposed = ctx.on('agent/disposed', (info: unknown) => {
          visibility.forgetAgent((info as { agent?: unknown } | undefined)?.agent)
        })
        ctx.effect?.(() => () => {
          if (typeof disposeVisibilityCreated === 'function') disposeVisibilityCreated()
          if (typeof disposeOwnerRebindCreated === 'function') disposeOwnerRebindCreated()
          if (typeof disposeVisibilityPreStep === 'function') disposeVisibilityPreStep()
          if (typeof disposeVisibilityDisposed === 'function') disposeVisibilityDisposed()
        })
      }
    })
  }

  // #59：启动后 10s 先按保留期 GC worktree、再 scanDisk 统计水位；之后每 6h 一轮。
  // 与 alflow_gc_worktrees 共用 runHostWorktreeGc（单飞）；GC 后 service 内部会重扫并自愈告警。
  const runDiskMaintenance = async () => {
    try {
      await runHostWorktreeGc({})
    } catch (error) {
      console.error('[alflow-workbench] worktree 自动 GC 失败：', error)
    }
    try {
      await service.scanDisk()
    } catch (error) {
      console.error('[alflow-workbench] 磁盘巡检失败：', error)
    }
  }
  const diskBoot = setTimeout(() => void runDiskMaintenance(), 10_000)
  diskBoot.unref?.()
  const worktreeGcTimer = setInterval(() => void runDiskMaintenance(), 6 * 60 * 60_000)
  worktreeGcTimer.unref?.()
  // M13 测试环境：每 60s 回收（终态 / 归档 / 空闲 24h / 卡住的 provisioning）+ 放行排队的票；启动后 5s 先跑一次。
  const envScan = () => {
    void service.scanEnv().catch((error) => console.error('[alflow-workbench] 测试环境巡检失败：', error))
    // #130 兜底巡检：每 60s 按当前领域状态 reconcile 收件箱事实（幂等；无变化不写库、不增 revision）。
    void service.reconcileMessages().catch((error) => console.error('[alflow-workbench] 消息条件巡检失败：', error))
    // （#102 发版事实对账已由 #114 B3 挪到下方 releaseFactsScan：5min 独立定时器、仅在有在途发版票时探测。）
  }
  const envTimer = setInterval(envScan, 60_000)
  envTimer.unref?.()
  const envBoot = setTimeout(envScan, 5_000)
  envBoot.unref?.()
  // #114 B3：发版事实对账独立定时器，60s → 5min；且只在存在「在途发版票」时才真的探测
  // （runReleaseFactsReconciliation 先看候选，无候选直接 return，不发网络请求、不写票）。
  const releaseFactsScan = () => {
    void runReleaseFactsReconciliation({ service }).catch((error) => console.error('[alflow-workbench] 发版事实对账失败：', error))
  }
  const releaseFactsTimer = setInterval(releaseFactsScan, RELEASE_FACTS_INTERVAL_MS)
  releaseFactsTimer.unref?.()
  const releaseFactsBoot = setTimeout(releaseFactsScan, 5_000)
  releaseFactsBoot.unref?.()
  // #102 · C：持久化回读（30s 后只读回读一次；不一致记 persist_lost + 重放本方写入）。
  const persistCheckScheduler = createPersistCheckScheduler({
    readStatus: async (ticketId) => (await service.snapshot()).state.tickets.find((t) => t.id === ticketId)?.status,
    onPersistLost: (hint, actualStatus) => service.recordPersistLost(hint, actualStatus),
    onPersistSuperseded: (hint, actualStatus) => service.recordPersistSuperseded(hint, actualStatus),
    warn: (message) => console.warn(`[alflow-workbench] ${message}`),
  })
  service.setPersistCheckScheduler((task) => persistCheckScheduler.schedule(task))
  // #102 · C：record_deploy 成功后立即（非阻塞）做一次发版事实对账。
  service.setReleaseDeployReconciler((ticketId) => {
    void runReleaseFactsReconciliation({ service, ticketId }).catch((error) => console.error('[alflow-workbench] 发版事实对账失败：', error))
  })
  // 执行模式巡检：每 15s 把「设了 plan / 目标模式」的票上、还没应用的运行中节点会话补上（幂等靠 modeApplied）。
  const modeScan = () => void syncTicketModes(sessionDeps).catch((error) => console.error('[alflow-workbench] 执行模式巡检失败：', error))
  const modeTimer = setInterval(modeScan, 15_000)
  modeTimer.unref?.()
  ctx.effect?.(() => () => {
    clearTimeout(diskBoot)
    clearInterval(worktreeGcTimer)
    clearInterval(envTimer)
    clearTimeout(envBoot)
    clearInterval(releaseFactsTimer)
    clearTimeout(releaseFactsBoot)
    clearInterval(modeTimer)
    persistCheckScheduler.dispose()
  })
}
