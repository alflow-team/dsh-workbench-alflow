// 领域服务：所有会改数据的操作都从这里进，保证"唯一写入口"。
// 每个操作 = 一次 store.update，状态与 Activity 同一次原子写。

import { createHash, randomUUID } from 'node:crypto'
import { exec, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mergeUsage } from './usage'
import {
  AGENT_MESSAGE_KIND_LABEL,
  AGENT_MESSAGE_KINDS,
  AGENT_MESSAGE_UNREAD_MAX,
  CLEANUP_IDLE_MS,
  DEFAULT_DISK_WARN_BYTES,
  MAX_CLEANUP_DAYS,
  MIN_CLEANUP_DAYS,
  ENV_HOLDER_IDLE_WARN_MS,
  ENV_IDLE_RECLAIM_MS,
  ENV_PROVISION_TIMEOUT_MS,
  MIN_DISK_WARN_BYTES,
  formatBytes,
  normalizeDispatchQueueAlertAfterMs,
  normalizeDiskWarnBytes,
  normalizeHeldReleaseMs,
  HELD_RELEASE_MS,
  normalizeEnvReconcileMode,
  normalizeOrchestratorOrphanAfterMs,
  normalizeOrchestratorProbeIntervalMs,
  normalizeResultOutputs,
  normalizeUnboundRoundExpireMs,
  MIN_UNBOUND_ROUND_EXPIRE_MS,
  MAX_UNBOUND_ROUND_EXPIRE_MS,
  stepRequiresEnv,
  RECOVER_BACKOFF_MS,
  STALE_RUNNING_EXPIRE_MS,
  UNBOUND_ROUND_EXPIRE_MS,
  NOTIFY_MERGE_WINDOW_MS,
  type Activity,
  type AgentMessageKind,
  type EnvExclusiveResource,
  type InboxEvent,
  type InboxMigrationReport,
  type MainLease,
  type Project,
  type Store,
  type Ticket,
  type TaskEnvelope,
  type WorkbenchSettings,
  type WorkflowDef,
  type WorkflowEdge,
  type WorkflowStepDef,
  type NodeChildAdoptionOutcome,
  type NodeSessionRef,
  type NodeRound,
  type ExecutionRecord,
  type RemoteExecutionStatus,
  type WorkObligation,
  type WorkObligationKind,
  AUTO_RESUME_GRACE_MS,
  AUTO_RESUME_MAX,
  AUTO_RESUME_REASON_LABEL,
  WORK_OBLIGATION_ENGINE_VERSION,
  type AutoResumeReason,
  type RecoveryCategory,
  type EnvDeviceDef,
  type EnvTemplate,
  type EnvLease,
  type EnvStep,
  type ExecMode,
  type ModeApplication,
  MODE_LABEL,
  AUTO_ADVANCE_DISPATCH_TIMEOUT_MS,
  DISPATCH_QUEUE_ALERT_AFTER_MS,
  type DeliveryTarget,
  type DeliveryTargetState,
  type ReleaseRollbackTarget,
  type ProjectRepositoryBinding,
  type TicketIntegration,
  type TicketRoute,
  type AlternativeEvidencePolicy,
  type DecisionKind,
  type TicketReleaseVerification,
  type PersistCheckHint,
} from './types'
import { isFinalStatus, isSystemState, KEEP_CURRENT } from './system-states'
import { markRoundSuperseded, settleSupersededRound } from './rounds'
import { expectedReleaseVersion, normalizeReleaseVerification, sameReleaseVerificationOutcome } from './release-verification'
import { crossDeviceDeviceName, crossDeviceText, withUntrustedNote } from './cross-device'
import { PERSIST_CHECK_AFTER_MS, type PersistCheckTask } from './persist-check'
import { findStartStep, findStep, incomingEdges, isReleaseDeployNode, outgoingEdges, snapshotWorkflow, stepIdOf, validateWorkflow, type ValidationResult } from './workflow'
import {
  applyRouteToEdges,
  currentNodeOnRoute,
  formatRoute,
  humanGateOf,
  inferRoute,
  inferRouteBasis,
  parseRouteInput,
  resolveRejectTarget,
  routeStops,
  type TicketRouteInput,
} from './route'
import {
  ALTERNATIVE_EVIDENCE_DECISION_SUFFIX,
  alternativeEvidenceSatisfiesTest,
  classifyDecisionReason,
  classifyQueueReason,
  implicitInheritEnabled,
  isAlternativeEvidenceDecision,
  isNoMainDecision,
  obligationKindLabel,
  orchestratorCandidate,
  syncOrchestratorOrphanInbox,
  type InheritanceResult,
  type InheritedTicket,
  type PendingDecision,
  type QueueReason,
} from './orchestrator'
import {
  RATE_LIMIT_CIRCUIT_STRIKES,
  RATE_LIMIT_CLOSED_REASON,
  GATE_SKIP_TOUCH_MS,
  normalizeMaxConcurrentDispatches,
  rateLimitBackoffMs,
  isRateLimitSignal,
} from './rate-limit'
// #80 审查 r5 B2：陈旧 running 预检要读会话事件判定结构化 429（host/round-outcome 只依赖 domain/types，无环）。
import { isRateLimitedRound, type RoundEvent } from '../host/round-outcome'
import { checkImportedWorkflow } from './workflow-import'
import { autoLayout } from './workflow-layout'
import { applyTransition, checkTransition, describeTransition, legalTargets, remainingSteps, resolveAssignee, type TransitionCheck, type TransitionRequest } from './transition'
import {
  AUDIT_CONTROL_CHARS,
  declaredCompletionModes,
  foldAuditText,
  isAwaitingRelease,
  isReleaseTicket,
  normalizeCompletionModes,
  normalizeVersion,
  pickReleasedMode,
  resolveCompletion,
  resolveReleaseRecord,
  type CompletionInput,
  type ReleaseRecordInput,
} from './completion'
import { BUNDLED_WORKFLOW_IDS, WORKFLOW_LIBRARY_LIMITS, jsonBytes as workflowJsonBytes } from './workflow-spec'
import { ACTIVITY_PER_TICKET, type JsonStore } from '../store/json-store'
import {
  classifyLegacyInbox,
  appendLegacyAlertToState,
  appendMessageToState,
  defaultWhatUserMustDo,
  deterministicMessageId,
  getMessageEntry,
  type MessageRecordInput,
} from './messages'
import {
  ACCEPTANCE_FACT,
  EFFECT_FACT,
  RELEASE_APPROVAL_FACT,
  RELEASE_RESULT_FACT,
  QUESTION_FACT,
  acceptanceGateStatus,
  acceptanceHostCopy,
  releaseApprovalGateActionable,
  releaseApprovalHostCopy,
  reconcileMessagesInState,
  isMainPendingMessage,
  isUserPendingMessage,
  userUnreadCount,
  type AcceptanceGateStatus,
  type ReconcileOptions,
  type ReconcileResult,
} from './message-lifecycle'
import { questionHostCopy } from './question-summary'
import {
  ensureWorktree,
  excludePaths,
  isWorktree,
  moveWorktree,
  pruneWorktree,
  removeWorktree,
  setWorktreePolicy,
  syncBaseBranch,
  worktreeDiskUsage,
  worktreePathForBranch,
  worktreeStatus,
  WorktreeError,
} from '../git/worktree'
import { checkCommitOnMain, mergeBranch, mergeCheck, rollbackToRef, MergeError, type MergeCheck as MergeCheckResult, type MergeResult } from '../git/merge'
import {
  commitWorktree as runCommitWorktree,
  isSecretPath,
  mergeHeadOf,
  normalizeWorktreePaths,
  parseNameStatusZ,
  parseStatusZ,
  addedGitlinks,
  nestedRepoGitlinkError,
  CommitWorktreeError,
} from '../git/commit-worktree'
import { cloneRemote, detectProvider } from '../git/remote'
import { discoverProjectRepositories } from '../git/project-repositories'
import { ensureSharedCache, runSetup, writeEnvFile, type SetupResult } from '../git/setup'
import type { SecretStore } from '../store/secrets'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { applyWorkflowOperations, removedStepIds, stepIds, WorkflowEditError, type WorkflowOperation } from './workflow-edit'
import type { ProjectTypeDef, RoleDef, RoleModelConfig, RoleRegistry } from '../roles/registry'
import { buildLaunch, type LaunchSpec } from './launch'
import {
  dbNameFor,
  envTemplateIsNoPreview,
  envTemplateNeedsWorktree,
  parseEnvTemplate,
  portPoolOf,
  repositoryWorktreeVar,
  type TemplateVars,
} from '../env/template'
import {
  commitsMatchHeads,
  isReservedRepositoryId,
  PRIMARY_REPOSITORY_ID,
  staleRepositoryIds,
  type RepositoryCommits,
} from './preview-commits'
import {
  ENV_OVERRIDE_HINT_THRESHOLD,
  previewOverrideSummary,
  previewOverrideSummaries,
} from './preview-overrides'
import { allocatePorts } from '../env/ports'
import { provisionEnv, teardownEnv } from '../env/provision'
import { MANAGED_SEGMENT, reconcileOrphanListeners } from '../env/reconcile'
import { EXCLUSIVE_RESOURCES, HOLDING_STATUSES, holderOf, queuePosition, resourceLabel, waitingTickets } from '../env/queue'
import { adbDevices, adbInstall, defaultAdbPath, isRealAdbDevice } from '../env/mumu'
import { DeviceRegistry, sameDeviceIdentity, type DeviceInput, type DeviceRecord } from '../env/devices'
import {
  discoverLocalDevicesDetailed,
  type LocalDeviceCandidate,
  type LocalDeviceDiscoveryDiagnostic,
} from '../env/discovery'
import type { EnvRuntime } from '../env/runtime'
import { describeDeliveryConfig, parseProjectDelivery } from './delivery'
import { decryptSecrets, encryptSecrets } from '../utils/secret-export'
import { appendExecutionRecords, applyRemoteExecutionStatus, type InvalidExecutionRecordDetail } from './execution-records'
import {
  INTEGRATION_SKIP_CONTAINED,
  INTEGRATION_SKIP_NO_PARENT_REPO,
  allChildrenFinal,
  childBucket,
  childHasBranch,
  integrationNeedsRun,
  integrationSatisfiesTest,
  isDeliveryNode,
  isDeliveryStep,
  isQaStep,
  isUserAcceptanceStep,
  orderedFromEntry,
  parentInDelivery,
  pickParentAdvanceTarget,
  subtaskCloseReason,
  unarchivedChildren,
} from './subtask'

const runFile = promisify(execFile)
const runText = promisify(exec)

/** 只读/执行 git 命令；deployCheck 用。失败抛原命令 stderr，调用方决定是否降级。 */
async function runGit(repoPath: string, args: string[]): Promise<string> {
  const { stdout } = await runFile('git', args, { cwd: repoPath, maxBuffer: 8 * 1024 * 1024 })
  return stdout.trim()
}

/** git 非零退出 / 没能执行时的一行原因：优先 stderr 首行（如 `fatal: not a git repository`），没有再退回 message 首行。 */
function gitFailureLine(error: unknown): string {
  if (!(error instanceof Error)) return (String(error).split('\n')[0] ?? '').slice(0, 200)
  const stderr = (error as { stderr?: unknown }).stderr
  const line = (typeof stderr === 'string' ? stderr : '').split('\n').find((item) => item.trim())
    ?? (error.message || '').split('\n').find((item) => item.trim())
    ?? error.name
  return line.slice(0, 200)
}

/**
 * git 命令没能执行（仓库 / worktree 目录不在本机、git 不可用等 spawn 失败）时返回一行原因；
 * 正常的非零退出（如 `rev-parse --verify` 的 ref 不存在，error.code 是数字退出码）返回 undefined。
 * 调用方据此区分「分支不存在」和「这台设备根本没有这个仓库」，后者不能当成已集成。
 */
function gitSpawnFailure(error: unknown): string | undefined {
  if (!(error instanceof Error)) return String(error).slice(0, 200)
  const code = (error as { code?: unknown }).code
  if (typeof code === 'number') return undefined
  return gitFailureLine(error)
}

/** 仓库显示名：主仓库 → 「主仓库」；关联仓库 → 「仓库 <name>」。 */
function repoDisplayName(project: Pick<Store['projects'][number], 'name' | 'repositories'> | undefined, repositoryId: string | undefined): string {
  if (!repositoryId || repositoryId === 'primary') return '主仓库'
  const binding = project?.repositories?.find((item) => item.id === repositoryId)
  return `仓库 ${binding?.name ?? repositoryId}`
}

/** 集成冲突的 decision 工作项文案：带冲突所在仓库（关联仓库冲突要用 repositoryId 收尾）。 */
function integrationConflictReason(
  project: Pick<Store['projects'][number], 'name' | 'repositories'> | undefined,
  conflict: NonNullable<TicketIntegration['conflict']>,
): string {
  const repositoryId = conflict.repositoryId && conflict.repositoryId !== 'primary' ? conflict.repositoryId : undefined
  const binding = repositoryId ? project?.repositories?.find((item) => item.id === repositoryId) : undefined
  const repo = repositoryId ? `${binding?.name ?? repositoryId} 仓库 ` : ''
  const concludeArgs = repositoryId ? `concludeMerge=true, repositoryId=${repositoryId}` : 'concludeMerge=true'
  if (conflict.aborted) {
    // #43 QA-2：本次 merge 已 abort、主干不变，还没有可供 concludeMerge 的留置 merge——真实恢复路径是等宿主重新集成并留置。
    return `子任务 #${conflict.number} 分支并入父任务${repo}分支冲突（${conflict.files.join(', ') || conflict.branch}），本次合并已中止、主干不变。宿主下次自动推进时会重新集成并留置冲突；留置后在父任务${repo ? repo.trim() + ' ' : ''}worktree 改好文件，用 alflow_commit_worktree(${concludeArgs}) 收尾。若想先处理别的，可对父任务打回后再合并。`
  }
  return `集成冲突：子任务 #${conflict.number} 分支 ${conflict.branch} 并入父任务${repo}失败（${conflict.files.join(', ') || conflict.branch}）；请在父任务上派开发解决后用 alflow_commit_worktree(${concludeArgs}) 收尾`
}

/** 没有配置 git 身份的机器 merge / commit 会报 "Committer identity unknown"，兜底成 AlFlow（与 git/merge.ts 一致）。 */
const FALLBACK_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'AlFlow',
  GIT_AUTHOR_EMAIL: 'alflow@local',
  GIT_COMMITTER_NAME: 'AlFlow',
  GIT_COMMITTER_EMAIL: 'alflow@local',
} as const

/** #43 S1-R1：收尾时逐个冲突文件检查冲突标记的读取上限；超过视为无法完整检查，fail closed 拒绝。 */
export const CONFLICT_FILE_READ_LIMIT = 1024 * 1024
/** M3：兜底路径集成预览部署失败后的自动重试间隔；worker 周期是 5 秒，没有退避会每 5 秒重建一次（含构建命令）。 */
const PARENT_PREVIEW_RETRY_MINUTES = 5
const PARENT_PREVIEW_RETRY_MS = PARENT_PREVIEW_RETRY_MINUTES * 60_000

/**
 * settleParentDelivery 里无需重算的评估结果，不计入本次限额（limit 默认 2、worker 传 1）：
 * 本机没有仓库 / worktree 脏而 deferred（等别的设备 / 用户）、已到目标节点且集成已覆盖、预览退避期内。
 */
const SETTLE_UNCOUNTED = new Set(['integration_deferred', 'already_at_target', 'preview_backoff'])

async function runGitIdentified(cwd: string, args: string[]): Promise<string> {
  const hasEmail = await runGit(cwd, ['config', 'user.email']).then((value) => !!value.trim()).catch(() => false)
  const { stdout } = await runFile('git', args, {
    cwd,
    maxBuffer: 8 * 1024 * 1024,
    ...(hasEmail ? {} : { env: { ...process.env, ...FALLBACK_GIT_IDENTITY } }),
  })
  return stdout.trim()
}

/**
 * `git status --porcelain -z` 里的冲突条目（UU / AA / DU / UD / AU / UA / DD）。
 * 必须解析 -z 输出（#30 安全审查 S1）：非 -z 会把非 ASCII / 特殊字符路径 C 引号 + 八进制转义（`"\351\205\215…txt"`），
 * 登记的冲突文件名就对不上真实文件，收尾时按转义名读不到内容，冲突标记检查形同虚设。
 */
function conflictedFiles(statusOut: string): string[] {
  return parseStatusZ(statusOut)
    .filter((entry) => /^(UU|AA|DU|UD|AU|UA|DD)$/.test(entry.status))
    .map((entry) => entry.path)
    .filter(Boolean)
}

/** 读取目标版本用的 shell；命令来自项目交付配置，只在本机执行。 */
async function runShell(
  cwd: string,
  command: string,
  timeoutMs = 10_000,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const { stdout } = await runText(command, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env,
    windowsHide: true,
  })
  return stdout.trim()
}

function partitionHostOnlySecrets(secrets: Record<string, string>, strictForSync = false): {
  agent: Record<string, string>
  hostOnly: Record<string, string>
} {
  const agent: Record<string, string> = {}
  const hostOnly: Record<string, string> = {}
  for (const [key, value] of Object.entries(secrets)) {
    if (
      key.startsWith('ALFLOW_HOST_ONLY_') ||
      (strictForSync && !key.startsWith('ALFLOW_AGENT_SAFE_'))
    ) {
      hostOnly[key] = value
    } else agent[key] = value
  }
  return { agent, hostOnly }
}

/** Gradle local.properties 允许 `\\:` / `\\\\` 转义；解析后只用于定位本机 adb。 */
function androidSdkDirFromProperties(raw: string): string | undefined {
  const match = /^\s*sdk\.dir\s*=\s*(.+?)\s*$/m.exec(raw)
  if (!match?.[1]) return undefined
  return match[1]
    .replace(/\\:/g, ':')
    .replace(/\\\\/g, '\\')
    .replace(/\\ /g, ' ')
    .trim() || undefined
}

/** 旧票没有 taskBrief：懒回填，不要求一次性迁移。 */
function ensureTaskBrief(current: Ticket): NonNullable<Ticket['taskBrief']> {
  if (current.taskBrief) return current.taskBrief
  current.taskBrief = {
    rawRequest: (current.description || '').trim() || current.title,
    goal: current.title,
    constraints: [],
    definitionOfDone: '',
    revision: 1,
  }
  return current.taskBrief
}

/** 当前节点所有历史轮次摘要；只给结论，不给 raw transcript。 */
function previousRoundsOf(current: Ticket, nodeId: string): NonNullable<TaskEnvelope['context']['previousRounds']> {
  const rounds: Array<NodeSessionRef & { nodeId: string }> = []
  for (const h of current.nodeHistory ?? []) if (h.nodeId === nodeId) rounds.push(h)
  for (const [id, ref] of Object.entries(current.nodeSessions ?? {})) if (id === nodeId) rounds.push({ ...ref, nodeId })
  return rounds
    .filter((r) => r.finishedAt || r.supersededAt)
    .sort((a, b) => a.startedAt - b.startedAt || a.round - b.round)
    .map((r) => ({
      round: r.round,
      verdict: r.verdict,
      state: r.state,
      summary: (r.summary ?? '').slice(0, 800),
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    }))
}

/** 重派/复用时的本轮变化说明：让新代理或旧代理都知道“这一轮变了什么”。 */
function roundBriefOf(current: Ticket, nodeId: string, previous: NodeSessionRef | undefined): string | undefined {
  if (!previous) return undefined
  const lines: string[] = []
  lines.push(`上一轮（第 ${previous.round} 轮）：${previous.verdict ?? previous.state ?? '未回写'}`)
  if (previous.summary) lines.push(`上一轮结论：${previous.summary.slice(0, 800)}`)
  const since = previous.finishedAt ?? previous.startedAt
  const feedback = (current.feedbackLog ?? []).filter((f) => f.at >= since)
  if (feedback.length) lines.push(`新用户反馈：${feedback.map((f) => f.text).join('；')}`)
  const decisions = (current.decisionLog ?? []).filter((d) => d.at >= since)
  if (decisions.length) lines.push(`新决策：${decisions.map((d) => d.decision).join('；')}`)
  const upstreamChanged = Object.entries(current.nodeSessions ?? {})
    .filter(([id, ref]) => id !== nodeId && (ref.finishedAt ?? 0) >= since)
    .map(([id, ref]) => `${id}（第 ${ref.round} 轮）`)
  if (upstreamChanged.length) lines.push(`上游变化：${upstreamChanged.join('、')}`)
  return lines.join('\n') || undefined
}

const TOOL_HINTS = [
  '上下文不够时：alflow_list_tickets(full=true) 看任务全文；alflow_list_inbox 看用户留言；alflow_read_node_session 读上游子代理 transcript；alflow_query_events 查本票活动流。',
  '默认自主推进：能查、能判断、能安全验证的先做完；只有确实需要用户回答 / 授权 / 外部操作时才用 alflow_ask_user，问的时候给推荐选项和默认选择。只是同步进展 / 请验收用 alflow_notify_user。',
  '提交代码：你的沙箱以 worktree 为根、gitdir 在主仓，直接 git commit 会 index.lock EPERM；改完代码用 alflow_commit_worktree(message, paths?) 由宿主代提交并返回 SHA，不要把改动留在工作区等 main 代提交。',
  '收到 round_superseded 错误说明本轮已被取代：立即结束，不要再写文件、留言或回写。',
].join('\n')

/** store 代理对象不能直接混进 TaskEnvelope：buildLaunch 会展开/序列化，先转成普通对象。 */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function joinUrl(base: string, path?: string): string {
  if (!path) return base
  if (/^https?:\/\//i.test(path)) return path
  return `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
}

async function fetchText(url: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'manual' })
    const text = await response.text()
    return { ok: response.ok, status: response.status, text: text.slice(0, 2000) }
  } finally {
    clearTimeout(timer)
  }
}

function versionFromJson(text: string): { version?: string; commit?: string } {
  try {
    const value = JSON.parse(text) as Record<string, unknown>
    const pick = (keys: string[]): string | undefined => {
      for (const key of keys) {
        const raw = value[key]
        if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 120)
      }
      return undefined
    }
    return {
      version: pick(['version', 'versionName', 'buildId', 'name']),
      commit: pick(['commit', 'gitCommit', 'sha', 'revision']),
    }
  } catch {
    return {}
  }
}

interface BuildManifestEntry {
  commit?: string
  versionName?: string
  version?: string
  versionCode?: string | number
  apkSha256?: string
  artifact?: string
  builtAt?: string
}

const DEFAULT_BUILD_MANIFEST = 'build/alflow-build-manifest.json'
const absolutePath = (value: string): boolean => isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)

/** 读构建清单：构建流水线写 commit / versionName / versionCode，设备只报版本号时用它反查 commit。 */
async function readBuildManifest(cwd: string, manifestPath?: string): Promise<BuildManifestEntry[]> {
  if (!manifestPath) return []
  if (absolutePath(manifestPath) || manifestPath.startsWith('~') || manifestPath.split(/[\\/]/).includes('..')) return []
  try {
    const raw = await readFile(join(cwd, manifestPath), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    return entries.filter((entry): entry is BuildManifestEntry => !!entry && typeof entry === 'object')
  } catch {
    return []
  }
}

/**
 * 读所有 worktree 的构建清单：同一个 APK 可能是在别的 worktree 构建/安装的
 * （例如 #95 的包装的是 t69 的构建），只读票自己的 worktree 会漏掉。
 */
export async function readAllBuildManifests(repoPath: string, manifestPath: string): Promise<BuildManifestEntry[]> {
  const out: BuildManifestEntry[] = []
  const list = await runGit(repoPath, ['worktree', 'list', '--porcelain']).catch(() => '')
  const paths = list
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter(Boolean)
  for (const path of paths) {
    const entries = await readBuildManifest(path, manifestPath)
    out.push(...entries)
  }
  return out
}

function manifestCommitFor(
  manifest: BuildManifestEntry[],
  version: string,
  commitFromOutput?: string,
  versionCode?: string,
): string | undefined {
  if (commitFromOutput) return commitFromOutput
  const wanted = version.trim()
  const match = manifest.find((entry) => {
    const values = [entry.versionName, entry.version, entry.versionCode].filter((value) => value !== undefined).map((value) => String(value).trim())
    return values.includes(wanted) || (!!versionCode && values.includes(versionCode))
  })
  return match?.commit
}

async function commitIsAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,40}$/i.test(ancestor) || !/^[0-9a-f]{7,40}$/i.test(descendant)) return false
  try {
    await runGit(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

async function sha256File(path: string): Promise<string | undefined> {
  try {
    const buffer = await readFile(path)
    return createHash('sha256').update(buffer).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * Android：把设备上已安装的 APK 拉下来，和构建清单 / worktree 产物比 SHA-256。
 * hash 对上就能用构建清单里的 commit 判断“包没包含本任务”；对不上再看版本号反查。
 */
async function verifyInstalledApkHash(
  target: DeliveryTarget,
  context: { repoPath?: string; commandCwd: string; taskCommit: string; now: number; manifest: BuildManifestEntry[]; buildArtifact?: string },
): Promise<DeliveryTargetState | undefined> {
  // 单测环境不碰真实 adb（CI/本机可能连着模拟器，adb shell 会卡住）；hash 路径由生产实测覆盖。
  if (process.env.VITEST) return undefined
  if (target.kind !== 'android' || !target.deviceSerial || !target.packageName || !context.repoPath) return undefined
  const adb = defaultAdbPath()
  let serial = target.deviceSerial
  const pmPath = async (s: string) => runShell(context.commandCwd, `${adb} -s ${s} shell pm path ${target.packageName}`).catch(() => '')
  const parseInstalled = (out: string) =>
    out
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('package:'))
      ?.slice('package:'.length)
  let installedPath = parseInstalled(await pmPath(serial))
  if (!installedPath && (serial.startsWith('127.0.0.1:') || serial.startsWith('emulator-'))) {
    // MuMu / AVD 重启可能换端口：按设备类型找当前在线的 adb 设备再试一次，不再依赖写死的 serial。
    const list = await runShell(context.commandCwd, `${adb} devices`).catch(() => '')
    const fallback = list
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/))
      .find(([s, state]) => !!s && state === 'device' && (s.startsWith('127.0.0.1:') || s.startsWith('emulator-')))?.[0]
    if (fallback) {
      serial = fallback
      installedPath = parseInstalled(await pmPath(serial))
    }
  }
  if (!installedPath) return undefined
  const tmp = join(tmpdir(), `alflow-apk-${randomUUID()}.apk`)
  await runShell(context.commandCwd, `${adb} -s ${serial} pull ${installedPath} ${tmp}`, 120_000).catch(() => '')
  const installedHash = await sha256File(tmp)
  await rm(tmp, { force: true }).catch(() => undefined)
  if (!installedHash) return undefined

  const label = target.label || target.id
  const entry = context.manifest.find((e) => e.apkSha256 && e.apkSha256.toLowerCase() === installedHash.toLowerCase())
  if (entry) {
    const includesTask = entry.commit && context.taskCommit ? await commitIsAncestor(context.repoPath, context.taskCommit, entry.commit) : undefined
    return {
      status: 'verified',
      verifiedAt: context.now,
      version: entry.versionName,
      commit: entry.commit,
      includesTask,
      evidence: `${label}：安装包 hash 与构建清单匹配${entry.commit ? `（commit ${entry.commit.slice(0, 12)}）` : ''}`,
    }
  }

  const builtHash = context.buildArtifact ? await sha256File(join(context.repoPath, context.buildArtifact)) : undefined
  if (builtHash && builtHash.toLowerCase() === installedHash.toLowerCase()) {
    // 没有构建清单，但安装包就是 worktree 里的产物；用当前 HEAD 作为 commit。
    const head = await runGit(context.repoPath, ['rev-parse', 'HEAD']).catch(() => '')
    const includesTask = head && context.taskCommit ? await commitIsAncestor(context.repoPath, context.taskCommit, head) : undefined
    return {
      status: 'verified',
      verifiedAt: context.now,
      commit: head || undefined,
      includesTask,
      evidence: `${label}：安装包 hash 与 worktree 产物匹配${head ? `（HEAD ${head.slice(0, 12)}）` : ''}`,
    }
  }

  if (context.manifest.some((e) => e.apkSha256)) {
    return {
      status: 'verified',
      verifiedAt: context.now,
      evidence: `${label}：安装包 hash 不在构建清单里，无法确认包含关系`,
    }
  }
  return undefined
}

/** 项目唯一主干分支：不再区分 baseBranch 和 releaseBranch，默认 main。 */
export function mainBranchOf(project?: Pick<Project, 'baseBranch' | 'releaseBranch'>): string {
  return project?.baseBranch?.trim() || project?.releaseBranch?.trim() || 'main'
}

function isMergeStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.opens_pr === true || step.evidence === 'merge' || step.requiresAcceptedCommit === true
}

function isDeployStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.evidence === 'deploy'
    || step.deploymentScope === 'staging'
    || step.deploymentScope === 'production'
}

// ── #70 C（v3.2）：发版审批统一判据（security r3 / code-review r7 的 M2 修复） ──
// 审批是部署 / 完成的前置事实，不只挂在审批节点的出口：
// - 锚在票上的稳定发布事实 release.plan（+ release-flow / 模板 kind=release / releaseTicket 快照兜底），
//   不锚在「当前快照里有没有 release-approval 节点」（模板被改删掉审批节点也照样生效，M2-C），
//   也不只看 workflowId（换流程迁出后仍生效，M2-B）。
// - 所有入口（moveTicket / recordDeploy / migrateTicketWorkflow / remapTicket / editWorkflow / importWorkflow）共用这一组 helper。

/** 发版审批门禁节点（approvalBy=user 且 approvalKind=release）的 id。 */
function releaseApprovalGateIds(steps: readonly WorkflowStepDef[] | undefined): string[] {
  return (steps ?? [])
    .filter((step) => step.approvalBy === 'user' && step.approvalKind === 'release')
    .map((step) => stepIdOf(step))
    .filter((id): id is string => !!id)
}

/**
 * 审批节点之后（沿非 reject 边可达）的节点 id。
 * 只用于判断「这次迁移是否跨过审批边界」；快照里没有审批节点时返回空集合，由调用方 fail-closed。
 */
function releasePostApprovalNodeIds(
  steps: readonly WorkflowStepDef[] | undefined,
  edges: readonly WorkflowEdge[] | undefined,
): Set<string> {
  const gates = releaseApprovalGateIds(steps)
  const post = new Set<string>()
  if (!gates.length) return post
  const queue = [...gates]
  while (queue.length) {
    const id = queue.shift()!
    for (const edge of edges ?? []) {
      if (edge.from !== id || edge.kind === 'reject') continue
      const to = edge.to
      if (!to || gates.includes(to) || post.has(to) || isSystemState(to)) continue
      post.add(to)
      queue.push(to)
    }
  }
  return post
}

/**
 * #86 S5：部署 rev / resolved commit 的格式校验（7–40 位十六进制 SHA）。
 * 原始字符串会写进 deployedRev / 活动 / docs/releases/<ver>.md —— 换行 / 控制字符 = markdown 注入。
 */
const DEPLOY_REV_PATTERN = /^[0-9a-f]{7,40}$/i
function assertValidDeployRev(value: string): void {
  if (!DEPLOY_REV_PATTERN.test(value)) {
    throw new ServiceError('rev 必须是 7–40 位十六进制 commit SHA（不能含换行 / 控制字符）。', 422, 'rev_invalid')
  }
}

/**
 * 正式发布阶段节点（部署 / 正式环境验证）：目标流程没有审批门禁时按节点语义兜底识别「可部署节点」。
 * M3-C：任何 `evidence:'deploy'` 语义节点（含模板新增的）都算部署节点，避免靠改模板造一个 deploy 节点绕过审批。
 */
function isReleaseShipmentNode(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  if (step.approvalBy === 'user' && step.approvalKind === 'release') return false
  const shipment = step.id === 'production-deploy'
    || step.id === 'production-smoke'
    || step.evidence === 'deploy'
    || step.deploymentScope === 'production'
    || step.requiresReleaseLive === true
    || step.requiresReleaseApproval === true
  if (shipment) return true
  // 恢复节点（release-rollback / merge-revert）在标准模板里也带 evidence:'release'，但它是回滚侧，不是发布交付节点；
  // 否则 production-smoke → release-rollback 的 reject 回滚会被误要求审批（r8 收口后回归发现）。
  if (step.recoveryKind) return false
  return step.evidence === 'release'
}

/**
 * v3.4（M4）：正式发布段节点 —— 发布准备（requiresReleasePlan）/ 审批门禁 / 正式部署 / 正式环境验证 / 回滚侧。
 * 不包含 staging 部署（deploymentScope:'staging' 即使 evidence:'deploy'）与合并回滚（recoveryKind:'merge-revert'），
 * 它们仍在发版段之前；否则默认模板的普通「测试部署 → 回归」路径会被误判成发版票。
 */
function isReleaseSegmentStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  if (step.requiresReleasePlan === true) return true
  if (step.approvalBy === 'user' && step.approvalKind === 'release') return true
  if (step.requiresReleaseApproval === true || step.requiresReleaseLive === true) return true
  if (step.deploymentScope === 'production') return true
  if (step.recoveryKind === 'release-rollback') return true
  if (step.evidence === 'release' && !step.recoveryKind) return true
  if (step.evidence === 'deploy' && step.deploymentScope !== 'staging') return true
  return step.id === 'production-deploy' || step.id === 'production-smoke'
}

/**
 * v3.4（M4）：迁移 / 重映射的「交付落点」—— 审批后的正式部署 / 正式验证 / 回滚侧。
 * 比 isReleaseShipmentNode 更精确：不含发布准备（requiresReleasePlan）与 staging 部署（deploymentScope:'staging'），
 * 用于「目标模板含审批门禁」这一新增分支，避免把普通票迁到默认模板的 staging-deploy 也要求发布审批。
 */
function isReleaseDeliveryStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  if (step.approvalBy === 'user' && step.approvalKind === 'release') return false
  if (step.requiresReleasePlan === true) return false
  if (step.recoveryKind === 'merge-revert') return false
  if (step.requiresReleaseApproval === true || step.requiresReleaseLive === true) return true
  if (step.deploymentScope === 'production') return true
  if (step.recoveryKind === 'release-rollback') return true
  if (step.evidence === 'release') return true
  if (step.recoveryKind) return false
  if (step.deploymentScope === 'staging') return false
  if (step.evidence === 'deploy') return true
  return step.id === 'production-deploy' || step.id === 'production-smoke'
}

/**
 * v3.4（M4）：票当前是否位于发版段 —— 当前节点是发版段节点，或位于审批门禁之后的非 reject 可达集合。
 * 只看票自己的冻结快照（workflowSteps / workflowEdges）与当前状态，不依赖模板 kind，也不依赖 release.plan 是否存在。
 */
function ticketInReleaseSegment(
  ticket: Pick<Ticket, 'status' | 'blockedFrom' | 'workflowSteps' | 'workflowEdges'>,
): boolean {
  // v3.5（M5）：blocked 取 blockedFrom（最后非系统节点），不因为移入 blocked 就把锚丢掉。
  const effectiveStatus = ticket.status === 'blocked' && ticket.blockedFrom ? ticket.blockedFrom : ticket.status
  const currentStep = findStep(ticket.workflowSteps, effectiveStatus)
  if (isReleaseSegmentStep(currentStep)) return true
  return releasePostApprovalNodeIds(ticket.workflowSteps, ticket.workflowEdges).has(effectiveStatus)
}

/**
 * v3.6（M8）：换流程迁移 / 重映射是否会「拆掉票上仍在的发版审批闸门」。
 * 源票冻结快照含 release 审批门禁、目标模板没有等效门禁，且目标仍能走正式发布 / 部署路径
 * （模板带正式发布 / 部署语义节点，或本身是发版身份流程）时，迁移会替换快照并一次性丢掉审批判据。
 * 只用于「当前尚未受约束（currentGoverned=false）的发版前票」；目标含门禁时按现行规则自然携带意图。
 */
function targetDropsReleaseGateTowardShipment(
  target: Pick<WorkflowDef, 'templateId' | 'kind' | 'steps'>,
): boolean {
  if (releaseApprovalGateIds(target.steps).length > 0) return false
  if (target.kind === 'release' || target.templateId === 'release-flow') return true
  // #86 N-1（M8 判据收窄）：只把 isReleaseDeliveryStep（已排除 deploymentScope:'staging' / requiresReleasePlan）
  // 当作「可发布」；仅含 staging 部署的普通流程不再被误判为会丢审批闸门的交付路径。
  return (target.steps ?? []).some((step) => isReleaseDeliveryStep(step))
}

/**
 * 发版票的稳定锚（v3.4）：
 * - 票上有 release.plan（主锚）；
 * - 或票所在流程是 release-flow / 模板 kind=release 且模板里确实有 release 审批门禁（approvalBy=user + approvalKind=release）；
 * - M4：或票的冻结快照含 release 审批门禁 **且** 票当前位于发版段（ticketInReleaseSegment）——
 *   不依赖 kind、也不依赖 release.plan 是否存在。默认模板 software-dev-standard（kind 未定义）的
 *   release-plan / release-approval / production-deploy / production-smoke / release-rollback 因此同样受约束；
 *   回滚清空 release 后仍因「快照含门禁 + 当前在发版段」受约束。
 * 注意：`kind:'release'` 也用于「成员发版流程」（如待发版节点，没有审批门禁）；那种流程不是发版审批票，
 * 不能仅凭 kind / releaseTicket 缓存就要求审批，否则会误伤成员票的正常流转（completion-mode / subtask-delivery 等）。
 * M3-B：`release.plan` 主锚先于一切豁免 —— 发版票被挂成子任务（parentId）不能解除审批判据；
 * 子任务是发版流程快照（release-flow / 带审批门禁的 release 模板）同样视为发版票，不因 parentId 获得豁免。
 * hostAutoFlow 由调用方单独豁免；未进入发版段且无 plan / 非发版身份的票（普通流程、hotfix）不受约束。
 */
function ticketRequiresReleaseApproval(
  ticket: Pick<Ticket, 'status' | 'blockedFrom' | 'workflowId' | 'workflowSteps' | 'workflowEdges' | 'release' | 'releaseApprovalRequired'>,
  workflows: readonly Pick<WorkflowDef, 'templateId' | 'kind' | 'steps'>[],
): boolean {
  // v3.5（M5 / M6 / M7）：票级持久化「需发布审批」意图（单调置位；服务层管理）——
  // 不再依赖「当前模板字段 + 当前状态」的可变推导：模板编辑、迁移 / 重映射、blocked / cancelled 都不丢锚。
  if (ticket.releaseApprovalRequired === true) return true
  if (ticket.release?.plan) return true
  if (ticket.workflowId === 'release-flow') return true
  const templateGoverned = workflows.some((workflow) => (
    workflow.templateId === ticket.workflowId
    && workflow.kind === 'release'
    && releaseApprovalGateIds(workflow.steps).length > 0
  ))
  if (templateGoverned) return true
  // M4：模板没有 kind / 还没有 plan 都不能解除保护 —— 冻结快照里的审批门禁 + 当前在发版段即受约束。
  return releaseApprovalGateIds(ticket.workflowSteps).length > 0 && ticketInReleaseSegment(ticket)
}

/**
 * v3.7（M9）：记下「票曾处在带 release 审批门禁的流程快照里」——单调置位、不清除。
 * 只在当前快照确实含门禁时置位；用于后续换流程 / 模板改版把门禁从快照拆掉后仍能识别这张票。
 * 返回是否本次新置位。
 */
function ensureReleaseGateSeen(ticket: Pick<Ticket, 'workflowSteps' | 'releaseGateSeen'>): boolean {
  if (ticket.releaseGateSeen === true) return false
  if (releaseApprovalGateIds(ticket.workflowSteps).length === 0) return false
  ticket.releaseGateSeen = true
  return true
}

/**
 * v3.5：把「需发布审批」意图固化到票上（首次置位，之后单调保持；不清除）。
 * 置位时机：票进入「快照含 release 审批门禁的流程的发版段」，或已有 release.plan / 发版身份。
 * 返回是否本次新置位。调用点覆盖：createTicket / moveTicket / migrateTicketWorkflow / remapTicket /
 * editWorkflow / importWorkflow 快照刷新 / undoTransition。
 * v3.7（M9）：每次调用同时按当前快照补记 `releaseGateSeen`（含快照替换前的旧快照；调用点即快照变更点）。
 */
function ensureReleaseApprovalIntent(
  ticket: Pick<Ticket, 'status' | 'blockedFrom' | 'workflowId' | 'workflowSteps' | 'workflowEdges' | 'release' | 'releaseApprovalRequired' | 'releaseGateSeen'>,
  workflows: readonly Pick<WorkflowDef, 'templateId' | 'kind' | 'steps'>[],
): boolean {
  ensureReleaseGateSeen(ticket)
  if (ticket.releaseApprovalRequired === true) return false
  if (!ticketRequiresReleaseApproval(ticket, workflows)) return false
  ticket.releaseApprovalRequired = true
  return true
}

/**
 * v3.7（M9）：部署事实写入闸门（recordDeploy / recordResult 的部署语义分支共用）。
 * 在现行 `ticketRequiresReleaseApproval` 之外追加一条：票曾处在带 release 审批门禁的快照里
 * （`releaseGateSeen`）而当前快照已不含门禁（换流程 / 模板改版把闸门拆掉）→ 仍需匹配当前 plan 的
 * approved release.approval 才能写部署事实。
 * - 不改变 `ticketRequiresReleaseApproval`：普通 done / cancelled 等流转不要求审批（不误伤普通流程）。
 * - 当前快照仍含门禁的票（默认模板发版前节点 hotfix 口径）不触发这条新增判据；
 * - 无门禁流程新建的票 / 成员发版流程（kind=release 无门禁）从未置位该标记，照旧。
 */
function ticketRequiresReleaseApprovalForDeploy(
  ticket: Pick<Ticket, 'status' | 'blockedFrom' | 'workflowId' | 'workflowSteps' | 'workflowEdges' | 'release' | 'releaseApprovalRequired' | 'releaseGateSeen'>,
  workflows: readonly Pick<WorkflowDef, 'templateId' | 'kind' | 'steps'>[],
): boolean {
  if (ticketRequiresReleaseApproval(ticket, workflows)) return true
  return ticket.releaseGateSeen === true && releaseApprovalGateIds(ticket.workflowSteps).length === 0
}

/** 当前 plan 是否已有匹配的 approved release.approval（与 executeProductionRelease 同一条判据）。 */
function hasMatchingApprovedReleaseApproval(ticket: Pick<Ticket, 'release'>): boolean {
  const plan = ticket.release?.plan
  const approval = ticket.release?.approval
  return !!plan && approval?.decision === 'approved' && approval.planId === plan.id && approval.planHash === plan.hash
}

/**
 * 这次迁移是否「跨过 / 位于审批之后」（需要匹配当前 plan 的 approved approval）：
 * - blocked / cancelled、进入审批节点本身 → 不需要；
 * - 目标在审批后集合 / 是正式发布阶段节点（含 evidence:'deploy'）/ 是 done → 需要（**即使边是 reject**，M3-A：
 *   不能靠把边改成 reject 来顺向推进；只有目标确实在审批前 / 回滚侧才免）；
 * - 离开审批节点、skipRemaining 直跳 done → 需要；
 * - 快照里找不到审批节点（模板被改）→ fail-closed：发版票的任何前向迁移都需要。
 */
function moveCrossesReleaseApprovalBoundary(
  ticket: Pick<Ticket, 'status' | 'workflowSteps' | 'workflowEdges'>,
  target: string,
  edgeKind: string | undefined,
): boolean {
  if (target === 'blocked' || target === 'cancelled') return false
  const targetStep = findStep(ticket.workflowSteps, target)
  // 进入审批节点本身（去审批）不需要已批准。
  if (targetStep?.approvalBy === 'user' && targetStep.approvalKind === 'release') return false
  const sourceStep = findStep(ticket.workflowSteps, ticket.status)
  const gates = releaseApprovalGateIds(ticket.workflowSteps)
  const targetOnApprovedSide = releasePostApprovalNodeIds(ticket.workflowSteps, ticket.workflowEdges).has(target)
    || isReleaseShipmentNode(targetStep)
    || isFinalStatus(target)
  // M3-A：reject 边不再整体豁免 —— 按目标语义判断；只有目标在审批前 / 回滚侧（不在审批后集合、不是部署 / 终态）才免。
  if (edgeKind === 'reject') return targetOnApprovedSide
  // 离开审批节点需要已批准（原有 C2）。
  if (sourceStep?.approvalBy === 'user' && sourceStep.approvalKind === 'release') return true
  if (isFinalStatus(target)) return true
  if (!gates.length) return true
  return targetOnApprovedSide
}

/** 模板上「未归档、未终态、尚未获批」的受保护在途票（按模板 id + 票上的发布事实判定）。 */
function unapprovedReleaseTicketsInFlight(
  tickets: readonly Ticket[],
  templateId: string,
  workflow: Pick<WorkflowDef, 'templateId' | 'kind' | 'steps'>,
): Ticket[] {
  const templateHasReleaseGate = releaseApprovalGateIds(workflow.steps).length > 0
  return tickets.filter((ticket) => (
    !ticket.archived
    && ticket.workflowId === templateId
    && !isFinalStatus(ticket.status)
    && !hasMatchingApprovedReleaseApproval(ticket)
    && (
      ticket.releaseApprovalRequired === true
      || ticketRequiresReleaseApproval(ticket, [workflow])
      // v3.5（M7）：发版前（尚未进入发版段）的在途票也受保护 —— 只要模板 / 票快照里还有 release 审批门禁，
      // 删改门禁 / 发版段语义 / 加绕过边就会在票进入发版段之前把闸门拆掉（r10 E3 的收紧方案）。
      || (templateHasReleaseGate && releaseApprovalGateIds(ticket.workflowSteps).length > 0)
    )
  ))
}

/**
 * v3.5（M5 / M7）：比较发版段节点语义是否被削弱（只判「减弱 / 去掉」，加固放行）。
 * 字段清单：requiresReleasePlan / requiresReleaseApproval / requiresReleaseLive / deploymentScope /
 * evidence / recoveryKind。节点 id 不能改（rename_step 只改 name/title），因此不存在靠改名让票掉出锚。
 */
function releaseStepSemanticWeakening(
  before: WorkflowStepDef,
  after: WorkflowStepDef,
): string | undefined {
  if (before.requiresReleasePlan === true && after.requiresReleasePlan !== true) return 'requiresReleasePlan'
  if (before.requiresReleaseApproval === true && after.requiresReleaseApproval !== true) return 'requiresReleaseApproval'
  if (before.requiresReleaseLive === true && after.requiresReleaseLive !== true) return 'requiresReleaseLive'
  if (before.deploymentScope === 'production' && after.deploymentScope !== 'production') return 'deploymentScope'
  if (before.evidence && after.evidence !== before.evidence) return 'evidence'
  if (before.recoveryKind && after.recoveryKind !== before.recoveryKind) return 'recoveryKind'
  return undefined
}

/**
 * 模板编辑门禁（M2-C / v3.5 M5 / M7）：有未批准在途受保护票时不允许：
 * - 删除 / 改写 release 审批节点（approvalBy=user + approvalKind=release），或去掉模板的 kind='release' 身份；
 * - 删除发版段节点，或削弱其语义字段（requiresReleasePlan / requiresReleaseApproval / requiresReleaseLive /
 *   deploymentScope / evidence / recoveryKind）—— 否则票会掉出「快照门禁 + 发版段」判据（r10 E1）；
 * - 新增 / 改出一条从「审批前 / 非审批节点」指向「审批后节点 / 部署语义节点 / 终态」的边（含 reject 边，M3-A：
 *   不再按 kind:'reject' 整体豁免，只有目标明确在审批前 / 回滚侧才豁免）；
 * - 新增 / 改出一条从审批门禁指向审批后 / 部署 / 终态的 reject 边（把拒绝边挪到发布侧）；
 * - 按 next 模拟每张未批准在途票：快照刷新后判据不得由 true 变 false（覆盖删边 / 改写导致的「审批后集合」缩小）。
 * 返回违规说明；调用方在存在未批准在途受保护票时抛 409（force 也不放行）。
 */
function releaseGateEditViolation(
  current: Pick<WorkflowDef, 'kind' | 'steps' | 'edges'>,
  next: Pick<WorkflowDef, 'kind' | 'steps' | 'edges'>,
  pending: readonly Ticket[] = [],
): string | undefined {
  if (current.kind === 'release' && next.kind !== 'release') return '去掉模板的 kind=release 发版身份'
  const nextStepById = new Map<string, WorkflowStepDef>()
  for (const step of next.steps ?? []) {
    const id = stepIdOf(step)
    if (id) nextStepById.set(id, step)
  }
  // v3.5（M5）：发版段节点语义保护。只保护 current 里属于发版段（或审批门禁）的节点；加固 / 普通编辑放行。
  for (const step of current.steps ?? []) {
    const id = stepIdOf(step)
    if (!id) continue
    const isGate = step.approvalBy === 'user' && step.approvalKind === 'release'
    if (!isGate && !isReleaseSegmentStep(step)) continue
    const nextStep = nextStepById.get(id)
    if (!nextStep) return `删除发版段节点「${id}」`
    if (isGate) continue
    const weakened = releaseStepSemanticWeakening(step, nextStep)
    if (weakened) return `削弱发版段节点「${id}」的语义字段 ${weakened}`
  }
  const gateIds = releaseApprovalGateIds(current.steps)
  for (const id of gateIds) {
    const nextStep = nextStepById.get(id)
    if (!nextStep) return `删除发版审批节点「${id}」`
    if (nextStep.approvalBy !== 'user' || nextStep.approvalKind !== 'release') {
      return `改写发版审批节点「${id}」的审批语义（approvalBy / approvalKind）`
    }
  }
  const post = releasePostApprovalNodeIds(current.steps, current.edges)
  const gateSet = new Set(gateIds)
  // 当前模板里同 from→to 已有的边 kind（可能有 forward + reject 两条）。
  const currentKinds = new Map<string, Set<string>>()
  for (const edge of current.edges ?? []) {
    const key = `${edge.from}\u0000${edge.to}`
    const kinds = currentKinds.get(key) ?? new Set<string>()
    kinds.add(edge.kind ?? 'forward')
    currentKinds.set(key, kinds)
  }
  for (const edge of next.edges ?? []) {
    const targetOnApprovedSide = post.has(edge.to)
      || isReleaseShipmentNode(nextStepById.get(edge.to))
      || isFinalStatus(edge.to)
    if (!targetOnApprovedSide) continue
    const kind = edge.kind ?? 'forward'
    const kinds = currentKinds.get(`${edge.from}\u0000${edge.to}`)
    // 完全没变的边（同 from→to、同 kind）不构成新绕过。
    if (kinds?.has(kind)) continue
    if (kind === 'reject') {
      // 源已在审批后（已经过审批）才允许把边改成 reject；从审批前 / 审批门禁指向审批后侧的 reject 边算绕过。
      if (post.has(edge.from)) continue
      return `${kinds ? '把发版审批' : '新增'}指向审批后 / 部署节点的 reject 边 ${edge.from} → ${edge.to}`
    }
    if (gateSet.has(edge.from) || post.has(edge.from)) continue
    return `新增绕过发版审批的直连边 ${edge.from} → ${edge.to}`
  }
  // v3.5（M5）：按 next 模拟每张未批准在途票 —— 模板刷新票快照后，审批判据不得由 true 变 false。
  // 已持久化意图的票由 `releaseApprovalRequired` 兜底（永远为 true），这里覆盖尚未置位的存量票 /
  // 发版前节点进入审批后集合的票；系统态（blocked 取 blockedFrom）同样参与。
  for (const ticket of pending) {
    if (ticket.releaseApprovalRequired === true) continue
    const before = ticketRequiresReleaseApproval(ticket, [
      { templateId: ticket.workflowId, kind: current.kind, steps: current.steps },
    ])
    if (!before) continue
    if (!nextStepById.has(ticket.status) && !isSystemState(ticket.status)) {
      return `让未批准发版票 #${ticket.number} 的当前节点「${ticket.status}」掉出流程`
    }
    const after = ticketRequiresReleaseApproval(
      { ...ticket, workflowSteps: [...(next.steps ?? [])], workflowEdges: [...(next.edges ?? [])] },
      [{ templateId: ticket.workflowId, kind: next.kind, steps: next.steps }],
    )
    if (!after) return `让未批准发版票 #${ticket.number} 掉出发版审批判据`
  }
  return undefined
}

/**
 * 判断未结算轮次是否为「历史遗留孤儿」：
 * - 票已终态（done / cancelled）→ 是孤儿；
 * - nodeId === ticket.status → 不是孤儿（当前节点）；
 * - 当前节点已经完成后才补派的其它节点轮次 → 错序遗留，是孤儿；
 * - nodeId !== ticket.status → 若轮次 startedAt 早于最近一次流转时间，说明是流转离开旧节点留下的旧轮次（是孤儿）；
 *   若 startedAt >= 最近一次流转时间，说明是在当前状态生效后并行派发的（如 dev-backend 期间并行派发 dev-frontend），不是孤儿。
 */
export function isOrphanNodeRound(
  ticket: Ticket,
  nodeId: string,
  ref: NodeSessionRef,
  activities: Activity[],
): boolean {
  if (isFinalStatus(ticket.status)) return true
  if (nodeId === ticket.status) return false
  // 当前节点已经完成后才补派的其它节点轮次是错序/遗留派发。
  // 不能把「当前节点完成前就已并行启动」的独立节点也吞掉（dev-frontend/backend）。
  const current = ticket.nodeSessions?.[ticket.status]
  if (current?.finishedAt && !current.supersededAt && ref.startedAt > current.finishedAt) return true
  let lastTransitionAt = 0
  for (const a of activities) {
    if (a.ticketId === ticket.id && a.type === 'transition' && a.at > lastTransitionAt) {
      lastTransitionAt = a.at
    }
  }
  return ref.startedAt < lastTransitionAt
}

/** 派发前最低可用磁盘空间；低于它直接拒绝，避免 ENOSPC 把会话/日志写坏。 */
export const MIN_FREE_BYTES = 512 * 1024 * 1024

/** Agent 主动写任务活动的类型；reply 专用于回答用户问题。 */
export const AGENT_ACTIVITY_KINDS = ['reply', 'progress', 'decision', 'risk', 'note'] as const
export type AgentActivityKind = (typeof AGENT_ACTIVITY_KINDS)[number]
export const AGENT_ACTIVITY_KIND_LABEL: Record<AgentActivityKind, string> = {
  reply: '回复用户',
  progress: '进展',
  decision: '决策',
  risk: '风险',
  note: '备注',
}

/** 给 main 的协议提醒；compaction 后调用任何待处理查询都能重新看到。 */
export const ORCHESTRATION_PROTOCOL = [
  '默认自主推进：能从任务、历史、代码和工具结果判断的直接做；只有必须用户拍板 / 授权 / 外部操作才 alflow_ask_user，并给出推荐选项和默认选择。',
  '先 alflow_record_result 再 alflow_move_ticket；当前节点未结算会返回 node_round_open。',
  'gate 节点优先带 verdict(pass|fail)；main 已综合用户诉求和证据、确需越过审批 / 门禁 / 轮次等策略时，可传 overrideReason 直接收口，审计会保留理由和绕过的项目。',
  '卡住先 alflow_interrupt_node 或 alflow_read_node_session 查看后决定。',
  '未绑定先 alflow_bind_node_child；绑定不到再 alflow_dispatch(force=true)。',
  '不要重复派发；host 已自动结算 goal-complete 的轮次。',
  '给用户回话 / 关键进展用 alflow_record_activity 写清楚；没有自主写入时 host 才从对话兜底抓取。',
] as const

export class ServiceError extends Error {
  /**
   * #43 QA-1：结构化附加字段（可选）。工具层 toError 把它的顶层字段透传到 error（如拒绝子任务合并时附 parentTicketId / parentTicketNumber / number），
   * 与 alflow_record_release 失败条目的形状一致；没有 details 的错误输出不变。
   */
  constructor(
    message: string,
    readonly status = 400,
    readonly code = 'bad_request',
    /** #70：可选结构化详情（例如 main_lease_held 的 lease）。工具层会原样回给调用方。 */
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ServiceError'
  }
}

/**
 * 调用方归属（安全审查 M-S2）。新工具只允许两类会话写它们声明的项目：
 * ① 该项目的 main 会话；② 绑定了该项目某张票的编排会话（ticket.sessionId）。
 * 解析不出会话 id → unidentified；别的项目的 main / 绑在别的项目票上的会话 → mismatch。
 */
export type CallerScope = 'release' | 'workflow' | 'automation' | 'ticket' | 'secret'

const CALLER_CODES: Record<CallerScope, { unidentified: string; mismatch: string }> = {
  release: { unidentified: 'release_caller_unidentified', mismatch: 'release_caller_project_mismatch' },
  workflow: { unidentified: 'workflow_caller_unidentified', mismatch: 'workflow_caller_project_mismatch' },
  automation: { unidentified: 'automation_caller_unidentified', mismatch: 'automation_caller_project_mismatch' },
  // 建票（阻断-1，代码审查 r4）：调用方必须是目标项目的 main 或绑定了目标项目票的编排会话。
  ticket: { unidentified: 'ticket_caller_unidentified', mismatch: 'ticket_caller_project_mismatch' },
  // 安全审查 H1（#78）：项目 secrets 五件套必须校验调用方属于目标项目。
  secret: { unidentified: 'secret_caller_unidentified', mismatch: 'secret_caller_project_mismatch' },
}

/** 模板导入是全局资产、没有目标项目：调用方至少得是某个项目的 main 或某张票的编排会话。 */
const IMPORT_CALLER_CODES = { unidentified: 'workflow_caller_unidentified', mismatch: 'workflow_caller_not_orchestrator' }

const CALLER_UNIDENTIFIED_MESSAGE = '无法确认调用会话，不能执行该操作；请在项目 main 会话或绑定了该项目任务的编排会话里调用。'
const CALLER_MISMATCH_MESSAGE = '只有该项目的 main 会话，或绑定了该项目某张任务的编排会话可以执行；当前会话不属于该项目。'

/**
 * #114：活动 / 收件箱文案里的可读会话短 id。DSH 的会话 id 形如 `session-9bc778f9-…`，
 * 直接 slice(0, 8) 永远只会得到 `session-`；去掉前缀后再取 8 位。
 */
export const shortSessionId = (sessionId: string): string =>
  sessionId.replace(/^session-/, '').slice(0, 8)

/** #77 R2-2：同项目 main_changed 收件箱提醒的合并窗口（30 分钟，不论已读）。 */
const MAIN_CHANGED_DEDUPE_WINDOW_MS = 30 * 60_000

/**
 * #77 R1-4：项目自动化会话的唯一判定函数（事实来源 = project.automations[].sessionId）。
 * 返回绑定的项目 id；查不到返回 undefined。与 #69 服务层实现同名同语义，合入后只保留一份。
 */
export function automationSessionFor(
  state: Pick<Store, 'projects'>,
  sessionId: string | undefined,
): string | undefined {
  if (!sessionId) return undefined
  for (const project of state.projects) {
    if ((project.automations ?? []).some((automation) => automation.sessionId === sessionId)) return project.id
  }
  return undefined
}

/** 活动文本里的来源后缀：「（由项目 main 会话 3f9a1c2e 发起）」；label 总是以会话短 id 结尾。 */
function originSuffix(label: string | undefined): string {
  return label ? `（由${label} 发起）` : ''
}

/** 票上保留的发布记录历史条数（#24 FR-10.1，最新在前，超出丢最旧）。 */
const RELEASE_RECORDS_MAX = 20

/** 发布记录的身份：同版本 + 同发版票 = 同一条（#24 FR-10.2 幂等判定）。 */
function sameReleaseRecord(
  a: Pick<NonNullable<Ticket['releaseRecord']>, 'version' | 'releaseTicketId'> | undefined,
  b: Pick<NonNullable<Ticket['releaseRecord']>, 'version' | 'releaseTicketId'> | undefined,
): boolean {
  return !!a && !!b && a.version === b.version && (a.releaseTicketId ?? '') === (b.releaseTicketId ?? '')
}

/** 完成方式的身份：modeId / version / releaseTicketId 全相同（at 不参与，重写时 at 会变）。 */
function sameCompletionRecord(
  a: NonNullable<Ticket['completion']> | undefined,
  b: NonNullable<Ticket['completion']> | undefined,
): boolean {
  return !!a && !!b
    && a.modeId === b.modeId
    && (a.version ?? '') === (b.version ?? '')
    && (a.releaseTicketId ?? '') === (b.releaseTicketId ?? '')
}

/** 写入发布记录时保留历史：新记录在前，旧 releaseRecord 补进历史，最多 20 条。 */
function pushReleaseRecordHistory(current: Ticket, record: NonNullable<Ticket['releaseRecord']>): NonNullable<Ticket['releaseRecords']> {
  const history = current.releaseRecords ?? (current.releaseRecord ? [current.releaseRecord] : [])
  return [record, ...history].slice(0, RELEASE_RECORDS_MAX)
}

/** 审计文本里拼进来的 reason：折叠成单行（#24 FR-7.3；moveTicket.reason 是 main 亲笔多行文本，不在这里处理）。 */
function singleLineReason(reason: string | undefined, max = 500): string {
  return foldAuditText(String(reason ?? '')).slice(0, max)
}

const MAIN_OVERRIDE_MIN_CHARS = 4
const MAIN_OVERRIDE_MAX_CHARS = 2_000

/** main 可以代表用户执行被策略挡住的流转；子代理、用户接口和未知 actor 都不能伪造覆盖。 */
function normalizeMainOverrideReason(actor: string, value?: string): string | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  if (actor !== 'main') {
    throw new ServiceError('只有 main 可以使用 overrideReason 覆盖工作流策略。', 403, 'main_override_forbidden')
  }
  if ([...raw].length < MAIN_OVERRIDE_MIN_CHARS) {
    throw new ServiceError(
      `main 覆盖工作流策略必须写清业务理由（至少 ${MAIN_OVERRIDE_MIN_CHARS} 个字）。`,
      422,
      'main_override_reason_too_short',
    )
  }
  return [...raw].slice(0, MAIN_OVERRIDE_MAX_CHARS).join('')
}

function overrideAudit(reason: string | undefined, bypassed: readonly string[]): Activity['mainOverride'] | undefined {
  if (!reason) return undefined
  return { reason, bypassed: [...new Set(bypassed)] }
}

/** 活动流里的完成方式文案：「已上线 · 1.36.31」。 */
function describeCompletion(record: Ticket['completion']): string {
  if (!record) return ''
  return [record.modeName || record.modeId, record.version].filter(Boolean).join(' · ')
}

function normalizeProjectWorktreesRoot(value: string | null | undefined): string | undefined {
  if (value === undefined || value === null) return undefined
  const raw = value.trim()
  if (!raw) return undefined
  if (!isAbsolute(raw)) {
    throw new ServiceError('worktree 存储位置必须是绝对路径。', 422, 'invalid_worktrees_root')
  }
  return resolve(raw)
}

/** 项目登记过的流程 id：默认流程始终隐含在内；老项目没有 workflowIds 时只有默认流程可建票。 */
function normalizeWorkflowIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim().slice(0, 120) : ''
    if (id && !out.includes(id)) out.push(id)
    if (out.length >= 50) break
  }
  return out
}

export function registeredWorkflowIds(project: Pick<Project, 'defaultWorkflowId' | 'workflowIds'>): string[] {
  const ids = normalizeWorkflowIds(project.workflowIds)
  if (project.defaultWorkflowId && !ids.includes(project.defaultWorkflowId)) ids.unshift(project.defaultWorkflowId)
  return ids
}

function isWorkflowRegistered(project: Pick<Project, 'defaultWorkflowId' | 'workflowIds'>, workflowId: string): boolean {
  return workflowId === project.defaultWorkflowId || (project.workflowIds ?? []).includes(workflowId)
}

function withinRoot(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export interface RoleRegistryLike {
  list(projectTypeId?: string): Promise<RoleDef[]>
  get(id?: string): Promise<RoleDef | undefined>
  projectTypes: ProjectTypeDef[]
  create?: RoleRegistry['create']
  update?: RoleRegistry['update']
  delete?: RoleRegistry['delete']
  setModel?: RoleRegistry['setModel']
  sharedState?: RoleRegistry['sharedState']
  applyShared?: RoleRegistry['applyShared']
}

/** M31：自动续跑候选（当前节点 / 已绑定 / 未回写 / 过了 grace）。 */
export interface AutoResumeCandidate {
  ticketId: string
  nodeId: string
  ref: NodeSessionRef
  /** 票快照（host 用来拼续跑上下文；不要原地改）。 */
  ticket: Ticket
  step: WorkflowStepDef
  /** 已经自动续跑过 1 次：不再自动，只写人工提醒。 */
  exhausted: boolean
}

/**
 * M32：启动恢复清单的一条。只描述「停住了、需要 main 决定」的票，不代表 host 已经改过任何状态。
 * 分类 / 建议动作都在领域层算好，host 只负责拼指令 + 注入。
 */
export interface StartupRecoveryCandidate {
  ticketId: string
  ticketNumber: number
  title: string
  /** 当前节点（= ticket.status）。 */
  nodeId: string
  nodeTitle: string
  category: RecoveryCategory
  /** 给 main 的短建议（中文，直接进清单）。 */
  suggestion: string
  /** 当前节点的最新一轮；没有 = 这个节点还没派发过。 */
  ref?: NodeSessionRef
  /** 编排会话；没有 = 不能自动投递到这张票的 main，要让用户 / 对应 main 处理。 */
  sessionId?: string
  updatedAt: number
}

/** 把一轮的引用记进历史：同一节点同一轮只留一份，按开始时间排。 */
function archiveRound(current: Ticket, nodeId: string, ref: NodeSessionRef): void {
  current.nodeHistory ??= []
  current.nodeHistory = current.nodeHistory.filter((h) => !(h.nodeId === nodeId && h.round === ref.round))
  // autoResume 必须复制成普通对象：store 的写时复制只克隆两层，直接存 ref.autoResume 会留下
  // 指向 nodeSessions 的 Proxy，下一轮把新 ref 的 autoResume 改成 done 时历史也跟着变。
  current.nodeHistory.push({ nodeId, ...ref, ...(ref.autoResume ? { autoResume: { ...ref.autoResume } } : {}) })
  current.nodeHistory.sort((a, b) => a.startedAt - b.startedAt || a.round - b.round)
}

/** 平台 subagent 短名（t-25-dev-frontend-1）不是 sessionId；不能写进 nodeSessions.sessionId。 */
function isShortAgentName(value: string): boolean {
  return /^t-\d+-/.test(value)
}

/**
 * 审查 F1（P1-7）：嵌套布局的挂载路径会被 join 进主 worktree，先规范化并拒绝危险形状——
 * 空值 / 等于主仓库根、绝对路径、`..` 段。合法时返回以 `/` 分隔的相对路径（无首尾斜杠）。
 */
export function normalizeMountPath(binding: Pick<ProjectRepositoryBinding, 'name' | 'mountPath'>): string {
  // 空白 mountPath 视为未设置（表单可能存成空串），回退到仓库名。
  const raw = (binding.mountPath?.trim() || binding.name).trim()
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  const invalid = (reason: string) => new ServiceError(`关联仓库 ${binding.name} 的 mountPath ${reason}：${raw || '（空）'}`, 422, 'invalid_mount_path')
  // #9 S-3：控制字符（含换行 / 回车 / NUL）会同时污染目录名与主仓库 info/exclude 的单行 pattern
  //（一行变两行，排除规则失真），一律拒绝而不是静默截断。
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw invalid('不能包含控制字符（含换行 / 回车）')
  if (!segments.length) throw invalid('不能为空，也不能指向主仓库根目录')
  if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) throw invalid('必须是相对主 worktree 的路径')
  if (segments.some((segment) => segment === '..')) throw invalid('不能包含 ..')
  return segments.join('/')
}

/** 主 worktree 里已跟踪、且落在 `mountPath` 目录下的路径（字面匹配，不把路径当 glob）。 */
async function trackedPathsUnder(worktreePath: string, mountPath: string): Promise<string[]> {
  try {
    const { stdout } = await runFile('git', ['ls-files', '-z', '--', mountPath], {
      cwd: worktreePath,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_LITERAL_PATHSPECS: '1' },
    })
    return stdout.split('\0').map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

/** 挂载目录与主仓库已跟踪路径同名：子仓库 worktree 会盖掉这些文件，拒绝并提示改 mountPath。 */
function mountPathConflict(binding: Pick<ProjectRepositoryBinding, 'name'>, mountPath: string, tracked: string[]): ServiceError {
  return new ServiceError(
    `关联仓库 ${binding.name}：嵌套挂载路径 ${mountPath} 与主仓库已跟踪的路径冲突（${tracked.slice(0, 3).join('、')}${tracked.length > 3 ? ` 等 ${tracked.length} 个文件` : ''}）；` +
      '请为该仓库设置不冲突的 mountPath，或改用 layout=sibling。',
    409,
    'mount_path_conflict',
  )
}

/**
 * #9 D1：子仓库 worktree 的 exclude 归属（两条路径互斥）。
 * - 落在主 worktree 内（nested 布局，或历史 sibling 记录）：必须写**主仓库**共享 gitdir 的 info/exclude，
 *   否则主 worktree 的 `git status` 会把它当未跟踪目录，`alflow_commit_worktree` 默认模式（`git add -A`）
 *   会把它按 gitlink（160000）提交。
 * - 落在主 worktree 外（sibling 布局 = 与主 worktree 并列）：只有子仓库自己的 worktreesRoot 落在子仓库里才写子仓库 exclude；
 *   相对路径越出仓库（`../`）写成 pattern 没有意义，跳过。
 */
async function excludeSubWorktree(input: {
  projectRepoPath: string
  primaryWorktreePath?: string
  subRepoPath: string
  subPath: string
  subWorktreesRoot: string
}): Promise<void> {
  const insidePrimary = input.primaryWorktreePath
    ? relative(resolve(input.primaryWorktreePath), resolve(input.subPath)).replace(/\\/g, '/')
    : undefined
  if (
    insidePrimary
    && insidePrimary !== ''
    && insidePrimary !== '..'
    && !insidePrimary.startsWith('../')
    && !isAbsolute(insidePrimary)
  ) {
    await excludePaths(input.projectRepoPath, [insidePrimary])
    return
  }
  const subRelative = relative(resolve(input.subRepoPath), resolve(input.subWorktreesRoot)).replace(/\\/g, '/')
  if (subRelative && subRelative !== '..' && !subRelative.startsWith('../') && !isAbsolute(subRelative)) {
    await excludePaths(input.subRepoPath, [subRelative])
  }
}

/**
 * 审查 R2-4（P1-7）：嵌套挂载目标 <主 worktree>/<mountPath> 的父目录取 realpath 后必须仍落在主 worktree 的 realpath 之内，
 * 否则 mountPath 穿过主 worktree 里未跟踪的符号链接（`link/sub`，link → worktree 外）会把子仓库 worktree 物理上建到
 * 主 worktree（以及子代理沙箱）之外。目标可能还不存在：从它的父目录逐级向上找到第一个存在的祖先再取 realpath。
 */
export async function assertMountTargetInsideWorktree(
  binding: Pick<ProjectRepositoryBinding, 'name'>,
  worktreePath: string,
  mountPath: string,
): Promise<void> {
  const root = await realpath(resolve(worktreePath)).catch(() => resolve(worktreePath))
  let probe = dirname(join(worktreePath, mountPath))
  let actual: string | undefined
  // 主 worktree 本身存在，向上最多走到它这一层就一定能取到 realpath。
  for (let guard = 0; guard < 64; guard++) {
    actual = await realpath(probe).catch(() => undefined)
    if (actual) break
    const parent = dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  if (actual && actual !== root && !actual.startsWith(root + sep)) {
    throw new ServiceError(
      `关联仓库 ${binding.name} 的 mountPath ${mountPath} 经过符号链接落在主 worktree 之外（实际位置 ${actual}）；` +
        '子仓库 worktree 必须建在主 worktree 内，请改用不经过符号链接的 mountPath。',
      422,
      'invalid_mount_path',
    )
  }
}

/**
 * #130：关闭一条 canonical 消息（条件达成），不改变 read（用户读状态只由用户渠道改变）。
 * 返回是否真正改变。非 canonical 旧记录由 migrateInbox 处理，这里不动。
 */
function closeCanonicalMessage(e: InboxEvent, reason: string, now = Date.now()): boolean {
  if (!e.recipient || e.recipient === 'log') return false
  if ((e.status ?? 'pending') !== 'pending') return false
  e.status = 'resolved'
  e.resolveCondition ??= getMessageEntry(e.messageType)?.resolveCondition
  e.resolvedAt = now
  e.resolutionReason = reason
  e.updatedAt = now
  e.revision = (e.revision ?? 1) + 1
  return true
}

/** 只解决某个节点 / 轮次的提醒；其它节点的提醒不能被一次流转吞掉。 */
function resolveRoundInbox(state: Store, ticketId: string, nodeId?: string, round?: number): void {
  for (const e of state.inbox ?? []) {
    if (e.ticketId !== ticketId || e.type === 'agent_message') continue
    if (!e.recipient) continue
    if ((e.status ?? 'pending') !== 'pending') continue
    if (e.nodeId && nodeId && e.nodeId !== nodeId) continue
    if (round !== undefined && e.round !== undefined && e.round !== round) continue
    if (e.recipient === 'user' || e.recipient === 'main') {
      closeCanonicalMessage(e, e.messageType === 'main.result_missing' ? 'result.recorded' : e.messageType === 'main.resume_blocked' ? 'resume.succeeded' : 'node_changed')
    }
  }
}

/** 绑定成功后只清「未绑定」提醒；同一轮后续产生的 ended_no_result 仍需要 main 处理。 */
function resolveBindingInbox(state: Store, ticketId: string, nodeId: string, round?: number): void {
  for (const e of state.inbox ?? []) {
    if (e.ticketId !== ticketId || e.type === 'agent_message') continue
    if (!e.recipient || (e.status ?? 'pending') !== 'pending') continue
    if (e.nodeId && e.nodeId !== nodeId) continue
    if (round !== undefined && e.round !== undefined && e.round !== round) continue
    if (!/还没绑定|未绑定真实会话/u.test(`${e.title ?? ''}\n${e.detail ?? ''}`)) continue
    closeCanonicalMessage(e, 'resume.succeeded')
  }
}

/**
 * 派发已经成功后，前几轮「自动执行连续失败」的决策提醒就过期了。
 * 只收口这一类系统失败通知，不碰其它真实用户动作或 agent 留言。
 */
function resolveDispatchFailureInbox(state: Store, ticketId: string, nodeId: string): number {
  let resolved = 0
  for (const e of state.inbox ?? []) {
    if (e.ticketId !== ticketId || (e.status ?? 'pending') !== 'pending') continue
    if (!e.messageType || (e.recipient !== 'user' && e.recipient !== 'main')) continue
    if (e.nodeId && e.nodeId !== nodeId) continue
    if (!/自动执行连续失败/u.test(e.detail ?? '')) continue
    if (closeCanonicalMessage(e, 'result.recorded')) resolved++
  }
  return resolved
}

function lastVisitStartedAt(state: Store, ticket: Ticket, nodeId: string): number {
  let at = 0
  for (const activity of state.activities) {
    if (activity.ticketId === ticket.id && activity.type === 'transition' && activity.to === nodeId) {
      at = Math.max(at, activity.at)
    }
  }
  if (at > 0) return at
  return ticket.createdAt
}

function isHumanWorkflowGate(ticket: Ticket, step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.approvalBy === 'user' || (step.gate === true && !step.assigneeRole)
}

/**
 * #80 审查 r9 R7-1：waiting_human 是否真的有「在等人 / 等编排接管」的依据。
 * 未决问题 / 未读 user_action_required / 无主票待接管才算真的阻塞；否则 syncWorkObligations 会先清掉
 * waitReason 再处理陈旧轮次。settleStaleRateLimitedRounds 的前置跳过必须用同一口径，否则 429 计数丢失、
 * 陈旧轮次落回 ended_no_result → recover 立即可用。
 */
function waitingHumanBlocked(ticket: Ticket, inbox: InboxEvent[] | undefined, nodeId: string): boolean {
  if (ticket.orchestratorOrphaned) return true
  const blockingQuestion = ticket.openQuestions?.some((question) =>
    !question.resolvedAt && !question.repliedAt
    && (!question.nodeId || question.nodeId === nodeId))
  if (blockingQuestion) return true
  return (inbox ?? []).some((event) =>
    event.ticketId === ticket.id
    && !event.read
    && event.type === 'user_action_required'
    && (!event.nodeId || event.nodeId === nodeId))
}

function riskyWorkflowNode(ticket: Ticket, step: WorkflowStepDef | undefined): string | undefined {
  if (!step) return undefined
  if (!step.assigneeRole) {
    return step.critical || step.independent ? '关键/独立节点没有配置可自动派发的执行角色' : undefined
  }
  if (step.approvalBy === 'user') return '等待用户审批'
  if (step.recoveryKind) return undefined
  if (step.requiresAcceptedCommit || step.opens_pr === true || step.evidence === 'merge') {
    return ticket.mergedAt || ticket.acceptance?.decision === 'accepted'
      ? undefined
      : '合并前缺少绑定当前 commit 的用户验收记录'
  }
  if (step.requiresReleaseApproval || step.requiresReleaseLive) {
    if (ticket.release?.approval?.decision !== 'approved') return '正式发布前缺少批准的 ReleasePlan'
    if (step.requiresReleaseLive && ticket.release?.execution?.status !== 'live') return '正式发布目标尚未全部 live'
  }
  if ((step.evidence === 'deploy' || step.deploymentScope === 'staging' || step.deploymentScope === 'production') && !ticket.mergedAt) {
    return '部署前缺少已合入 main 的记录'
  }
  return undefined
}

/**
 * #30 子任务不单独合并：alflow_merge / merge_check / record_merge / merge_abort 对子任务一律 422 `subtask_merge_via_parent`，
 * 并带上父任务 id / 编号，让调用方改去父任务上做（存量 #7 这类分支已在 main 的子任务也一样拒绝）。
 */
function assertNotSubtaskForMerge(state: Store, ticket: Ticket): void {
  if (!ticket.parentId) return
  const parent = state.tickets.find((t) => t.id === ticket.parentId)
  throw new ServiceError(
    `子任务 #${ticket.number} 不单独合并，请在父任务 #${parent?.number ?? ticket.parentId} 上调用 alflow_merge（子任务分支会先并入父任务分支，再一起合入主干）。`,
    422,
    'subtask_merge_via_parent',
    // #43 QA-1：PRD 约定——拒绝时附父任务 id / 编号（PRD 写的 number = 被拒绝子任务的编号，与 record_release 条目同形）。
    { parentTicketId: ticket.parentId, parentTicketNumber: parent?.number, number: ticket.number },
  )
}

/** merge-tree 预演（不动工作区）：返回冲突文件；git 无法判定时返回 undefined。分支一律传完整 ref（S3：裸名以 - 开头会被当成选项）。 */
async function mergeTreeConflicts(repoPath: string, target: string, branch: string): Promise<string[] | undefined> {
  try {
    await runFile('git', ['merge-tree', '--write-tree', '--name-only', `refs/heads/${target}`, `refs/heads/${branch}`], { cwd: repoPath, maxBuffer: 16 * 1024 * 1024 })
    return []
  } catch (error) {
    const e = error as { code?: number; stdout?: string }
    if (typeof e.code !== 'number') return undefined
    const lines = String(e.stdout ?? '').split('\n')
    const files: string[] = []
    for (const line of lines.slice(1)) {
      if (!line.trim()) break
      files.push(line.trim())
    }
    return files.length ? files : ['(merge-tree 报告冲突但未列出文件)']
  }
}

/** prepareWorktree 逐仓库返回（P1-7 / P2-12）：主仓库 id=primary。 */
export interface PrepareRepositoryInfo {
  id: string
  name: string
  primary?: boolean
  path: string
  branch: string
  base: string
  baseSource: 'origin' | 'local'
  baseCommit?: string
  baseBehind?: number
  syncWarning?: string
}

/** P1-7 merge_check 逐仓库结果。 */
export type RepositoryMergeCheck = MergeCheckResult & {
  repositoryId: string
  name: string
  primary?: boolean
  reasons: string[]
  ok: boolean
}

/** P1-7 alflow_merge 逐仓库结果；merged=false 的仓库之后的仓库不再合并。 */
export interface RepositoryMergeOutcome {
  repositoryId: string
  name: string
  primary?: boolean
  merged: boolean
  targetBranch: string
  backupRef: string
  conflictFiles: string[]
  pushed: boolean
  mergedCommit?: string
  summary: string
}

/** #30 alflow_merge_check 的子任务清单条目：子任务分支与父分支 / 主干的关系。 */
export interface MergeChildCheck {
  ticketId: string
  number: number
  status: string
  branch?: string
  /** 子分支 HEAD 已是父分支 HEAD 的祖先（已并入）。 */
  contained: boolean
  /** 子分支 HEAD 已是主干祖先（存量：子任务曾单独合入 main）。 */
  onMain: boolean
  qaVerdict?: 'pass' | 'fail'
  worktreeDirty: boolean
  /** 子分支 vs 父分支的 merge-tree 预演冲突文件（仅未包含的子分支）。 */
  conflictFiles: string[]
  /** #30 M2：该子分支是 integration.conflict 登记的冲突时，冲突所在仓库（primary = 主仓库）。 */
  conflictRepositoryId?: string
}

/** alflow_dispatch 的结构化返回（P0-1）：queued=false 时必须带阻塞项，禁止笼统回复「宿主会继续处理」。 */
export interface QueueDispatchResult {
  queued: boolean
  dedupeKey: string
  /** queued=true 时的新工作项。 */
  itemId?: string
  state?: string
  kind?: string
  availableAt?: number
  /** force 重派时被关闭（done + closedReason=superseded）的旧派发项。 */
  closedItems: Array<{ itemId: string; dedupeKey: string; state: string; kind: string }>
  /** queued=false 时的阻塞项与建议动作。 */
  blocked?: {
    itemId: string
    dedupeKey: string
    state: string
    kind: string
    attempts: number
    lastError?: string
    availableAt: number
    manualOnly: boolean
    suggestedAction: string
  }
}

/** #72：alflow_record_deploy 成功后的自动推进结果（只在 release-flow 的 production-deploy 节点出现）。 */
export interface DeployAutoAdvanceInfo {
  fromNodeId: string
  toNodeId: string
  moved: boolean
  /** production-smoke 的派发工作项（tester，宿主持久工作项）。 */
  dispatch?: {
    nodeId: string
    role?: string
    itemId?: string
    dedupeKey?: string
    kind?: string
    state?: string
    availableAt?: number
  }
  /** 自动派发没有被宿主 worker 拾取（跨设备 / #41 B2）时，main 可代签的路径。 */
  hint?: string
  /** 已记 deploy，但自动流转 / 派发没成功时的说明（record_deploy 本身仍成功）。 */
  warning?: string
  /** 旧快照的 host 发布器门禁用已通过的用户发布授权重试过（mainOverride 留痕）。 */
  overrideUsed?: boolean
}

export interface RecordDeployOptions {
  rev?: string
  artifactMd5?: string
  /** #70 D2：实际部署产物 SHA-256（64 位 hex）；落 Ticket.deployedArtifactSha256 并写进 deploy 活动 / 发版记录。 */
  artifactSha256?: string
  environment?: string
  mainOverrideReason?: string
  /** 调用方会话 id（main 或发版节点子会话）；票没有编排会话时用它补上，派发工作项才知道派给谁；节点子代理记账 / 结算也用它。 */
  actorSessionId?: string
}

export interface RecordDeployOutcome {
  ticket: Ticket
  autoAdvance?: DeployAutoAdvanceInfo
}

/** #72：自动派发没被拾取（跨设备，#41 B2）时 main 的代签路径。正文里必须写清 onBehalfOf.round + attestation。 */
const DEPLOY_AUTO_ADVANCE_FALLBACK_HINT =
  '宿主 worker 会在下一个周期拾取 production-smoke 派发项并启动 tester。若 5 秒后 alflow_orchestration_snapshot 仍无该轮次（跨设备不拾取，#41 B2），main 可代签：' +
  '有 production-smoke 轮次时调 alflow_record_node_result({ticketId, nodeId:"production-smoke", round, status:"completed", verdict:"pass", summary:"<正式环境版本与关键路径验证>", onBehalfOf:{round}, attestation:"<≥20 字代签依据：公网版本 / 产物 hash / 关键路径验证>"})；' +
  '没有轮次就先 alflow_dispatch({ticketId, nodeId:"production-smoke", force:true}) 重排后再代签。'

/** 工作项是否仍「活着」：pending / leased / waiting_user 会被 worker 领取或等待人工；done / failed 已结束。 */
/**
 * #40 F4：该节点在本次进入（startedAt ≥ enteredAt）内、比 `current` 更早且已结算的轮次（finishedAt 且 resultStatus）。
 * 不区分 settled / main-attested / superseded：有结果就不该因为最新一轮中断 / 无结果而悄悄重跑。
 */
export function settledEarlierRoundThisVisit(
  ticket: Ticket,
  nodeId: string,
  current: NodeSessionRef,
  enteredAt: number,
): NodeSessionRef | undefined {
  const history: NodeSessionRef[] = (ticket.nodeHistory ?? []).filter((r) => r.nodeId === nodeId)
  return [...history, ...(ticket.nodeSessions?.[nodeId] ? [ticket.nodeSessions[nodeId]!] : [])]
    .filter((r) => r.round < current.round && r.startedAt >= enteredAt && !!r.finishedAt && !!r.resultStatus)
    .sort((a, b) => b.round - a.round)[0]
}

export function isActiveObligation(item: Pick<WorkObligation, 'state'>): boolean {
  return item.state === 'pending' || item.state === 'leased' || item.state === 'waiting_user'
}

function pushWorkObligation(
  state: Store,
  input: {
    ticket: Ticket
    kind: WorkObligationKind
    nodeId: string
    dedupeKey: string
    reason: string
    targetNodeId?: string
    verdict?: 'pass' | 'fail'
    extraBrief?: string
    execMode?: ExecMode
    execObjective?: string
    force?: boolean
    orchestratorSessionId?: string
    /** #55 R1-2：decision 的归属；缺省按 reason 归因（等待用户* → user，其余 orchestration）。 */
    decisionKind?: DecisionKind
    availableAt?: number
    /** #80：429 独立退避标记（at / strike / retryAt）。 */
    rateLimit?: WorkObligation['rateLimit']
    now?: number
  },
): boolean {
  state.obligations ??= []
  // P0-1：去重只看活跃项（pending / leased / waiting_user）。done / failed 的旧项不再占着键，
  // 否则失败一次之后同键永远排不进队列，force 重派也被静默吞掉。
  if (state.obligations.some((item) => item.dedupeKey === input.dedupeKey && isActiveObligation(item))) return false
  const now = input.now ?? Date.now()
  state.obligations.push({
    id: randomUUID(),
    dedupeKey: input.dedupeKey,
    engineVersion: WORK_OBLIGATION_ENGINE_VERSION,
    ticketId: input.ticket.id,
    projectId: input.ticket.projectId,
    nodeId: input.nodeId,
    kind: input.kind,
    state: 'pending',
    reason: input.reason,
    attempts: 0,
    availableAt: input.availableAt ?? now,
    createdAt: now,
    updatedAt: now,
    ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
    ...(input.verdict ? { verdict: input.verdict } : {}),
    ...(input.extraBrief ? { extraBrief: input.extraBrief } : {}),
    ...(input.execMode ? { execMode: input.execMode } : {}),
    ...(input.execObjective ? { execObjective: input.execObjective } : {}),
    ...(input.force === true ? { force: true } : {}),
    ...(input.orchestratorSessionId ? { orchestratorSessionId: input.orchestratorSessionId } : {}),
    ...(input.rateLimit ? { rateLimit: input.rateLimit } : {}),
    ...(input.kind === 'decision'
      ? { decisionKind: input.decisionKind ?? classifyDecisionReason(input.reason) }
      : {}),
  })
  return true
}

/** 换流程迁移入参（#33 A）。目标节点必须显式指定，不自动映射。 */
export interface TicketWorkflowMigrationInput {
  /** 目标流程模板 id：必须是该票所在项目登记过的流程。 */
  targetWorkflowId: string
  /** 目标节点 id：必须在目标模板里；终态票（allowFinal=true）没有当前节点可迁，可省略。 */
  targetNodeId?: string
  /** 终态票（done / cancelled）也允许迁移：只换流程快照，状态保持终态；此时 targetNodeId 可省略。缺省 false（终态票被拒）。 */
  allowFinal?: boolean
  /** 迁移理由，写进活动流。 */
  reason?: string
  /** 活动里的 actor；缺省 main。 */
  actor?: string
}

/** 换流程迁移结果：迁移后的票 + 本次写的活动。 */
export interface TicketWorkflowMigrationResult {
  ticket: Ticket
  activity: Activity
}

/**
 * 换流程迁移建议（只读，#33 A-3）：按节点 id 同名匹配给建议，不执行任何迁移。
 * 目标模板没有同名节点（或票停在系统态）时 requiresManualTarget = true，main 必须人工指定目标节点。
 */
export interface TicketWorkflowMigrationSuggestion {
  ticketId: string
  number: number
  title: string
  projectId: string
  currentWorkflowId: string
  currentWorkflowName?: string
  /** 当前节点 id；票停在系统态（blocked / done / cancelled / __KEEP_CURRENT__）时为 null。 */
  currentNodeId: string | null
  currentNodeTitle?: string
  targetWorkflowId: string
  targetWorkflowName?: string
  /** 目标流程是否登记在该票所在项目（项目默认流程隐含在允许集合里）。 */
  targetRegistered: boolean
  /** 同名节点建议；没有同名节点 / 当前是系统态 → null。 */
  suggestedNodeId: string | null
  suggestedNodeTitle?: string
  /** true = 需要人工指定目标节点。 */
  requiresManualTarget: boolean
  message: string
  /** 目标模板的全部节点，供 main 人工挑选。 */
  candidates: Array<{ nodeId: string; title: string; sameId: boolean }>
  /** 会挡住迁移的拒绝条件（只读预检，code 与 migrateTicketWorkflow 的拒绝码一致）。 */
  blockers: Array<{ code: string; message: string }>
  /** blockers 为空 = 可以迁移（仍需显式传 targetNodeId）。 */
  canMigrate: boolean
}

/**
 * #130 审查 F5：gate 合并 detail（host 权威文案 + main title + message）按码点确定性收敛到 user detail 上限 1000。
 * 优先保留 host 权威文案与 title，只截断 main 文案并加省略号；任意合法 message 都不得因合并而抛 detail_too_long。
 */
function mergeGateDetail(hostDetail: string, title: string, message: string, max = 1000): string {
  const head = `${hostDetail}\n\n${title}\n\n`
  const messageChars = [...message]
  const headLen = [...head].length
  if (headLen + messageChars.length <= max) return `${head}${message}`
  const room = max - headLen - 1
  if (room > 0) return `${head}${messageChars.slice(0, room).join('')}…`
  // 极端兜底：host 文案 + title 自身已占满上限（title ≤ 40、票标题 ≤ 500，正常不会发生）。
  // 仍保留 host 权威文案，剩余预算给 title / message。
  const hostChars = [...hostDetail]
  if (hostChars.length + 1 >= max) return `${hostChars.slice(0, max - 1).join('')}…`
  const rest = [...`${title}\n\n${message}`]
  const restRoom = Math.max(0, max - hostChars.length - 2)
  return `${hostDetail}\n${rest.slice(0, restRoom).join('')}…`
}

export class WorkbenchService {
  private roles?: RoleRegistryLike
  private root?: string
  private secrets?: SecretStore
  private diskProbe?: (path: string) => Promise<number>
  private devices?: DeviceRegistry
  private deviceProbeWarned = false
  /** P1-5：轮次被取代时由宿主中断对应子代理（best-effort）；server 注入，测试可观察。 */
  private interruptNodeSession?: (sessionId: string, ticketId: string, nodeId: string) => Promise<unknown> | unknown
  /** 同一张票的合并撤销 / 正式发布回滚都是不可并发的宿主副作用。 */
  private recoveryInFlight = new Set<string>()
  /** #70：本机设备身份（同步引擎注入）——main 租约设备信息 / 审批落票 deviceId / transition 的 actorDeviceId。未注入时（单测 / 纯本地）返回 undefined。 */
  private localDeviceIdResolver?: () => string | undefined | Promise<string | undefined>
  /** #70：设备名解析（同步引擎 deviceName），用于租约 / transition / lastTransition 的展示。 */
  private deviceNameResolver?: (deviceId: string) => Promise<string | undefined> | string | undefined
  /**
   * #105 B1（安全审查 r1）：工具层 guard 使用的同一份内存编排会话集合。
   * 归属判定只把它当「fail-closed 的否定证据」：state 不认、但该集合仍认的旧 main（换 main 后
   * resync 前的窗口），以及曾经是 main、现已让出 / 被替换的会话，都按不属于当前项目拒绝。
   */
  private liveOrchestratorSessions?: {
    has(sessionId: string): boolean
    wasMain?(sessionId: string): boolean
  }
  /** #24 FR-3.1：内置保护的依据 = 随包模板 id 集合 ∪ store 的 builtin 标记；同步里内置标记只增不减。 */
  private builtinTemplateIds = new Set<string>(BUNDLED_WORKFLOW_IDS)
  /** #24 FR-3.3：set_builtin(false) 一次性放行（本次运行内有效，重启后 seed 会按随包 id 重新保护）。 */
  private builtinProtectionReleased = new Set<string>()

  constructor(
    private readonly store: JsonStore,
    private readonly now: () => number = () => Date.now(),
  ) {}

  setRoles(roles: RoleRegistryLike): void {
    this.roles = roles
  }

  /** 数据目录；设置后 prepareWorktree 才会执行 setup / 写 .env。 */
  setPaths(paths: { root: string }): void {
    this.root = paths.root
    this.devices = new DeviceRegistry(join(paths.root, 'devices.json'))
  }

  private defaultWorktreesRoot(): string | undefined {
    return this.root ? join(this.root, 'worktrees') : undefined
  }

  /** 项目显式配置优先；未配置时把 worktree 放进仓库，使其位于 DSH workspace-write 边界内。 */
  worktreesRootForProject(project: Pick<Project, 'worktreesRoot' | 'repoPath'>): string | undefined {
    return project.worktreesRoot
      ?? (project.repoPath ? join(project.repoPath, '.dsh-worktrees', 'alflow-workbench') : this.defaultWorktreesRoot())
  }

  /** 注入磁盘可用空间探测（默认不探测；host 用 statfs 注入）。 */
  setDiskProbe(probe: (path: string) => Promise<number>): void {
    this.diskProbe = probe
  }

  setSecretStore(secrets: SecretStore): void {
    this.secrets = secrets
  }

  /** 注入「中断被取代轮次」的平台能力；不注入时只标记、不中断。 */
  setInterruptNodeSession(fn: (sessionId: string, ticketId: string, nodeId: string) => Promise<unknown> | unknown): void {
    this.interruptNodeSession = fn
  }

  /** #70：宿主注入本机设备 id（同步引擎 identity.deviceId）——main 租约设备信息 / 审批落票 deviceId / transition 的 actorDeviceId。 */
  setLocalDeviceIdResolver(fn: () => string | undefined | Promise<string | undefined>): void {
    this.localDeviceIdResolver = fn
  }

  /** #43 R6-1：兼容旧注入名（父任务自动推进入口按执行设备过滤）；与 setLocalDeviceIdResolver 等价。 */
  setLocalDeviceId(resolver: () => string | undefined | Promise<string | undefined>): void {
    this.localDeviceIdResolver = resolver
  }

  /** #70：宿主注入设备名解析（同步引擎 deviceName）。 */
  setDeviceNameResolver(fn: (deviceId: string) => Promise<string | undefined> | string | undefined): void {
    this.deviceNameResolver = fn
  }

  /**
   * #105 B1：由工具层在注册时注入当前进程的 live 编排会话集合（guard 用的同一个对象）。
   * 仅用于 ticketCallerAssociation 的 fail-closed 分类，不用于放行：state 已判定合法 / 跨项目的调用方不受影响。
   */
  setLiveOrchestratorSessions(sessions: { has(sessionId: string): boolean; wasMain?(sessionId: string): boolean } | undefined): void {
    this.liveOrchestratorSessions = sessions
  }

  async resolveLocalDeviceId(): Promise<string | undefined> {
    try {
      return (await this.localDeviceIdResolver?.()) || undefined
    } catch {
      return undefined
    }
  }

  async resolveDeviceName(deviceId?: string): Promise<string | undefined> {
    if (!deviceId) return undefined
    try {
      return await this.deviceNameResolver?.(deviceId)
    } catch {
      return undefined
    }
  }

  /** #102 · C：持久化回读调度器（宿主注入；未注入则只返回 persistCheck 提示，不排定时器）。 */
  private persistCheckScheduler?: (task: PersistCheckTask) => void
  setPersistCheckScheduler(scheduler: (task: PersistCheckTask) => void): void {
    this.persistCheckScheduler = scheduler
  }
  /** #102 · C：record_deploy 成功后触发发版事实对账（宿主注入；未注入则不发网络请求）。 */
  private releaseDeployReconciler?: (ticketId: string) => void
  setReleaseDeployReconciler(fn: (ticketId: string) => void): void {
    this.releaseDeployReconciler = fn
  }

  /** #102 · C：持久化回读调度入口（宿主的 scheduler 已注入时才排定时器）。 */
  private schedulePersistCheck(hint: PersistCheckHint, replay: () => Promise<unknown>): void {
    if (!this.persistCheckScheduler) return
    try {
      this.persistCheckScheduler({ hint, replay })
    } catch (error) {
      console.warn(`[alflow-workbench] persistCheck 调度失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** #102 · C：持久化回读不一致 → 活动流记 persist_lost warning（随后宿主重放本方写入）。 */
  async recordPersistLost(hint: PersistCheckHint, actualStatus: string | undefined): Promise<void> {
    await this.store.update((state) => {
      const current = state.tickets.find((t) => t.id === hint.ticketId)
      if (!current) return
      this.pushActivity(state, {
        ticketId: hint.ticketId,
        type: 'comment',
        actor: 'host',
        text: `persist_lost warning：持久化回读不一致（期望状态 ${hint.expectedStatus}，读到 ${actualStatus ?? '（票不存在）'}）；重放本方写入。`,
      })
    })
  }

  /** #102 审查 M1：回读到的状态既不是 expected 也不是 fromStatus → 票已被更新的合法流转推进，只记 info，不重放。 */
  async recordPersistSuperseded(hint: PersistCheckHint, actualStatus: string | undefined): Promise<void> {
    await this.store.update((state) => {
      const current = state.tickets.find((t) => t.id === hint.ticketId)
      if (!current) return
      this.pushActivity(state, {
        ticketId: hint.ticketId,
        type: 'comment',
        actor: 'host',
        text:
          `persist_superseded info：持久化回读时票已被更新的流转推进（原状态 ${hint.fromStatus ?? '未知'} → 期望 ${hint.expectedStatus}，` +
          `读到 ${actualStatus ?? '（票不存在）'}）；不重放、不告警。`,
      })
    })
  }

  /**
   * #102 · C：写发版事实对账结果（只读校验；不一致只写 mismatch + warning，不拒绝任何写入）。
   * 相同结果重复写入幂等（不刷 updatedAt、不重复写 warning 活动）。
   * #102 审查 B1：默认是**合并语义**（未传的字段保留 before，兼容「补 autoRecordedAt / 错误文案」这类部分更新）；
   * 一次完整对账结果传 `options.replaceOutcome=true`：结果字段整体替换（旧 mismatch / matchedAt 不残留），
   * 仅保留一次性的 autoRecordedAt 守卫（已经自动回写过就不再丢）。
   */
  async recordReleaseVerification(
    ticketId: string,
    input: TicketReleaseVerification,
    options: { replaceOutcome?: boolean } = {},
  ): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const normalized = normalizeReleaseVerification(input)
      if (!normalized) { ticket = current; return }
      const before = current.releaseVerification
      const next: TicketReleaseVerification = options.replaceOutcome
        ? { ...normalized }
        : { ...(before ?? {}), ...normalized }
      // 已经自动回写过的一次性守卫不能因为「完整结果里没带 autoRecordedAt」而丢（B1 根因）。
      if (options.replaceOutcome && before?.autoRecordedAt !== undefined && next.autoRecordedAt === undefined) {
        next.autoRecordedAt = before.autoRecordedAt
      }
      // 自动回写成功即清掉上一次的失败告警。
      if (next.autoRecordedAt !== undefined) delete next.autoRecordError
      // 同一期望 / 观测版本的 matchedAt 稳定（不随每轮对账刷新）。
      if (next.matchedAt !== undefined && before?.matchedAt !== undefined
        && before.expectedVersion === next.expectedVersion
        && before.observedVersion === next.observedVersion) {
        next.matchedAt = before.matchedAt
      }
      if (next.checkedAt === undefined) next.checkedAt = this.now()
      // #114 B2：对账结论全同（expected/observed/sha/detail/source/…，不含 checkedAt）就不写票面：
      // 不刷新 checkedAt、不动 updatedAt → 不会触发同步 outbox。上一次的 checkedAt 保留；
      // 「最后一次真正检查」的时钟只记内存（此函数无 status 暴露处，不持久化）。
      if (sameReleaseVerificationOutcome(before, next)) { ticket = current; return }
      current.releaseVerification = next
      current.updatedAt = this.now()
      const newlyMismatch = next.mismatch === true && (
        before?.mismatch !== true
        || before.expectedVersion !== next.expectedVersion
        || before.observedVersion !== next.observedVersion
        || before.observedSha !== next.observedSha
      )
      if (newlyMismatch) {
        this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor: 'host',
          text:
            `⚠ 发版对账 warning (mismatch)：期望版本 ${next.expectedVersion ?? '（未知）'}，` +
            `公网观测 ${next.observedVersion ?? '（无）'}` +
            `${next.observedSha ? `（sha256 ${next.observedSha.slice(0, 16)}…）` : ''}；` +
            `不一致，不回写成员票，等下一轮对账。${next.detail ? ` ${next.detail}` : ''}`,
        })
      }
      ticket = current
    })
    return ticket
  }


  /**
   * #9 QA-NEW-1 / P2-1：一个 worktree 顶层符号链接的真实目录（只收目录；坏链接 / 指向文件的链接忽略）。
   * 指向 worktree 自身或其祖先的链接（`x -> ..`）范围过宽，不收——那会把整层目录变成管理根。
   * P2-1：目标还必须落在允许范围（allowedParents）之内，否则只进 rejected（对账只告警不回收）——
   * 否则 agent 在自己 worktree 顶层 `ln -s <任意外部目录>` 就能让宿主 60s 巡检按进程组回收那里的进程
   * （符号链接一旦提交进仓库还会长期生效）。
   */
  private async linkedRootsOfWorktree(
    worktree: string,
    allowedParents: readonly string[],
  ): Promise<{ roots: string[]; rejected: string[] }> {
    const roots: string[] = []
    const rejected: string[] = []
    const entries = await readdir(worktree, { withFileTypes: true }).catch(() => [])
    // 祖先判断必须用真实路径比：macOS 的 /var → /private/var 会让逻辑路径与 realpath 对不上。
    const base = (await realpath(worktree).catch(() => resolve(worktree))).replace(/\/+$/, '')
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue
      const real = await realpath(join(worktree, entry.name)).catch(() => undefined)
      if (!real) continue
      if (!(await stat(real).then((info) => info.isDirectory()).catch(() => false))) continue
      const target = real.replace(/\/+$/, '')
      if (target === base || base.startsWith(`${target}/`)) continue
      if (!allowedParents.some((parent) => target === parent || target.startsWith(`${parent}/`))) {
        if (!rejected.includes(target)) rejected.push(target)
        continue
      }
      if (!roots.includes(target)) roots.push(target)
    }
    return { roots, rejected }
  }

  /**
   * P1-6 孤儿监听对账：端口池内 LISTEN 但没有活跃租约持有的进程；cwd 在 alflow 管理目录下才按进程组回收，
   * 其它只告警。回收写 cwd 所属项目的 env 活动「回收孤儿进程」（审查 F6：不再写进所有项目），并按注入的留痕通道记一条（dedupeKey=env:orphans）。
   */
  async reconcileOrphanEnv(options: { now?: number } = {}): Promise<import('../env/reconcile').ReconcileResult> {
    const now = options.now ?? this.now()
    const rt = this.envRuntime
    if (!rt?.listListeners) return { reclaimed: [], warned: [], pool: [] }
    const { state } = await this.store.snapshot()
    const projects = state.projects.filter((p) => !p.archived)
    // 每个项目自己的管理根：用于把回收的进程归属到 owning project。
    const rootsByProject = new Map<string, string[]>()
    const managedRoots = new Set<string>()
    for (const project of projects) {
      const roots = [project.worktreesRoot, this.worktreesRootForProject(project), project.repoPath ? join(project.repoPath, '.dsh-worktrees') : undefined]
        .filter((root): root is string => !!root)
        .map((root) => resolve(root))
      rootsByProject.set(project.id, roots)
      for (const root of roots) managedRoots.add(root)
    }
    if (this.root) managedRoots.add(resolve(join(this.root, 'worktrees')))
    // #9 QA-NEW-1：worktree 顶层符号链接指向的外部目录也算管理根——占位预览的 `site` 就是
    // `<worktree>/site → <worktreesRoot>/../placeholder-site`，进程 cwd 是真实路径，S-4 收紧后不再命中
    // 任何管理根，孤儿占位预览只告警不回收。只收「不是 worktree 自身或其祖先」的目录，
    // 不放宽对其它项目 / 其它设备路径的拒绝；按票归属项目，回收活动仍只写 cwd 所属项目。
    // #9 P2-1：链接目标再套一层白名单——每个项目的 worktrees 根取父目录（占位预览就在这一层）、
    // 仓库内 worktrees 根 repoPath/.dsh-worktrees（与既有管理根同口径，不放宽到整个主检出）、宿主数据目录。
    // 三者之外的链接目标（agent 自己 ln -s 出来的任意外部目录）只告警不回收。
    const allowedParents: string[] = []
    const addAllowedParent = async (path: string | undefined): Promise<void> => {
      if (!path) return
      const real = (await realpath(path).catch(() => resolve(path))).replace(/\/+$/, '')
      if (real && !allowedParents.includes(real)) allowedParents.push(real)
    }
    for (const project of projects) {
      for (const worktreesRoot of [project.worktreesRoot, this.worktreesRootForProject(project)]) {
        if (worktreesRoot) await addAllowedParent(dirname(resolve(worktreesRoot)))
      }
      if (project.repoPath) await addAllowedParent(join(project.repoPath, '.dsh-worktrees'))
    }
    await addAllowedParent(this.root)
    const linkedByProject = new Map<string, string[]>()
    const untrustedRoots: string[] = []
    for (const ticket of state.tickets) {
      if (ticket.archived) continue
      const paths = [ticket.worktree?.path, ...Object.values(ticket.repositoryWorktrees ?? {}).map((ref) => ref?.path)]
        .filter((path): path is string => !!path)
      for (const path of paths) {
        const { roots: linked, rejected } = await this.linkedRootsOfWorktree(path, allowedParents)
        for (const target of rejected) if (!untrustedRoots.includes(target)) untrustedRoots.push(target)
        if (!linked.length) continue
        linkedByProject.set(ticket.projectId, [...(linkedByProject.get(ticket.projectId) ?? []), ...linked])
        for (const root of linked) managedRoots.add(root)
      }
    }
    /**
     * cwd → 项目 id：显式管理根之下，或路径形如 …/.alflow-worktrees/[<设备>/]<项目 id>/… 、…/worktrees/<项目 id>/…。
     * 只按路径前缀 / 段归属，不用 isUnderManagedRoot 的「含 .alflow-worktrees 段即算管理目录」——那条会让所有项目都命中。
     */
    const projectOfCwd = (cwd: string | undefined): string | undefined => {
      if (!cwd) return undefined
      const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
      for (const project of projects) {
        const linked = linkedByProject.get(project.id) ?? []
        if (linked.some((rootPath) => {
          const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
          return !!root && (normalized === root || normalized.startsWith(`${root}/`))
        })) return project.id
      }
      for (const project of projects) {
        const underRoot = (rootsByProject.get(project.id) ?? []).some((rootPath) => {
          const root = rootPath.replace(/\\/g, '/').replace(/\/+$/, '')
          return !!root && (normalized === root || normalized.startsWith(`${root}/`))
        })
        if (underRoot) return project.id
      }
      for (const project of projects) {
        const id = project.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (new RegExp(`/(?:${MANAGED_SEGMENT}|worktrees)/(?:[^/]+/)?${id}/`).test(normalized)) return project.id
      }
      return undefined
    }
    const mode = state.settings?.envReconcileMode ?? 'reclaim'
    const result = await reconcileOrphanListeners({
      runtime: rt,
      projects: projects.map((p) => ({ id: p.id, envTemplate: p.envTemplate, worktreesRoot: p.worktreesRoot, repoPath: p.repoPath })),
      tickets: state.tickets,
      managedRoots: [...managedRoots],
      // #9 P2-1：被白名单挡掉的链接目标——命中它的监听只告警（reason 写明白名单），绝不回收。
      untrustedRoots,
      mode,
    })
    if (result.reclaimed.length) {
      const line = (item: { port: number; pid: number; cwd?: string }) => `端口 ${item.port} pid=${item.pid}${item.cwd ? `（${item.cwd}）` : ''}`
      const lines = result.reclaimed.map(line)
      await this.store.update((s) => {
        const byProject = new Map<string, typeof result.reclaimed>()
        for (const item of result.reclaimed) {
          const owner = projectOfCwd(item.cwd)
          if (!owner) continue
          byProject.set(owner, [...(byProject.get(owner) ?? []), item])
        }
        for (const [owner, items] of byProject) {
          // 归属不到任何项目的回收只进内部留痕，不往别的项目活动流里写噪音。
          if (!s.projects.some((project) => project.id === owner && !project.archived)) continue
          this.pushActivity(s, {
            projectId: owner,
            type: 'env',
            actor: 'host',
            text: `回收孤儿进程：${items.map(line).join('；')}`,
          })
        }
      })
    }
    if (result.warned.length) {
      console.warn(`[alflow-workbench] 端口对账：${result.warned.length} 个端口池内监听未被回收（${[...new Set(result.warned.map((w) => w.reason))].join('；')}）`)
    }
    return result
  }

  /**
   * P1-5：中断被取代轮次的子代理并留痕。失败只记活动，不影响流转（superseded 状态已落盘，
   * 工具 guard 会拒绝它后续的留言 / 回写）。
   */
  private async interruptSupersededSessions(
    items: Array<{ sessionId: string; nodeId: string; round: number }>,
    ticketId: string,
  ): Promise<void> {
    for (const item of items) {
      if (!item.sessionId || !this.interruptNodeSession) continue
      try {
        await this.interruptNodeSession(item.sessionId, ticketId, item.nodeId)
        await this.recordInterruptOutcome(ticketId, item.nodeId, item.round, true)
      } catch (error) {
        await this.recordInterruptOutcome(ticketId, item.nodeId, item.round, false, error instanceof Error ? error.message : String(error))
      }
    }
  }

  private async recordInterruptOutcome(ticketId: string, nodeId: string, round: number, ok: boolean, error?: string): Promise<void> {
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        round,
        text: ok
          ? `已中断被取代轮次：节点「${nodeId}」第 ${round} 轮`
          : `中断被取代轮次失败（节点「${nodeId}」第 ${round} 轮）：${(error ?? '未知错误').slice(0, 300)}`,
      })
    })
  }

  /** 项目 secrets 的 key 列表（不含值），供 RPC / 工具使用。 */
  async listSecretKeys(projectId: string, actorSessionId?: string): Promise<string[]> {
    await this.assertSecretCallerActive(actorSessionId)
    // #78：传了调用会话就校验目标项目归属；未传（undefined）是宿主可信路径，保持原行为。
    if (actorSessionId !== undefined) {
      const { state } = await this.store.snapshot()
      this.assertSecretCallerInState(state, projectId, actorSessionId)
    }
    return this.secrets?.keys(projectId) ?? Promise.resolve([])
  }

  /**
   * 设置 / 删除项目 secrets（唯一入口；UI 与 alflow_set_env_secret 都走这里）。
   * 审计只记 key 和操作，值不进活动流、日志、返回值。
   */
  async setEnvSecrets(
    projectId: string,
    values: Record<string, string | null>,
    actor = 'user',
    actorSessionId?: string,
  ): Promise<{ keys: string[]; activity: Activity }> {
    await this.assertSecretCallerActive(actorSessionId)
    if (!this.secrets) throw new ServiceError('宿主没有配置 secrets 存储。', 503, 'service_unavailable')
    const entries = Object.entries(values ?? {})
    if (entries.length === 0) throw new ServiceError('没有要设置的 secret。', 422, 'empty_secrets')
    let keys: string[] = []
    let activity!: Activity
    await this.store.update(async (state) => {
      // #78：在事务内、写入 secrets 与活动之前校验项目归属（拒绝 = 零副作用）。
      if (actorSessionId !== undefined) this.assertSecretCallerInState(state, projectId, actorSessionId)
      else if (!state.projects.some((p) => p.id === projectId)) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      try {
        keys = await this.secrets!.set(projectId, values)
      } catch (error) {
        throw new ServiceError((error as Error).message, (error as { status?: number }).status ?? 400, 'invalid_secret')
      }
      const set = entries.filter(([, v]) => v !== null).map(([k]) => k)
      const removed = entries.filter(([, v]) => v === null).map(([k]) => k)
      const parts = [
        set.length ? `设置 ${set.join(', ')}` : '',
        removed.length ? `删除 ${removed.join(', ')}` : '',
      ].filter(Boolean)
      activity = this.pushActivity(state, { projectId, type: 'secret', actor, text: `secret ${parts.join('；')}（只记 key）` })
    })
    return { keys, activity }
  }

  /** 删除项目全部 secrets（UI 的「清空」；审计一条）。 */
  async deleteEnvSecrets(projectId: string, actor = 'user', actorSessionId?: string): Promise<{ deleted: boolean; activity: Activity }> {
    await this.assertSecretCallerActive(actorSessionId)
    if (!this.secrets) throw new ServiceError('宿主没有配置 secrets 存储。', 503, 'service_unavailable')
    let activity!: Activity
    await this.store.update(async (state) => {
      // #78：同 setEnvSecrets，事务内先校验归属，再删除与写活动。
      if (actorSessionId !== undefined) this.assertSecretCallerInState(state, projectId, actorSessionId)
      else if (!state.projects.some((p) => p.id === projectId)) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      await this.secrets!.delete(projectId)
      activity = this.pushActivity(state, { projectId, type: 'secret', actor, text: 'secret 清空项目全部 key（只记操作）' })
    })
    return { deleted: true, activity }
  }

  /** 加密导出到本机 exports/；返回值不含任何 secret 值，只含路径、项目与 key 数量。 */
  async exportSecrets(projectId: string, passphrase: string, actorSessionId?: string): Promise<{ file: string; projectId: string; keys: number }> {
    await this.assertSecretCallerActive(actorSessionId)
    if (!this.root) throw new ServiceError('数据目录未初始化。', 503, 'service_unavailable')
    if (!this.secrets) throw new ServiceError('宿主没有配置 secrets 存储。', 503, 'service_unavailable')
    const { state } = await this.store.snapshot()
    // #78：归属校验优先于 secrets.get / 建目录 / 写文件；被拒不产生任何文件。
    if (actorSessionId !== undefined) this.assertSecretCallerInState(state, projectId, actorSessionId)
    else if (!state.projects.some((project) => project.id === projectId)) {
      throw new ServiceError('项目不存在。', 404, 'project_not_found')
    }
    const values = await this.secrets.get(projectId)
    const encrypted = encryptSecrets(projectId, values, String(passphrase ?? ''), this.now())
    const dir = join(this.root, 'exports')
    await mkdir(dir, { recursive: true })
    const file = join(dir, `alflow-secrets-${projectId.slice(0, 12)}-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}.json`)
    await writeFile(file, encrypted, { encoding: 'utf8', mode: 0o600 })
    return { file, projectId, keys: Object.keys(values).length }
  }

  /** 导入加密文件到本机 secrets；项目 id 必须一致，密钥值不写活动流或返回值。 */
  async importSecrets(
    file: string,
    passphrase: string,
    actor = 'user',
    actorSessionId?: string,
  ): Promise<{ projectId: string; keys: string[]; activity: Activity }> {
    // #78：先解析调用方（解析不出即拒，不读文件）；归属校验在解密得到 projectId 之后、写入之前。
    await this.assertSecretCallerActive(actorSessionId)
    if (!isAbsolute(file)) throw new ServiceError('导入文件必须使用绝对路径。', 422, 'invalid_secret_file')
    const buffer = await readFile(file).catch(() => undefined)
    if (!buffer) throw new ServiceError('secrets 文件不存在或无法读取。', 404, 'secret_file_not_found')
    if (buffer.length > 2 * 1024 * 1024) throw new ServiceError('secrets 文件过大。', 413, 'secret_file_too_large')
    let decrypted: ReturnType<typeof decryptSecrets>
    try {
      decrypted = decryptSecrets(buffer.toString('utf8'), String(passphrase ?? ''))
    } catch (error) {
      throw new ServiceError((error as Error).message, 422, 'secret_decrypt_failed')
    }
    const { state } = await this.store.snapshot()
    if (!state.projects.some((project) => project.id === decrypted.projectId)) {
      throw new ServiceError('secrets 文件属于另一个不存在的项目。', 409, 'secret_project_mismatch')
    }
    if (actorSessionId !== undefined) this.assertSecretCallerInState(state, decrypted.projectId, actorSessionId)
    // 事务内复核归属（setEnvSecrets 内再做一次）；写入前拒绝不产生任何副作用。
    const written = await this.setEnvSecrets(decrypted.projectId, decrypted.secrets, actor, actorSessionId)
    return { projectId: decrypted.projectId, keys: written.keys, activity: written.activity }
  }

  /** 角色列表（内置 + 自定义），供 RPC / 工具 / TaskEnvelope 使用。 */
  listRoles(projectTypeId?: string): Promise<RoleDef[]> {
    return this.roles?.list(projectTypeId) ?? Promise.resolve([])
  }

  /** 把角色注册表的可共享部分投影到 Store，供跨设备同步引擎监听；模型/provider 选择仍是本机。 */
  async publishSharedRoles(): Promise<void> {
    if (!this.roles?.sharedState) return
    const shared = await this.roles.sharedState()
    await this.store.update((state) => {
      state.roles = [shared]
    })
  }

  async applySharedRoles(raw: unknown): Promise<void> {
    await this.roles?.applyShared?.(raw)
  }

  getRole(id?: string): Promise<RoleDef | undefined> {
    return this.roles?.get(id) ?? Promise.resolve(undefined)
  }

  async createRole(input: Parameters<RoleRegistry['create']>[0]): Promise<RoleDef> {
    if (!this.roles?.create) throw new ServiceError('角色注册表未初始化或不支持创建。', 503, 'roles_unavailable')
    try {
      return await this.roles.create(input)
    } catch (error) {
      throw new ServiceError((error as Error).message, 422, 'invalid_role')
    }
  }

  async updateRole(id: string, patch: Parameters<RoleRegistry['update']>[1]): Promise<RoleDef> {
    if (!this.roles?.update) throw new ServiceError('角色注册表未初始化或不支持更新。', 503, 'roles_unavailable')
    try {
      return await this.roles.update(id, patch)
    } catch (error) {
      throw new ServiceError((error as Error).message, 422, 'invalid_role')
    }
  }

  async deleteRole(id: string): Promise<void> {
    if (!this.roles?.delete) throw new ServiceError('角色注册表未初始化或不支持删除。', 503, 'roles_unavailable')
    try {
      await this.roles.delete(id)
    } catch (error) {
      throw new ServiceError((error as Error).message, 422, 'invalid_role')
    }
  }

  async setRoleModel(id: string, model: RoleModelConfig | null): Promise<RoleDef> {
    if (!this.roles?.setModel) throw new ServiceError('角色注册表未初始化或不支持配置模型。', 503, 'roles_unavailable')
    try {
      return await this.roles.setModel(id, model)
    } catch (error) {
      throw new ServiceError((error as Error).message, 422, 'invalid_role')
    }
  }

  /** 按任务与节点查负责角色配置的大模型（未配置或无角色返回 undefined）。 */
  async getRoleModelForNode(ticket: Pick<Ticket, 'workflowId' | 'workflowSteps' | 'assigneeRole'>, nodeId: string) {
    // 优先读项目当前最新流程模板上的节点角色，避免老票快照里的旧角色（如 developer）挡住新改的 ui_designer。
    const { state } = await this.store.snapshot()
    const liveWf = state.workflows.find((w) => w.templateId === ticket.workflowId)
    const liveStep = liveWf ? findStep(liveWf.steps, nodeId) : undefined
    const snapStep = findStep(ticket.workflowSteps, nodeId)
    const roleId = liveStep?.assigneeRole || snapStep?.assigneeRole || ticket.assigneeRole
    if (!roleId) return undefined
    const role = await this.getRole(roleId)
    return role?.model ? { role, model: role.model } : undefined
  }

  /** 记录角色模型切换结果（成功或降级回退）到任务活动流，避免静默回退不可见。 */
  async recordModelApplied(
    ticketId: string,
    nodeId: string,
    input: {
      roleId: string
      roleLabel: string
      sessionId: string
      ok: boolean
      applied?: RoleModelConfig
      wanted: RoleModelConfig
      via?: string
      fallback?: string
      error?: string
    },
  ): Promise<void> {
    await this.store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticketId)
      if (!current) return
      const short = shortSessionId(input.sessionId)
      const text = input.ok && input.applied
        ? `角色模型已生效（${input.roleLabel}/${input.roleId} → ${input.applied.provider}/${input.applied.model}${input.applied.effort ? ` · ${input.applied.effort}` : ''}，会话 ${short}${input.via ? `，via ${input.via}` : ''}${input.fallback === 'effort_fallback' ? '，思考档位回退默认' : ''}）`
        : `⚠️ 角色模型切换失败（${input.roleLabel}/${input.roleId} 期望 ${input.wanted.provider}/${input.wanted.model}，原因：${input.error || input.fallback || '未知'}），已回退默认模型（会话 ${short}）`
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: 'host',
        nodeId,
        text,
      })
    })
  }

  /** 只读性能路径：返回 copy-on-write 缓存，不得修改返回对象。 */
  snapshot() {
    return this.store.snapshot()
  }

  /** 返回独立副本；外部需要隔离的读取继续使用。 */
  read() {
    return this.store.read()
  }

  /** 少数需要独立可变副本的调用方使用；普通只读路径不要调用。 */
  readIsolated() {
    return this.store.read()
  }

  meta() {
    return this.store.meta()
  }

  // ── 项目 ──

  async createProject(input: {
    name: string
    description?: string
    workspaceId?: string
    repoPath?: string
    gitRemoteUrl?: string
    gitProvider?: Project['gitProvider']
    worktreesRoot?: string
    baseBranch?: string
    releaseBranch?: string
    defaultWorkflowId?: string
    /** 项目登记过的流程模板 id；defaultWorkflowId 始终隐含在内。 */
    workflowIds?: string[]
  }): Promise<Project> {
    if (AUDIT_CONTROL_CHARS.test(String(input.name ?? ''))) {
      throw new ServiceError('项目名不能包含换行或控制字符。', 422, 'invalid_project_name')
    }
    const name = String(input.name ?? '').trim().slice(0, 200)
    if (!name) throw new ServiceError('项目名不能为空。')
    const base = input.baseBranch?.trim() || undefined
    const release = input.releaseBranch?.trim() || undefined
    const worktreesRoot = normalizeProjectWorktreesRoot(input.worktreesRoot)
    if (worktreesRoot && input.repoPath && resolve(worktreesRoot) === resolve(input.repoPath)) {
      throw new ServiceError('worktree 存储位置不能与主仓库相同。', 422, 'invalid_worktrees_root')
    }
    if (base && release && base !== release) {
      throw new ServiceError(`项目只维护一条主干分支，baseBranch（${base}）与 releaseBranch（${release}）必须一致。`, 422, 'branch_mismatch')
    }
    const trunk = base ?? release
    const now = this.now()
    let project: Project = {
      id: randomUUID(),
      name,
      description: input.description?.trim(),
      workspaceId: input.workspaceId,
      repoPath: input.repoPath,
      gitRemoteUrl: input.gitRemoteUrl?.trim() || undefined,
      gitProvider: input.gitProvider,
      worktreesRoot,
      baseBranch: trunk,
      releaseBranch: trunk,
      defaultWorkflowId: input.defaultWorkflowId,
      ...(normalizeWorkflowIds(input.workflowIds).length ? { workflowIds: normalizeWorkflowIds(input.workflowIds) } : {}),
      createdAt: now,
      archived: false,
    }
    await this.store.update((state) => {
      // 一个项目一个流程：模板在建项目时就定死（不传就用第一个内置模板），之后建票不能再换。
      // 显式传的 id 原样存（模板可能还没灌入，比如刚启动 / 测试里先建项目后灌模板）；真不存在留给建票时报。
      project.defaultWorkflowId = input.defaultWorkflowId ?? state.workflows[0]?.templateId
      state.projects.push(project)
    })
    if (input.repoPath) {
      project = await this.refreshProjectRepositories(project.id).catch(() => project)
    }
    return project
  }

  // ── 模板 ──

  /** 更新项目的仓库 / 基线分支 / 工作区绑定。 */
  async updateProject(input: {
    id: string
    name?: string
    repoPath?: string
    gitRemoteUrl?: string
    gitProvider?: Project['gitProvider']
    worktreesRoot?: string | null
    baseBranch?: string
    releaseBranch?: string
    workspaceId?: string
    description?: string
    setupCommands?: string[]
  }): Promise<Project> {
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === input.id)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      if (typeof input.name === 'string' && AUDIT_CONTROL_CHARS.test(input.name)) {
        throw new ServiceError('项目名不能包含换行或控制字符。', 422, 'invalid_project_name')
      }
      if (input.name?.trim()) current.name = input.name.trim().slice(0, 200)
      if (input.repoPath !== undefined) current.repoPath = input.repoPath || undefined
      if (input.gitRemoteUrl !== undefined) current.gitRemoteUrl = input.gitRemoteUrl.trim() || undefined
      if (input.gitProvider !== undefined) current.gitProvider = input.gitProvider
      if (input.worktreesRoot !== undefined) {
        const worktreesRoot = normalizeProjectWorktreesRoot(input.worktreesRoot)
        if (worktreesRoot && current.repoPath && resolve(worktreesRoot) === resolve(current.repoPath)) {
          throw new ServiceError('worktree 存储位置不能与主仓库相同。', 422, 'invalid_worktrees_root')
        }
        if (worktreesRoot) current.worktreesRoot = worktreesRoot
        else delete current.worktreesRoot
      }
      if (input.baseBranch !== undefined && input.releaseBranch !== undefined) {
        const base = input.baseBranch.trim()
        const release = input.releaseBranch.trim()
        if (base && release && base !== release) {
          throw new ServiceError(`项目只维护一条主干分支，baseBranch（${base}）与 releaseBranch（${release}）必须一致。`, 422, 'branch_mismatch')
        }
        const trunk = base || release || undefined
        current.baseBranch = trunk
        current.releaseBranch = trunk
      } else if (input.baseBranch !== undefined) {
        const trunk = input.baseBranch.trim() || undefined
        current.baseBranch = trunk
        current.releaseBranch = trunk
      } else if (input.releaseBranch !== undefined) {
        const trunk = input.releaseBranch.trim() || undefined
        current.baseBranch = trunk
        current.releaseBranch = trunk
      }
      if (input.workspaceId !== undefined) {
        const workspaceId = input.workspaceId || undefined
        current.workspaceId = workspaceId
      }
      if (input.description !== undefined) current.description = input.description || undefined
      if (input.setupCommands !== undefined) {
        current.setupCommands = input.setupCommands.map((c) => c.trim()).filter(Boolean).slice(0, 50)
      }
      project = current
    })
    if (input.repoPath !== undefined) {
      project = await this.refreshProjectRepositories(project.id).catch(() => project)
    }
    return project
  }

  /**
   * 登记 / 调整项目允许的流程（项目多流程）。
   * - workflowIds 是完整替换；defaultWorkflowId 始终隐含在允许集合里。
   * - defaultWorkflowId 传了就换成它（不在登记列表里会自动加进列表）。
   * - 登记时不校验模板是否存在（与建项目一致），建票时再报 workflow_not_found / workflow_not_registered。
   */
  async setProjectWorkflows(input: {
    projectId: string
    workflowIds: string[]
    defaultWorkflowId?: string
    actor?: string
    /** 工具层传入的调用会话 id：传了就按项目归属校验调用方，并在活动里记来源（M-S2）；宿主面板命令不传。 */
    actorSessionId?: string
  }): Promise<Project> {
    if (input.actorSessionId) await this.assertActorRoundActive(input.actorSessionId)
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === input.projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const origin = input.actorSessionId
        ? this.callerOriginInState(state, input.projectId, input.actorSessionId, 'workflow')
        : undefined
      if (!Array.isArray(input.workflowIds)) {
        throw new ServiceError('workflowIds 必须是数组。', 422, 'invalid_workflow_ids')
      }
      const ids = normalizeWorkflowIds(input.workflowIds)
      const nextDefault = input.defaultWorkflowId?.trim() || current.defaultWorkflowId
      if (nextDefault && !ids.includes(nextDefault)) ids.unshift(nextDefault)
      if (ids.length) current.workflowIds = ids
      else delete current.workflowIds
      if (input.defaultWorkflowId?.trim()) current.defaultWorkflowId = nextDefault
      project = current
      this.pushActivity(state, {
        projectId: current.id,
        type: 'workflow',
        actor: input.actor || 'main',
        text: `项目流程登记：默认「${current.defaultWorkflowId ?? '未设置'}」；允许 ${ids.length ? ids.join('、') : '（仅默认流程）'}${originSuffix(origin)}`,
        ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
      })
    })
    return project
  }

  /**
   * 自动化绑定：把宿主定时任务（schedule）绑到项目，并声明触发后建票用哪套流程。
   * 启停与下次触发时间以宿主为准，这里只存绑定关系（随项目同步到其它设备）。
   */
  async setProjectAutomation(input: {
    projectId: string
    scheduleId: string
    workflowId?: string
    title?: string
    remove?: boolean
    actor?: string
    /** 工具层传入的调用会话 id：传了就按项目归属校验调用方，并在活动里记来源（M-S2）；宿主面板命令不传。 */
    actorSessionId?: string
  }): Promise<Project> {
    const scheduleId = String(input.scheduleId ?? '').trim().slice(0, 120)
    if (!scheduleId) throw new ServiceError('scheduleId 不能为空。', 422, 'invalid_schedule_id')
    if (input.actorSessionId) await this.assertActorRoundActive(input.actorSessionId)
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === input.projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const origin = input.actorSessionId
        ? this.callerOriginInState(state, input.projectId, input.actorSessionId, 'automation')
        : undefined
      const rest = (current.automations ?? []).filter((item) => item.scheduleId !== scheduleId)
      if (!input.remove) {
        const workflowId = input.workflowId?.trim() || undefined
        if (workflowId && !isWorkflowRegistered(current, workflowId)) {
          throw new ServiceError(
            `项目没有登记流程「${workflowId}」，不能绑定自动化；先登记流程。`,
            422,
            'workflow_not_registered',
          )
        }
        rest.push({
          scheduleId,
          ...(workflowId ? { workflowId } : {}),
          ...(input.title?.trim() ? { title: input.title.trim().slice(0, 200) } : {}),
        })
      }
      if (rest.length) current.automations = rest
      else delete current.automations
      project = current
      this.pushActivity(state, {
        projectId: current.id,
        type: 'workflow',
        actor: input.actor || 'main',
        text: input.remove
          ? `自动化解绑：${scheduleId}${originSuffix(origin)}`
          : `自动化绑定：${scheduleId}${input.workflowId?.trim() ? ` → 流程「${input.workflowId.trim()}」` : '（用项目默认流程）'}${originSuffix(origin)}`,
        ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
      })
    })
    return project
  }

  /**
   * 从本机仓库自动回填项目/关联仓库的共享 Git 地址和逻辑位置。
   * 绑定 repoPath 时立即执行；同步引擎也会周期调用，覆盖“绑定后才补配 origin”的场景。
   */
  async refreshProjectRepositories(projectId: string): Promise<Project> {
    const { state } = await this.store.snapshot()
    const current = state.projects.find((item) => item.id === projectId)
    if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const discovered = await discoverProjectRepositories(current)
    if (!discovered.changed) return current
    let updated!: Project
    await this.store.update((draft) => {
      const target = draft.projects.find((item) => item.id === projectId)
      if (!target) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      target.gitRemoteUrl = discovered.project.gitRemoteUrl
      target.gitProvider = discovered.project.gitProvider
      target.baseBranch = discovered.project.baseBranch
      target.releaseBranch = discovered.project.releaseBranch
      if (discovered.project.repositories) target.repositories = discovered.project.repositories
      else delete target.repositories
      updated = JSON.parse(JSON.stringify(target)) as Project
    })
    return updated
  }

  async setProjectArchived(projectId: string, archived: boolean): Promise<Project> {
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      current.archived = archived
      project = current
    })
    return project
  }

  /**
   * 把项目落到本地工作区。已有 repoPath 时绝不覆盖；
   * Git 凭证由本机配置，工作台只传 remote URL。
   */
  async cloneProject(projectId: string, parentDir?: string): Promise<{ project: Project; repoPath: string }> {
    const { state } = await this.store.snapshot()
    const project = state.projects.find((item) => item.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    if (project.repoPath) {
      const ready = await stat(project.repoPath).then((value) => value.isDirectory()).catch(() => false)
      if (ready) return { project, repoPath: project.repoPath }
      throw new ServiceError(`项目记录的本机路径不存在：${project.repoPath}`, 409, 'repo_path_missing')
    }
    if (!project.gitRemoteUrl) throw new ServiceError('项目没有 Git 远程地址，不能跨设备克隆。', 422, 'git_remote_missing')
    if (parentDir !== undefined && !isAbsolute(parentDir)) throw new ServiceError('克隆父目录必须是绝对路径。', 422, 'invalid_parent_dir')
    const rootDir = parentDir?.trim() || join(homedir(), 'alflow', 'repos')
    const slug = project.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'project'
    const repoPath = join(rootDir, `${slug}-${project.id.slice(0, 8)}`)
    const exists = await stat(repoPath).catch(() => undefined)
    if (exists) throw new ServiceError(`目标目录已存在：${repoPath}`, 409, 'clone_target_exists')
    try {
      await cloneRemote(project.gitRemoteUrl, repoPath)
    } catch (error) {
      throw new ServiceError(`Git clone 失败：${(error as Error).message}`, 422, 'git_clone_failed')
    }
    const updated = await this.updateProject({
      id: projectId,
      repoPath,
      ...(project.gitProvider ? {} : { gitProvider: detectProvider(project.gitRemoteUrl) }),
    })
    return { project: updated, repoPath }
  }

  exportAll() {
    return this.store.export()
  }

  /**
   * 导出写到 <root>/exports/<时间戳>.json 并返回绝对路径。
   * Desktop 内嵌页里浏览器下载（a[download]）会被 Electron 丢掉、window.prompt 也不支持，
   * 所以导入导出都走面板内弹层：导入粘贴、导出写文件 + 复制。
   */
  async exportToFile() {
    if (!this.root) throw new ServiceError('数据目录未初始化。', 503, 'service_unavailable')
    const doc = { ok: true, ...(await this.exportAll()) }
    const dir = join(this.root, 'exports')
    await mkdir(dir, { recursive: true })
    const file = join(dir, `alflow-workbench-${new Date(this.now()).toISOString().replace(/[:.]/g, '-')}.json`)
    const text = JSON.stringify(doc, null, 2)
    await writeFile(file, text, 'utf8')
    return { file, bytes: Buffer.byteLength(text) }
  }

  importAll(document: unknown) {
    return this.store.import(document)
  }

  // ── 快照备份 / 恢复（M12-A） ──

  createBackup(label?: string) {
    return this.store.backup(label)
  }

  listBackups() {
    return this.store.listBackups()
  }

  /** 恢复会覆盖全部数据：调用方（UI）二次确认后传 confirm=true；恢复前自动留一份 pre-restore 快照。 */
  restoreBackup(id: string, options: { confirm: true }) {
    return this.store.restore(id, options)
  }

  /**
   * 为任务准备 worktree（幂等）。项目必须已绑定 repoPath。
   * 已有 worktree 且仍注册 → 复用；否则创建并回填 ticket.worktree。
   */
  async prepareWorktree(
    ticketId: string,
    worktreesRoot?: string,
    options: {
      confirmSetup?: boolean
      syncBase?: boolean
      allowStaleBase?: boolean
      /** 跨设备交接：从 origin/<fromBranch> 继续，而不是从项目基线新建。 */
      fromBranch?: string
      expectedCommit?: string
      repositoryMode?: 'local' | 'acceptance' | 'execution'
    } = {},
  ): Promise<{
    ticket: Ticket
    reused: boolean
    setup?: SetupResult & { envFile?: boolean; trackedEnv?: boolean }
    baseSource: 'origin' | 'local'
    syncWarning?: string
    /** P1-7 / P2-12：逐仓库的 worktree 与基线信息（主仓库 id=primary）。 */
    repositories: PrepareRepositoryInfo[]
  }> {
    let ticket!: Ticket
    let reused = false
    let setup: (SetupResult & { envFile?: boolean; trackedEnv?: boolean }) | undefined
    let baseSource: 'origin' | 'local' = 'local'
    let syncWarning: string | undefined
    let primarySync: Awaited<ReturnType<typeof syncBaseBranch>> | undefined
    const repositoriesOut: PrepareRepositoryInfo[] = []
    // 二次确认必须在任何副作用之前：有 setupCommands 而未确认 → 428，把命令列出来给 UI。
    {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, ticketId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
      if (!options.confirmSetup && project.setupCommands?.length) {
        throw new ServiceError(
          `项目配置了 ${project.setupCommands.length} 条环境初始化命令，将在 worktree 里执行，需先确认：\n${project.setupCommands.join('\n')}`,
          428,
          'setup_confirmation_required',
        )
      }
      // 审查 F1：嵌套挂载路径的形状校验、与主仓库已跟踪路径的冲突检查都放在任何副作用之前
      //（绝对路径 / .. 会被 join 进主 worktree；同名目录会被子仓库 worktree 盖掉）。
      // 已有 worktree 记录的仓库这里不查：循环里确认登记后直接复用，不因用户检出的其它分支误报。
      for (const binding of project.repositories ?? []) {
        if (current.repositoryWorktrees?.[binding.id]) continue
        if (!binding.repoPath || (binding.layout ?? 'nested') !== 'nested') continue
        const mountPath = normalizeMountPath(binding)
        const tracked = project.repoPath ? await trackedPathsUnder(project.repoPath, mountPath) : []
        if (tracked.length) throw mountPathConflict(binding, mountPath, tracked)
      }
    }
    await this.store.update(async (state) => {
      const current = this.getTicket(state, ticketId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
      // DSH 的 workspace-write 以会话 workspace 为根。把默认 worktree 放进仓库内部，
      // 使 macOS / Windows / Linux 的子代理都能在沙箱内直接写任务分支；显式配置
      // project.worktreesRoot 或调用方 fallback 时仍尊重其位置。
      const effectiveWorktreesRoot =
        project.worktreesRoot ??
        worktreesRoot ??
        join(project.repoPath, '.dsh-worktrees', 'alflow-workbench')
      if (current.worktree && (await isWorktree(project.repoPath, current.worktree.path))) {
        reused = true
      } else {
        try {
          const trunk = mainBranchOf(project)
          let baseBranch: string | undefined = options.fromBranch || trunk
          // 默认从远程基线拉最新：只 fetch，不改用户本地分支；失败回退本地并带 warning。
          // 跨设备交接显式给 fromBranch 时由 ensureWorktree 拉该远端分支并校验固定 commit。
          if (options.fromBranch) {
            baseSource = 'origin'
          } else if (options.syncBase !== false) {
            const synced = await syncBaseBranch(project.repoPath, trunk)
            baseBranch = synced.ref
            baseSource = synced.source
            syncWarning = synced.warning
            primarySync = synced
            if (synced.stale && !options.allowStaleBase) {
              throw new ServiceError(
                `origin/${trunk} 落后本地 ${trunk}，新 worktree 会从旧代码开始；先 push/fast-forward，或显式传 allowStaleBase=true。`,
                409,
                'base_branch_stale',
              )
            }
          }
          const result = await ensureWorktree({
            repoPath: project.repoPath,
            baseBranch,
            ...(options.fromBranch ? { fromBranch: options.fromBranch } : {}),
            ...(options.expectedCommit ? { expectedCommit: options.expectedCommit } : {}),
            repositoryMode: options.repositoryMode ?? 'local',
            projectId: project.id,
            ticketNumber: current.number,
            worktreesRoot: effectiveWorktreesRoot,
          })
          const baseCommit = await runGit(project.repoPath, ['rev-parse', '--short', '--verify', '--quiet', `${result.base}^{commit}`]).catch(() => undefined)
          current.worktree = { path: result.path, branch: result.branch, base: result.base, ...(baseCommit ? { baseCommit } : {}) }
          reused = result.reused
        } catch (error) {
          if (error instanceof WorktreeError) throw new ServiceError(error.message, error.status, error.code)
          throw error
        }
      }
      // P2-12：基线来源 / 落后数 / 告警落在 worktree 引用上，TaskEnvelope 与 launch prompt 据此提示。
      if (current.worktree) {
        current.worktree.baseSource = baseSource
        const primarySynced = primarySync
        if (primarySynced?.remoteAhead) current.worktree.baseBehind = primarySynced.remoteAhead
        if (syncWarning) current.worktree.syncWarning = syncWarning
        repositoriesOut.push({
          id: 'primary',
          name: project.name,
          primary: true,
          path: current.worktree.path,
          branch: current.worktree.branch,
          base: current.worktree.base,
          baseSource,
          ...(current.worktree.baseCommit ? { baseCommit: current.worktree.baseCommit } : {}),
          ...(primarySynced?.remoteAhead ? { baseBehind: primarySynced.remoteAhead } : {}),
          ...(syncWarning ? { syncWarning } : {}),
        })
      }
      // P1-7 多仓库：为项目登记的每个关联仓库建同票分支的 worktree。
      // 默认嵌套在主 worktree 的 <mountPath> 下（落在子代理沙箱可写范围内），并写入主仓库 info/exclude 防误提交。
      current.repositoryWorktrees ??= {}
      for (const binding of project.repositories ?? []) {
        // #118 SR-1：关联仓库 id 不能占用保留键（primary / 原型保留键），否则主仓 HEAD 会被覆盖或键被静默丢弃。
        // 正常入口（自动发现 / store 归一化 / handoff）已拒绝；这里对内存里的坏数据再兜一层，绝不写进
        // repositoryWorktrees（fail-closed）。
        if (isReservedRepositoryId(binding.id)) {
          throw new ServiceError(
            `项目关联仓库 id 使用了保留名「${binding.id}」，不能准备 worktree；请在项目配置里改用其它 id。`,
            422,
            'invalid_repository_id',
          )
        }
        if (!binding.repoPath) {
          repositoriesOut.push({ id: binding.id, name: binding.name, path: '', branch: '', base: '', baseSource: 'local', syncWarning: '仓库未绑定本机路径（repoPath），跳过 worktree。' })
          continue
        }
        const subWorktreesRoot = binding.worktreesRoot ?? project.worktreesRoot ?? effectiveWorktreesRoot
        const existing = current.repositoryWorktrees[binding.id]
        if (existing && (await isWorktree(binding.repoPath, existing.path))) {
          repositoriesOut.push({
            id: binding.id,
            name: binding.name,
            path: existing.path,
            branch: existing.branch,
            base: existing.base,
            baseSource: existing.baseSource ?? 'local',
            ...(existing.baseBehind ? { baseBehind: existing.baseBehind } : {}),
            ...(existing.syncWarning ? { syncWarning: existing.syncWarning } : {}),
          })
          // #9 D1：历史记录里落在主 worktree 内的子仓库 worktree（旧 sibling 路径）复用时也要补主仓 exclude。
          await excludeSubWorktree({
            projectRepoPath: project.repoPath,
            ...(current.worktree?.path ? { primaryWorktreePath: current.worktree.path } : {}),
            subRepoPath: binding.repoPath,
            subPath: existing.path,
            subWorktreesRoot,
          }).catch(() => undefined)
          continue
        }
        try {
          const trunk = binding.baseBranch ?? project.baseBranch ?? 'main'
          let baseBranch: string = trunk
          let subSource: 'origin' | 'local' = 'local'
          let subSync: Awaited<ReturnType<typeof syncBaseBranch>> | undefined
          if (options.syncBase !== false) {
            subSync = await syncBaseBranch(binding.repoPath, trunk)
            baseBranch = subSync.ref
            subSource = subSync.source
          }
          const layout = binding.layout ?? 'nested'
          const mountPath = layout === 'nested' ? normalizeMountPath(binding) : ''
          // #9 D1：sibling 布局必须与主 worktree 并列（<root>/<pid>/t-<n>-<repoId>）。旧实现建在
          // <root>/<pid>/t-<n>/<repoId>——主 worktree 内部，且只写子仓库 exclude、不写主仓 exclude，
          // 主 worktree 的 git status 会把它当未跟踪目录，alflow_commit_worktree 默认模式会按 gitlink 提交。
          const explicitPath = layout === 'nested' && current.worktree
            ? join(current.worktree.path, mountPath)
            : join(subWorktreesRoot, project.id, `t-${current.number}-${binding.id}`)
          if (layout === 'nested' && current.worktree) {
            // 审查 F1：挂载目录与主仓库已跟踪路径同名 → 拒绝并提示改 mountPath；否则子仓库 worktree 会盖掉这些文件。
            // 准备阶段已对主仓库检出查过一次；这里按任务 worktree 的实际内容再查（基线可能与检出不同）。
            // 目录里只有未跟踪文件的情况由 ensureWorktree 的「非空即拒绝」兜底。
            // 审查 R2-4：挂载目标的父目录不能经符号链接落到主 worktree 之外（否则子仓库 worktree 建到沙箱外）。
            await assertMountTargetInsideWorktree(binding, current.worktree.path, mountPath)
            const tracked = await trackedPathsUnder(current.worktree.path, mountPath)
            if (tracked.length) {
              throw mountPathConflict(binding, mountPath, tracked)
            }
          }
          const sub = await ensureWorktree({
            repoPath: binding.repoPath,
            baseBranch,
            repositoryMode: options.repositoryMode ?? 'local',
            projectId: project.id,
            ticketNumber: current.number,
            worktreesRoot: effectiveWorktreesRoot,
            path: explicitPath,
            pathLayout: layout,
          })
          // 落在主 worktree 内 → 写主仓库共享 gitdir 的 info/exclude；落在外面 → 按需写子仓库自己的 exclude。
          await excludeSubWorktree({
            projectRepoPath: project.repoPath,
            ...(current.worktree?.path ? { primaryWorktreePath: current.worktree.path } : {}),
            subRepoPath: binding.repoPath,
            subPath: sub.path,
            subWorktreesRoot,
          }).catch(() => undefined)
          const subBaseCommit = await runGit(binding.repoPath, ['rev-parse', '--short', '--verify', '--quiet', `${sub.base}^{commit}`]).catch(() => undefined)
          current.repositoryWorktrees[binding.id] = {
            path: sub.path,
            branch: sub.branch,
            base: sub.base,
            baseSource: subSource,
            ...(subBaseCommit ? { baseCommit: subBaseCommit } : {}),
            ...(subSync?.remoteAhead ? { baseBehind: subSync.remoteAhead } : {}),
            ...(subSync?.warning ? { syncWarning: subSync.warning } : {}),
          }
          this.pushActivity(state, {
            ticketId: current.id,
            type: 'worktree',
            actor: 'host',
            text: `${sub.reused ? '复用' : '创建'}关联仓库 worktree ${binding.name} ${sub.branch} → ${sub.path}（基线：${subSource === 'origin' ? `origin/${trunk}` : `本地 ${trunk}`}）${subSync?.warning ? `；${subSync.warning}` : ''}`,
          })
          repositoriesOut.push({
            id: binding.id,
            name: binding.name,
            path: sub.path,
            branch: sub.branch,
            base: sub.base,
            baseSource: subSource,
            ...(subSync?.remoteAhead ? { baseBehind: subSync.remoteAhead } : {}),
            ...(subSync?.warning ? { syncWarning: subSync.warning } : {}),
          })
        } catch (error) {
          if (error instanceof WorktreeError) throw new ServiceError(`关联仓库 ${binding.name}：${error.message}`, error.status, error.code)
          throw error
        }
      }
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'worktree',
        actor: 'host',
        text:
          `${reused ? '复用' : '创建'} worktree ${current.worktree.branch} → ${current.worktree.path}` +
          `（基线：${baseSource === 'origin' ? `origin/${options.fromBranch ?? project.baseBranch}` : `本地 ${project.baseBranch ?? 'HEAD'}`}）` +
          (syncWarning ? `；${syncWarning}` : ''),
      })
      // 环境准备：.env（secrets）→ exclude → 共享缓存 → setupCommands（per-worktree 标记）。
      // 放在 worktree 活动之后，活动流顺序才是「创建 worktree → 环境初始化」。
      if (this.root && current.worktree) {
        const wt = current.worktree
        const allSecrets = (await this.secrets?.get(project.id).catch(() => ({}))) ?? {}
        // HOST_ONLY 部署/发布凭据只允许正式发布 runner 注入，不进入 Agent 可读的 .env 和 setup 环境。
        const secrets = partitionHostOnlySecrets(allSecrets, state.settings?.syncEnabled === true).agent
        if (Object.keys(secrets).length) {
          const w = await writeEnvFile(wt.path, secrets)
          setup = { envFile: true, trackedEnv: w.tracked } as never
        }
        try {
          await excludePaths(project.repoPath, ['.env'])
        } catch {
          /* 非 git 仓库或无 common dir：跳过 exclude */
        }
        const cache = await ensureSharedCache(this.root, project.id)
        if (project.setupCommands?.length) {
          const r = await runSetup({
            root: this.root,
            projectId: project.id,
            worktreePath: wt.path,
            commands: project.setupCommands,
            env: { ...process.env, ...secrets, ALFLOW_SHARED_CACHE: cache },
          })
          wt.setupHash = r.hash
          wt.setupAt = this.now()
          wt.setupFailed = !r.ok
          setup = { ...(setup ?? ({} as never)), ...r }
          this.pushActivity(state, {
            ticketId: current.id,
            type: 'setup',
            actor: 'host',
            text: r.skipped
              ? `环境初始化跳过（标记 ${r.hash} 已存在）`
              : r.ok
                ? `环境初始化完成（${r.results.length} 条命令，${Math.round(r.results.reduce((a, b) => a + b.durationMs, 0) / 1000)}s）`
                : `环境初始化失败：${r.results.at(-1)?.cmd ?? ''} → ${r.results.at(-1)?.tail ?? ''}`.slice(0, 600),
          })
        } else {
          wt.setupFailed = false
        }
      }
      current.updatedAt = this.now()
      ticket = current
    })
    return { ticket, reused, baseSource, repositories: repositoriesOut, ...(syncWarning ? { syncWarning } : {}), ...(setup ? { setup } : {}) }
  }

  /** 接手/交接 accept 后由 host 切换代码权限；验收模式会由 worktree pre-commit 拒绝提交。 */
  async setWorktreeRepositoryMode(
    ticketId: string,
    mode: 'local' | 'acceptance' | 'execution',
  ): Promise<{ ticketId: string; mode: string }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((item) => item.id === ticket.projectId)
    if (!project?.repoPath || !ticket.worktree?.path) {
      throw new ServiceError('任务还没有本机 worktree。', 422, 'worktree_missing')
    }
    try {
      await setWorktreePolicy(project.repoPath, ticket.worktree.path, mode)
    } catch (error) {
      if (error instanceof WorktreeError) throw new ServiceError(error.message, error.status, error.code)
      throw error
    }
    await this.store.update((draft) => {
      const current = this.getTicket(draft, ticketId)
      this.pushActivity(draft, {
        ticketId,
        type: 'worktree',
        actor: 'host',
        text:
          mode === 'execution'
            ? `当前设备已获得任务执行权，worktree 切换到 execution（允许修改并提交）`
            : mode === 'acceptance'
              ? `worktree 切换到 acceptance（只允许构建/部署/验收，禁止提交）`
              : `worktree 切换到 local 模式`,
      })
      current.updatedAt = this.now()
    })
    return { ticketId, mode }
  }

  /**
   * B 领取远程验收时，把 A 指定的目标映射到 B 本机设备注册表/项目服务。
   * deviceId、serial 和本机路径只写 B 的 Project 本地覆盖，同步序列化会剥离。
   */
  async bindAcceptanceTarget(projectId: string, targetId: string): Promise<{ kind: 'service' | 'real' | 'mumu' | 'avd' | 'ios-simulator'; label?: string }> {
    if (targetId === `service:${projectId}`) return { kind: 'service', label: '项目本地服务' }
    const deviceId = targetId.startsWith('device:') ? targetId.slice('device:'.length) : targetId
    const device = (await this.listDevices()).find((item) => item.id === deviceId)
    if (!device) throw new ServiceError(`B 本机找不到验收目标：${targetId}`, 404, 'acceptance_target_missing')
    const { state } = await this.store.snapshot()
    const project = state.projects.find((item) => item.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const template: EnvTemplate = {
      ...(project.envTemplate ?? {}),
      device: {
        ...(project.envTemplate?.device ?? {}),
        kind: device.kind,
        deviceId: device.id,
        ...(device.label ? { label: device.label } : {}),
        ...(device.packageName ? { packageName: device.packageName } : {}),
        ...(device.apk ? { apk: device.apk } : {}),
        ...(device.appPath ? { appPath: device.appPath } : {}),
        ...(device.bundleId ? { bundleId: device.bundleId } : {}),
      },
    }
    await this.setProjectEnvTemplate(projectId, template, `acceptance:${targetId}`)
    return { kind: device.kind, ...(device.label ? { label: device.label } : {}) }
  }

  /**
   * 把项目当前登记的 Workbench worktree 迁到 project.worktreesRoot。
   * - 分支已经登记在另一个现存目录（例如 DS 盘 .dsh-worktrees）时，只修正工单引用，不再复制。
   * - 当前目录仍是有效 linked worktree 时，移动到 <targetRoot>/<projectId>/t-<number>。
   * - 缺失、目标冲突、非 linked worktree 的残留目录只报告，不擅自删除。
   */
  async migrateProjectWorktrees(projectId: string): Promise<{
    projectId: string
    targetRoot: string
    moved: Array<{ ticketId: string; number: number; from: string; to: string; strategy: 'git' | 'copy-repair' }>
    repointed: Array<{ ticketId: string; number: number; from: string; to: string }>
    skipped: Array<{ ticketId: string; number: number; reason: string; path: string }>
    failed: Array<{ ticketId: string; number: number; from: string; to: string; error: string }>
  }> {
    const report = {
      projectId,
      targetRoot: '',
      moved: [] as Array<{ ticketId: string; number: number; from: string; to: string; strategy: 'git' | 'copy-repair' }>,
      repointed: [] as Array<{ ticketId: string; number: number; from: string; to: string }>,
      skipped: [] as Array<{ ticketId: string; number: number; reason: string; path: string }>,
      failed: [] as Array<{ ticketId: string; number: number; from: string; to: string; error: string }>,
    }

    await this.store.update(async (state) => {
      const project = state.projects.find((p) => p.id === projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      if (!project.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
      if (!project.worktreesRoot) {
        throw new ServiceError('项目还没有配置 worktree 存储位置（worktreesRoot）。', 422, 'worktrees_root_not_set')
      }
      report.targetRoot = project.worktreesRoot

      for (const current of state.tickets.filter((t) => t.projectId === projectId)) {
        const worktree = current.worktree
        if (!worktree) continue
        const from = worktree.path
        if (withinRoot(project.worktreesRoot, from) && (await isWorktree(project.repoPath, from))) {
          report.skipped.push({ ticketId: current.id, number: current.number, reason: 'already_in_target_root', path: from })
          continue
        }

        const registered = await worktreePathForBranch(project.repoPath, worktree.branch).catch(() => undefined)
        if (!(await isWorktree(project.repoPath, from))) {
          if (registered && registered !== from && (await isWorktree(project.repoPath, registered))) {
            worktree.path = registered
            current.updatedAt = this.now()
            this.pushActivity(state, {
              ticketId: current.id,
              type: 'worktree',
              actor: 'host',
              text: `修正 worktree 登记：${from} → ${registered}`,
            })
            report.repointed.push({ ticketId: current.id, number: current.number, from, to: registered })
          } else {
            report.skipped.push({ ticketId: current.id, number: current.number, reason: 'source_not_registered', path: from })
          }
          continue
        }

        const to = join(project.worktreesRoot, project.id, basename(from))
        if (resolve(from) === resolve(to)) {
          report.skipped.push({ ticketId: current.id, number: current.number, reason: 'already_at_target', path: from })
          continue
        }
        if (await stat(to).catch(() => undefined)) {
          report.skipped.push({ ticketId: current.id, number: current.number, reason: 'target_exists', path: to })
          continue
        }
        try {
          const strategy = await moveWorktree(project.repoPath, from, to)
          worktree.path = to
          current.updatedAt = this.now()
          this.pushActivity(state, {
            ticketId: current.id,
            type: 'worktree',
            actor: 'host',
            text: `迁移 worktree：${from} → ${to}（${strategy === 'git' ? 'Git move' : '复制 + repair'}）`,
          })
          report.moved.push({ ticketId: current.id, number: current.number, from, to, strategy })
        } catch (error) {
          report.failed.push({
            ticketId: current.id,
            number: current.number,
            from,
            to,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    })
    return report
  }

  /**
   * 模板库上限（#24 FR-4）：模板数 ≤ 100 且 全部模板紧凑 JSON 字节和 ≤ 2 MiB；导入与编辑两条写路径都校验。
   * 覆盖 / 编辑按净增量计算：编辑后超限且比编辑前更大才拒绝（历史超限的模板不锁死）。超限 → workflow_too_large（413）。
   */
  private assertWorkflowLibraryWithinLimit(state: Store, candidate: WorkflowDef, replacingId?: string): void {
    const beforeCount = state.workflows.length
    const beforeBytes = state.workflows.reduce((total, item) => total + workflowJsonBytes(item), 0)
    const others = replacingId
      ? state.workflows.filter((item) => item.templateId !== replacingId)
      : state.workflows
    const afterCount = others.length + 1
    const afterBytes = others.reduce((total, item) => total + workflowJsonBytes(item), 0) + workflowJsonBytes(candidate)
    const countBad = afterCount > WORKFLOW_LIBRARY_LIMITS.maxCount && afterCount > beforeCount
    const bytesBad = afterBytes > WORKFLOW_LIBRARY_LIMITS.maxBytes && afterBytes > beforeBytes
    if (!countBad && !bytesBad) return
    const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
    throw new ServiceError(
      `模板库已达上限：当前 ${beforeCount} 个 / ${mb(beforeBytes)}，加入后 ${afterCount} 个 / ${mb(afterBytes)}` +
        `（上限 ${WORKFLOW_LIBRARY_LIMITS.maxCount} 个 / 2 MiB）。目前没有删除单个模板的入口：` +
        '可用 alflow_edit_workflow 精简模板，或用快照恢复（store.restore）回到之前的版本。',
      413,
      'workflow_too_large',
    )
  }

  /** 这个模板此刻是否受内置保护：随包 id 集合 ∪ store.builtin，减去本次运行内 set_builtin(false) 放行的。 */
  private workflowBuiltinProtected(templateId: string, existing: WorkflowDef | undefined): boolean {
    if (this.builtinProtectionReleased.has(templateId)) return false
    return existing?.builtin === true || this.builtinTemplateIds.has(templateId)
  }

  /**
   * 导入模板（唯一新建入口）。先过导入边界（类型 / 文本上限 / 规模上限），再过图校验；不合规直接拒绝、不落盘。
   * - templateId 已存在且没显式传 overwrite → workflow_exists（409）。
   * - 内置模板（随包 id 集合 ∪ store.builtin）一律禁止覆盖 → workflow_builtin_protected（409）；要改内置模板用 editWorkflow。
   * - 覆盖时 revision +1，并在登记了该模板的项目上写一条 workflow 活动；
   *   #24 FR-2：覆盖 = 整体替换模板，并按 editWorkflow 同口径刷新未归档在途票快照 / 标 needsMapping（进返回值）。
   * - #24 FR-4：模板数与模板库总量（紧凑 JSON ≤ 2 MiB）超限 → workflow_too_large（413），不落盘。
   */
  async importWorkflow(
    def: WorkflowDef,
    options: { overwrite?: boolean; actorSessionId?: string } = {},
  ): Promise<ValidationResult & {
    templateId: string
    overwritten: boolean
    revision?: number
    message: string
    ignoredTopLevelFields: string[]
    needsMapping: string[]
    refreshed: number
  }> {
    const checked = checkImportedWorkflow(def)
    if (!checked.ok) {
      throw new ServiceError(checked.message, checked.code === 'workflow_too_large' ? 413 : 422, checked.code)
    }
    // 与外层入参解耦：导入的定义（尤其 steps / edges）不能和调用方对象共享引用，否则后续编辑会反写调用方常量。
    const normalized = structuredClone(checked.def)
    const ignoredTopLevelFields = checked.ignoredTopLevelFields ?? []
    const result = validateWorkflow(normalized)
    if (!result.ok) throw new ServiceError(`模板不合法：${result.errors.join('；')}`, 422, 'invalid_workflow')
    const templateId = normalized.templateId || randomUUID()
    let overwritten = false
    let revision: number | undefined
    let message = ''
    let needsMapping: string[] = []
    let refreshed = 0
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    await this.store.update((state) => {
      // M-S2：调用方至少得是某个项目的 main 或某张票的编排会话；先判归属，再判撞 id / 内置保护。
      const origin = options.actorSessionId ? this.orchestratorOriginInState(state, options.actorSessionId) : undefined
      const index = state.workflows.findIndex((w) => w.templateId === templateId)
      if (index < 0) {
        this.assertWorkflowLibraryWithinLimit(state, { ...normalized, templateId })
        state.workflows.push({ ...normalized, templateId })
        message = `已导入模板「${normalized.name}」（${templateId}）`
        return
      }
      const existing = state.workflows[index]!
      if (this.workflowBuiltinProtected(templateId, existing)) {
        throw new ServiceError(
          `内置模板「${existing.name}」（${templateId}）不允许导入覆盖；请换一个 templateId，或用 alflow_edit_workflow 显式编辑。`,
          409,
          'workflow_builtin_protected',
        )
      }
      if (options.overwrite !== true) {
        throw new ServiceError(
          `已存在同 id 的模板「${existing.name}」（${templateId}）。请换一个 templateId；确实要整体覆盖时，让 main 用 alflow_import_workflow(overwrite: true)。内置模板不能覆盖。`,
          409,
          'workflow_exists',
        )
      }
      const from = existing.revision ?? 1
      const to = from + 1
      const nextWorkflow: WorkflowDef = { ...normalized, templateId, revision: to }
      // #70 C（v3.2，M2-C）：覆盖导入同样不能绕过审批门禁（与 editWorkflow 同一判据；无 force 例外）。
      const pendingReleaseTickets = unapprovedReleaseTicketsInFlight(state.tickets, templateId, existing)
      if (pendingReleaseTickets.length) {
        const violation = releaseGateEditViolation(existing, nextWorkflow, pendingReleaseTickets)
        if (violation) {
          throw new ServiceError(
            `流程模板「${existing.name}」上还有未获批准的在途发版票，不能通过覆盖导入${violation}：审批门禁必须保留到这些发版票全部获批或终态。`,
            409,
            'release_approval_pending',
          )
        }
      }
      this.assertWorkflowLibraryWithinLimit(state, nextWorkflow, templateId)
      state.workflows[index] = nextWorkflow
      overwritten = true
      revision = to
      message = `覆盖了模板 ${templateId}（revision ${from} → ${to}）`
      const beforeUnmapped = new Set(state.tickets.filter((t) => t.needsMapping).map((t) => t.id))
      refreshed = this.refreshWorkflowSnapshots(
        state,
        nextWorkflow,
        `流程模板导入覆盖：${templateId}（revision ${from} → ${to}）`,
      )
      needsMapping = state.tickets
        .filter((t) => t.workflowId === templateId && t.needsMapping === true && !beforeUnmapped.has(t.id))
        .map((t) => t.id)
      const projectIds = state.projects
        .filter((p) => !p.archived && (p.defaultWorkflowId === templateId || p.workflowIds?.includes(templateId)))
        .map((p) => p.id)
      this.recordWorkflowSystemActivity(state, projectIds, `流程模板导入覆盖：${templateId}（revision ${from} → ${to}）`, {
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
        ...(origin ? { originLabel: origin } : {}),
      })
    })
    return {
      ...result,
      templateId,
      overwritten,
      ...(revision === undefined ? {} : { revision }),
      message,
      ignoredTopLevelFields,
      needsMapping,
      refreshed,
    }
  }

  /** 把内置模板（随包发布的 JSON）灌进 store，幂等。 */
  async seedBuiltinTemplates(builtins: WorkflowDef[]): Promise<number> {
    // #24 FR-3.1：随包模板 id 集合是内置保护依据（版本偏差下远端把 builtin 标记冲掉也仍然保护）。
    for (const def of builtins) if (def?.templateId) this.builtinTemplateIds.add(def.templateId)
    let seeded = 0
    await this.store.update((state) => {
      this.migrateWorkflowSystemActivities(state)
    })
    for (const def of builtins) {
      const result = validateWorkflow(def)
      if (!result.ok) continue
      await this.store.update((state) => {
        const index = state.workflows.findIndex((w) => w.templateId === def.templateId)
        if (index < 0) {
          state.workflows.push({ ...def, builtin: true })
          seeded++
          return
        }
        const existing = state.workflows[index]!
        // 补标：老档里的内置模板没有 builtin 标记，启动时按随包模板的 id 补上（导入覆盖保护的依据）。
        // 本次运行内 set_builtin(false) 放行过的模板不补（重启后是新的 service 实例，会重新保护）。
        if (existing.builtin !== true && !this.builtinProtectionReleased.has(def.templateId)) existing.builtin = true
        // 内置模板升级：只有未被用户改过（revision <= 1）才覆盖；同时刷新活跃票的流程快照，
        // 否则老票还带着旧的边，能绕过新加的用户验收节点。
        if ((existing.revision ?? 1) <= 1 && existing.version !== def.version && !this.builtinProtectionReleased.has(def.templateId)) {
          state.workflows[index] = { ...def, revision: (existing.revision ?? 1) + 1, builtin: true }
          this.refreshWorkflowSnapshots(
            state,
            state.workflows[index]!,
            `流程模板更新：${def.name} v${def.version}，已刷新未合并任务快照`,
            { preserveMerged: def.version.startsWith('7.') },
          )
        }
        // 自定义模板保留已有节点 / 提示词，只迁移已知标准链路和验收语义。
        if (def.templateId === 'software-dev-standard' && def.version.startsWith('7.')) {
          this.migrateSoftwareWorkflowToV7(state, def)
        }
        if (def.templateId === 'software-dev-standard') this.repairSecurityReviewNode(state)
        if (def.templateId === 'software-dev-standard' && def.version.startsWith('7.')) {
          this.repairLegacyRecoveryRoutes(state, def)
          this.supplementMergedTicketRecovery(state, state.workflows[index]!, def)
        }
        this.stripLegacyReverseFields(state)
      })
    }
    // 兜底：内置模板读取失败/为空时，仍按本机已有 workflow 修既有恢复票。
    // 这里使用当前 workflow 自身作为模板，缺少新返回边时由 repair 方法补默认边。
    await this.store.update((state) => {
      const workflow = state.workflows.find((item) => item.templateId === 'software-dev-standard')
      if (workflow?.version.startsWith('7.')) this.repairLegacyRecoveryRoutes(state, workflow)
    })
    return seeded
  }

  /** 流程模板是全局资产；升级审计写到项目级系统记录，不污染每张任务的活动。 */
  private recordWorkflowSystemActivity(
    state: Store,
    projectIds: Iterable<string>,
    text: string,
    attribution: { actorSessionId?: string; originLabel?: string } = {},
  ): void {
    const at = this.now()
    const finalText = `${text}${originSuffix(attribution.originLabel)}`
    for (const projectId of new Set(projectIds)) {
      if (!state.projects.some((project) => project.id === projectId)) continue
      if (state.activities.some((activity) => (
        activity.projectId === projectId
        && activity.type === 'workflow'
        && activity.text === finalText
      ))) continue
      state.activities.push({
        id: randomUUID(),
        projectId,
        type: 'workflow',
        actor: 'host',
        text: finalText,
        at,
        ...(attribution.actorSessionId ? { actorSessionId: attribution.actorSessionId } : {}),
      })
    }
  }

  /**
   * 旧版本把“流程 v7.2 迁移 / 安全审查改版”等全局说明写进每张任务活动。
   * 迁移时将它们原样搬到项目级 workflow 记录；相同文本只保留最新一条，
   * 任务活动里只留下真正属于该任务的回复、执行与流转。
   */
  private migrateWorkflowSystemActivities(state: Store): boolean {
    const ticketProjects = new Map(state.tickets.map((ticket) => [ticket.id, ticket.projectId]))
    const moved = new Map<string, Activity>()
    const kept: Activity[] = []
    let changed = false
    for (const activity of state.activities) {
      const text = activity.text ?? ''
      const isMigrated = !!activity.ticketId
        && activity.type === 'comment'
        && activity.actor === 'host'
        && !text.includes('等待手工映射')
        && /^(?:流程\s*v[\d.]+ 迁移：|流程修正：|流程恢复能力增量迁移：|流程模板更新：)/u.test(text)
      if (!isMigrated) {
        kept.push(activity)
        continue
      }
      const projectId = activity.projectId ?? ticketProjects.get(activity.ticketId!)
      if (!projectId) {
        kept.push(activity)
        continue
      }
      const { ticketId: _ticketId, ...rest } = activity
      const next: Activity = {
        ...rest,
        projectId,
        type: 'workflow',
      }
      const key = `${projectId}\u0000${text}`
      const previous = moved.get(key)
      if (!previous || next.at >= previous.at) moved.set(key, next)
      changed = true
    }
    if (!changed) return false
    state.activities = [...kept, ...moved.values()].sort((left, right) => left.at - right.at)
    return true
  }

  /** 把模板快照刷到未归档、未终态的票上；当前节点不存在时标待映射。 */
  private refreshWorkflowSnapshots(
    state: Store,
    workflow: WorkflowDef,
    note: string,
    options: { preserveMerged?: boolean } = {},
  ): number {
    const ids = new Set(stepIds(workflow))
    const affectedProjects = new Set<string>()
    let changedTickets = 0
    for (const t of state.tickets) {
      if (t.archived || t.workflowId !== workflow.templateId || isFinalStatus(t.status)) continue
      if (options.preserveMerged && t.mergedAt) continue
      // v3.5（M5）：先按旧快照固化「需发布审批」意图，再刷新快照；模板之后删门禁也不能把锚冲掉。
      const intentSet = ensureReleaseApprovalIntent(t, state.workflows)
      const oldLabels: Record<string, string> = {}
      for (const s of t.workflowSteps) {
        const id = stepIdOf(s)
        if (id && !ids.has(id)) oldLabels[id] = s.title || s.name || id
      }
      const nextSteps = structuredClone(workflow.steps)
      const nextEdges = structuredClone(workflow.edges)
      const missingStatus = !ids.has(t.status) && !isSystemState(t.status)
      const changedSnapshot =
        t.workflowVersion !== workflow.version
        || JSON.stringify(t.workflowSteps) !== JSON.stringify(nextSteps)
        || JSON.stringify(t.workflowEdges) !== JSON.stringify(nextEdges)
      // R2-M2：只改 kind（同 version / steps / edges）的覆盖导入也要刷新票上的发版标记缓存。
      // 授权判定本身走 isReleaseTicket(票, 当前模板)，这里只是把快照缓存对齐。
      // R3-L3：子任务永不单独发版（isReleaseTicket 读时按 parentId 返回 false），缓存标记也不置位 / 要清掉。
      const cacheReleaseFlag = isReleaseTicket(t, [workflow])
      const releaseFlagChanged = cacheReleaseFlag !== (t.releaseTicket === true)
      const becameUnmapped = missingStatus && !t.needsMapping
      if (!changedSnapshot && !becameUnmapped && !releaseFlagChanged && !intentSet) continue
      if (Object.keys(oldLabels).length) t.legacyStepLabels = { ...t.legacyStepLabels, ...oldLabels }
      if (changedSnapshot || releaseFlagChanged) {
        t.workflowSteps = nextSteps
        t.workflowEdges = t.route ? applyRouteToEdges(t.id, t.workflowSteps, nextEdges, t.route) : nextEdges
        t.workflowVersion = workflow.version
        // L-S6：发版票身份与流程快照一起刷新（流程显式 kind='release' 才置位）。
        if (cacheReleaseFlag) t.releaseTicket = true
        else delete t.releaseTicket
        // 新快照下若票进入发版段（如新模板加了审批门禁），同样置位。
        ensureReleaseApprovalIntent(t, state.workflows)
      }
      if (becameUnmapped) {
        t.needsMapping = true
        this.pushActivity(state, {
          ticketId: t.id,
          type: 'comment',
          actor: 'host',
          text: `流程 v${workflow.version} 迁移：当前节点 ${t.status} 已不存在，等待手工映射`,
        })
      }
      t.updatedAt = this.now()
      affectedProjects.add(t.projectId)
      changedTickets++
    }
    if (changedTickets > 0) this.recordWorkflowSystemActivity(state, affectedProjects, note)
    return changedTickets
  }

  /**
   * 历史自定义“安全审查”节点原来位于 merge → security → qa-testing。
   * 新流程把 QA 移到 merge 之前后，这两条边会与标准链组成正向环。
   * 将其收敛为合并前独立门禁：code-review → security → qa-testing，并重新排布标准链。
   */
  private repairSecurityReviewNode(state: Store): void {
    const workflow = state.workflows.find((w) => w.templateId === 'software-dev-standard')
    // 只认历史发布过且 ID 稳定的旧节点；不凭标题修改用户自定义节点。
    const security = workflow?.steps.find((s) => s.id === 'nmx4by5o8')
    if (!workflow || !security?.id) return
    const id = security.id
    const relation = (e: WorkflowDef['edges'][number]) => `${e.from}>${e.to}`
    const obsolete = new Set([
      `merge>${id}`,
      `production-deploy>${id}`,
      `staging-deploy>${id}`,
      `${id}>staging-deploy`,
      'code-review>qa-testing',
    ])
    let changed = false
    const before = workflow.edges.length
    workflow.edges = workflow.edges.filter((e) => !obsolete.has(relation(e)))
    if (workflow.edges.length !== before) changed = true
    const required: WorkflowDef['edges'] = [
      {
        id: `code-review-${id}`,
        from: 'code-review',
        to: id,
        label: '代码审查通过，进入安全审查',
        rules: '代码审查通过后进入独立安全审查；安全审查通过前不能进入功能测试或合并。',
        kind: 'forward',
      },
      {
        id: `${id}-qa-testing`,
        from: id,
        to: 'qa-testing',
        label: '安全审查通过',
        rules: '依赖、权限边界和密钥检查无安全阻断项，进入功能测试。',
        kind: 'forward',
      },
      {
        id: `${id}-code-review`,
        from: id,
        to: 'code-review',
        label: '安全审查不通过，退回代码审查',
        rules: '存在安全阻断项，退回代码审查安排修复后重新审查。',
        kind: 'reject',
      },
    ]
    for (const edge of required) {
      const current = workflow.edges.find((e) => e.from === edge.from && e.to === edge.to)
      if (!current) {
        workflow.edges.push(edge)
        changed = true
      } else {
        const next = { ...current, ...edge }
        if (JSON.stringify(current) !== JSON.stringify(next)) {
          Object.assign(current, next)
          changed = true
        }
      }
    }
    const semantic = {
      gate: true,
      critical: true,
      independent: true,
      skippable: false,
      evidence: 'review' as const,
    }
    for (const [key, value] of Object.entries(semantic)) {
      if ((security as unknown as Record<string, unknown>)[key] !== value) {
        ;(security as unknown as Record<string, unknown>)[key] = value
        changed = true
      }
    }

    const chain = [
      'code-review',
      id,
      'qa-testing',
      'user-acceptance',
      'merge',
      'staging-deploy',
      'staging-regression',
      'release-plan',
      'release-approval',
      'production-deploy',
      'production-smoke',
    ]
    const first = workflow.steps.find((s) => s.id === 'code-review')
    const baseX = first?.x ?? 40
    const baseY = first?.y ?? 40
    chain.forEach((nodeId, index) => {
      const step = workflow.steps.find((s) => s.id === nodeId)
      if (!step) return
      const x = baseX + index * 292
      if (step.x !== x || step.y !== baseY) {
        step.x = x
        step.y = baseY
        changed = true
      }
    })
    for (const [nodeId, anchor] of [
      ['merge-revert', 'staging-regression'],
      ['release-rollback', 'production-smoke'],
    ] as const) {
      const step = workflow.steps.find((s) => s.id === nodeId)
      const anchorStep = workflow.steps.find((s) => s.id === anchor)
      if (!step || !anchorStep) continue
      const y = baseY + 220
      if (step.x !== anchorStep.x || step.y !== y) {
        step.x = anchorStep.x
        step.y = y
        changed = true
      }
    }
    if (!changed) return
    workflow.revision = (workflow.revision ?? 1) + 1
    this.refreshWorkflowSnapshots(
      state,
      workflow,
      `流程修正：安全审查 ${id} 移到代码审查与功能测试之间，作为不可跳过的独立门禁`,
      { preserveMerged: true },
    )
  }

  /**
   * reverseRules / reverseLabel 从未参与状态机，反向流转只认显式 kind=reject 边。
   * 清理旧模板、导入数据和历史工单快照，避免编辑器或 Agent 再次读取到误导性规则。
   */
  private stripLegacyReverseFields(state: Store): void {
    const clean = (edges: WorkflowDef['edges']): boolean => {
      let changed = false
      for (const edge of edges) {
        const legacy = edge as WorkflowDef['edges'][number] & { reverseRules?: string; reverseLabel?: string }
        if ('reverseRules' in legacy) {
          delete legacy.reverseRules
          changed = true
        }
        if ('reverseLabel' in legacy) {
          delete legacy.reverseLabel
          changed = true
        }
      }
      return changed
    }
    for (const workflow of state.workflows) {
      if (clean(workflow.edges)) workflow.revision = (workflow.revision ?? 1) + 1
    }
    for (const ticket of state.tickets) {
      if (clean(ticket.workflowEdges)) ticket.updatedAt = this.now()
    }
  }

  /**
   * v4-v6 → v7：补测试服务器回归、发布计划、用户发布审批、正式发布和正式环境验证。
   * 分支预览仍是功能测试节点内部自动准备的环境，不作为工作流节点出现。
   * 标准节点重新自动布局，确保画布位置与真实流转顺序一致；已合并的活跃票继续使用旧快照。
   */
  private migrateSoftwareWorkflowToV7(state: Store, def: WorkflowDef): boolean {
    const workflow = state.workflows.find((w) => w.templateId === def.templateId)
    if (!workflow) return false
    // 旧安全审查节点只按已验证的遗留 ID 迁移；标题可能被用户重命名，不能作为语义依据。
    const securityId = workflow.steps.find((s) => s.id === 'nmx4by5o8')?.id
    const reviewToQa =
      workflow.edges.some((e) => e.from === 'code-review' && e.to === 'qa-testing') ||
      !!securityId &&
        workflow.edges.some((e) => e.from === 'code-review' && e.to === securityId) &&
        workflow.edges.some((e) => e.from === securityId && e.to === 'qa-testing')
    const hasV7 =
      workflow.version === def.version &&
      !workflow.steps.some((s) => s.id === 'preview-deploy') &&
      reviewToQa &&
      workflow.steps.some((s) => s.id === 'user-acceptance' && s.approvalBy === 'user') &&
      workflow.steps.some((s) => s.id === 'merge' && s.requiresAcceptedCommit === true) &&
      workflow.steps.some((s) => s.id === 'staging-regression' && s.requiresStagingRegression === true) &&
      workflow.steps.some((s) => s.id === 'release-plan' && s.requiresReleasePlan === true) &&
      workflow.steps.some((s) => s.id === 'release-approval' && s.approvalKind === 'release') &&
      workflow.steps.some((s) => s.id === 'production-deploy' && s.requiresReleaseApproval === true) &&
      workflow.steps.some((s) => s.id === 'production-smoke') &&
      workflow.steps.some((s) => s.id === 'merge-revert' && s.recoveryKind === 'merge-revert') &&
      workflow.steps.some((s) => s.id === 'release-rollback' && s.recoveryKind === 'release-rollback') &&
      workflow.edges.some((e) => e.from === 'user-acceptance' && e.to === 'merge') &&
      workflow.edges.some((e) => e.from === 'staging-regression' && e.to === 'merge-revert' && e.kind === 'reject') &&
      workflow.edges.some((e) => e.from === 'production-smoke' && e.to === 'release-rollback' && e.kind === 'reject') &&
      workflow.edges.some((e) => e.from === 'merge-revert' && e.to === 'staging-deploy') &&
      workflow.edges.some((e) => e.from === 'release-rollback' && e.to === 'release-plan') &&
      !workflow.edges.some((e) => e.from === 'merge' && e.to === 'qa-testing')
    if (hasV7) return false

    const chain = [
      'qa-testing',
      'user-acceptance',
      'merge',
      'staging-deploy',
      'staging-regression',
      'merge-revert',
      'release-plan',
      'release-approval',
      'production-deploy',
      'production-smoke',
      'release-rollback',
    ]
    const core = new Set(chain)
    const defById = new Map(def.steps.filter((s) => s.id).map((s) => [s.id!, s]))
    for (const id of chain) {
      const incoming = defById.get(id)
      const existing = workflow.steps.find((s) => s.id === id)
      if (!incoming) continue
      if (!existing) {
        workflow.steps.push(structuredClone(incoming))
        continue
      }
      // 保留用户手工设置的标题；会改变门禁语义的说明和字段必须同步，避免旧提示词要求先合并或要求新增预览节点。
      const keep = { title: existing.title, name: existing.name }
      Object.assign(existing, structuredClone(incoming), Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== undefined)))
    }
    const rest = workflow.steps.filter((s) => !core.has(s.id ?? ''))
    const codeReviewAt = rest.findIndex((s) => s.id === 'code-review')
    const insertAt = codeReviewAt >= 0 ? codeReviewAt + 1 : rest.length
    const chainSteps = chain.map((id) => workflow.steps.find((s) => s.id === id)).filter((s): s is WorkflowStepDef => !!s)
    rest.splice(insertAt, 0, ...chainSteps)
    workflow.steps = rest
    workflow.steps.forEach((s, index) => {
      s.step = index + 1
    })

    workflow.steps = workflow.steps.filter((s) => s.id !== 'preview-deploy')

    // 删除旧标准链路（包括 v5 多出来的预览节点），再补 v6 的标准链路；自定义节点上的其它边不动。
    const obsolete = new Set([
      'code-review>merge',
      'merge>qa-testing',
      'qa-testing>staging-deploy',
      'staging-deploy>user-acceptance',
      'staging-deploy>production-deploy',
      'user-acceptance>production-deploy',
      'user-acceptance>code-review',
      'code-review>preview-deploy',
      'preview-deploy>qa-testing',
      'preview-deploy>code-review',
      'staging-deploy>production-deploy',
      'production-deploy>done',
      'staging-deploy>blocked',
      'staging-regression>blocked',
      'production-deploy>blocked',
      'production-smoke>blocked',
    ])
    workflow.edges = workflow.edges.filter((e) => !obsolete.has(`${e.from}>${e.to}`))
    const addIds = new Set([
      'code-review-qa-testing',
      'qa-testing-user-acceptance',
      'user-acceptance-merge',
      'user-acceptance-dev-frontend',
      'user-acceptance-dev-backend',
      'merge-staging-deploy',
      'staging-deploy-staging-regression',
      'staging-deploy-merge-revert',
      'staging-regression-release-plan',
      'staging-regression-merge-revert',
      'merge-revert-blocked',
      'merge-revert-staging-deploy',
      'release-plan-release-approval',
      'release-approval-production-deploy',
      'release-approval-release-plan',
      'production-deploy-production-smoke',
      'production-deploy-release-rollback',
      'production-smoke-done',
      'production-smoke-release-rollback',
      'release-rollback-blocked',
      'release-rollback-release-plan',
    ])
    for (const edge of def.edges.filter((e) => e.id && addIds.has(e.id))) {
      const existing = workflow.edges.find(
        (e) => e.id === edge.id || (e.from === edge.from && e.to === edge.to && e.kind === edge.kind),
      )
      if (!existing) {
        workflow.edges.push(structuredClone(edge))
      } else {
        // 恢复边的标签和规则本身也是运行时判定协议；升级时同步语义，不能只补新边却留下
        // “必须撤销 / 完成后只能 blocked”这类已经错误的旧提示。
        existing.label = edge.label
        existing.rules = edge.rules
        existing.kind = edge.kind
      }
    }
    // 明确禁止已合并后重新进入普通测试 / 开发链路；只保留失败时进入恢复节点的专用拒绝边。
    workflow.edges = workflow.edges.filter(
      (e) =>
        !(
          e.from === 'staging-deploy' &&
          e.kind === 'reject' &&
          e.to !== 'merge-revert'
        ) &&
        !(
          e.from === 'production-deploy' &&
          e.kind === 'reject' &&
          e.to !== 'release-rollback'
        ),
    )
    // 旧版本保留了手工坐标，可能让“待用户验收”画在“代码合并”后面。标准链升级时重新自动布局，
    // 让节点顺序在视觉上也与真实流转一致；自定义节点会按它仍保留的边一起参与布局。
    const positions = autoLayout(workflow.steps, workflow.edges)
    for (const step of workflow.steps) {
      const id = stepIdOf(step)
      if (!id) continue
      const pos = positions[id]
      if (!pos) continue
      step.x = pos.x
      step.y = pos.y
    }
    // 自定义节点可能让正向边形成环，纯图分层会把标准链拆散。标准主链始终按业务顺序固定横向排布，
    // 这样“功能测试 → 待用户验收 → 代码合并”不会因为自定义节点而重新画到合并之后。
    const visualChain = [
      'code-review',
      ...(securityId ? [securityId] : []),
      'qa-testing',
      'user-acceptance',
      'merge',
      'staging-deploy',
      'staging-regression',
      'release-plan',
      'release-approval',
      'production-deploy',
      'production-smoke',
    ]
    const first = workflow.steps.find((s) => s.id === visualChain[0])
    const baseX = first?.x ?? 40
    const baseY = first?.y ?? 40
    visualChain.forEach((id, index) => {
      const step = workflow.steps.find((s) => s.id === id)
      if (!step) return
      step.x = baseX + index * 292
      step.y = baseY
    })
    const recoveryY = baseY + 220
    for (const [id, anchor] of [
      ['merge-revert', 'staging-regression'],
      ['release-rollback', 'production-smoke'],
    ] as const) {
      const step = workflow.steps.find((s) => s.id === id)
      const anchorStep = workflow.steps.find((s) => s.id === anchor)
      if (!step || !anchorStep) continue
      step.x = anchorStep.x
      step.y = recoveryY
    }
    workflow.version = def.version
    workflow.revision = (workflow.revision ?? 1) + 1

    const ids = new Set(workflow.steps.map(stepIdOf).filter(Boolean))
    const affectedProjects = new Set<string>()
    for (const t of state.tickets) {
      // 系统态（阻塞 / 完成 / 取消）没有「当前节点」可映射：整张跳过，不标待映射、不改写快照。
      if (t.archived || t.workflowId !== workflow.templateId || isSystemState(t.status) || t.mergedAt) continue
      const beforeStatus = t.status
      let mapped = t.status
      if (!ids.has(mapped) && mapped === 'preview-deploy') mapped = 'qa-testing'
      if (!ids.has(mapped) && mapped === 'merge' && !t.acceptance) mapped = 'qa-testing'
      let changed = false
      if (!ids.has(mapped)) {
        if (!t.needsMapping) {
          t.needsMapping = true
          changed = true
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程 v${workflow.version} 迁移：旧节点 ${t.status} 已不存在，等待手工映射`,
          })
        }
      } else {
        const nextSteps = structuredClone(workflow.steps)
        const nextEdges = structuredClone(workflow.edges)
        const snapshotChanged =
          t.workflowVersion !== workflow.version
          || JSON.stringify(t.workflowSteps) !== JSON.stringify(nextSteps)
          || JSON.stringify(t.workflowEdges) !== JSON.stringify(nextEdges)
        if (mapped !== beforeStatus || snapshotChanged) {
          // v3.5（M5）：先按旧快照固化发版审批意图。
          ensureReleaseApprovalIntent(t, state.workflows)
          t.status = mapped
          t.workflowSteps = nextSteps
          t.workflowEdges = t.route ? applyRouteToEdges(t.id, t.workflowSteps, nextEdges, t.route) : nextEdges
          t.workflowVersion = workflow.version
          ensureReleaseApprovalIntent(t, state.workflows)
          changed = true
        }
        if (mapped !== beforeStatus) {
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程迁移：节点 ${beforeStatus} → ${mapped}`,
          })
        }
      }
      if (changed) {
        t.updatedAt = this.now()
        affectedProjects.add(t.projectId)
      }
    }
    if (affectedProjects.size > 0) {
      this.recordWorkflowSystemActivity(
        state,
        affectedProjects,
        `流程 v${workflow.version} 迁移：补齐测试服务器回归、用户发布审批、正式发布与正式环境验证`,
      )
    }
    return true
  }

  /**
   * 已合并的活跃票保留旧流程快照，避免把它们错误地送回“用户验收 → 代码合并”。
   * 但旧快照也要获得恢复能力：只增量补 merge-revert / release-rollback 节点和恢复边，
   * 不改旧主链、不改 workflowVersion，也不重放早已完成的验收或合并门禁。
   */
  private supplementMergedTicketRecovery(state: Store, workflow: WorkflowDef, def: WorkflowDef): void {
    const incoming = new Map(def.steps.filter((s) => s.id).map((s) => [s.id!, s]))
    const groups: Array<{
      recoveryId: 'merge-revert' | 'release-rollback'
      anchors: string[]
    }> = [
      { recoveryId: 'merge-revert', anchors: ['staging-deploy', 'staging-regression'] },
      { recoveryId: 'release-rollback', anchors: ['production-deploy', 'production-smoke'] },
    ]
    const affectedProjects = new Set<string>()
    for (const ticket of state.tickets) {
      if (
        ticket.archived ||
        isFinalStatus(ticket.status) ||
        ticket.workflowId !== workflow.templateId ||
        !ticket.mergedAt
      ) {
        continue
      }
      let changed = false
      // Store 事务用路径代理；先在普通数组副本上计算，最后一次性写回，避免多次 push/filter
      // 后同一数组的代理路径失效（Reflect.get 会读到已不存在的索引）。
      const steps = JSON.parse(JSON.stringify(ticket.workflowSteps ?? [])) as WorkflowStepDef[]
      const edges = JSON.parse(JSON.stringify(ticket.workflowEdges ?? [])) as WorkflowDef['edges']
      const ids = new Set(steps.map(stepIdOf).filter(Boolean))
      for (const group of groups) {
        const anchors = group.anchors.filter((id) => ids.has(id))
        if (anchors.length === 0) continue
        const recovery = incoming.get(group.recoveryId)
        if (!recovery) continue
        if (!ids.has(group.recoveryId)) {
          const step = structuredClone(recovery)
          const anchor = steps.find((s) => s.id === anchors.at(-1))
          step.x = anchor?.x
          step.y = anchor?.y !== undefined ? anchor.y + 220 : undefined
          step.step = steps.length + 1
          steps.push(step)
          ids.add(group.recoveryId)
          changed = true
        } else {
          const existing = steps.find((s) => stepIdOf(s) === group.recoveryId)!
          const before = JSON.stringify(existing)
          const keep = {
            title: existing.title,
            name: existing.name,
            color: existing.color,
            x: existing.x,
            y: existing.y,
            step: existing.step,
          }
          Object.assign(existing, structuredClone(recovery))
          for (const [key, value] of Object.entries(keep)) {
            if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value
          }
          if (JSON.stringify(existing) !== before) changed = true
        }
        const relevantEdges = def.edges.filter(
          (edge) =>
            edge.to === group.recoveryId ||
            edge.from === group.recoveryId,
        )
        for (const edge of relevantEdges) {
          const fromExists = ids.has(edge.from) || edge.from === 'blocked'
          const toExists = ids.has(edge.to) || edge.to === 'blocked'
          if (!fromExists || !toExists) continue
          const existing = edges.find(
            (old) => old.id === edge.id || (old.from === edge.from && old.to === edge.to && old.kind === edge.kind),
          )
          if (!existing) {
            edges.push(structuredClone(edge))
            changed = true
          } else {
            const before = JSON.stringify(existing)
            existing.label = edge.label
            existing.rules = edge.rules
            existing.kind = edge.kind
            if (JSON.stringify(existing) !== before) changed = true
          }
        }
        // v4-v6 的已合并快照没有 release-plan；为了保留旧主链，不能硬塞新发布门禁，
        // 但也不能只留下 blocked 出口。把这类旧票恢复到现有的预发布验证，再由旧主链继续。
        if (
          group.recoveryId === 'release-rollback' &&
          !ids.has('release-plan') &&
          ids.has('staging-deploy')
        ) {
          const fallbackId = 'release-rollback-staging-deploy'
          if (!edges.some((edge) => edge.id === fallbackId)) {
            edges.push({
              id: fallbackId,
              from: 'release-rollback',
              to: 'staging-deploy',
              label: '回滚或修复已留证，重新部署验证',
              rules: '所有可回滚目标已处理并记录结果，修复后的 main commit 已验证。先回到预发布部署重新验证，再由旧主链继续；不能绕过验证直接再次正式发布。',
            })
            changed = true
          }
        }
        for (let index = edges.length - 1; index >= 0; index--) {
          const edge = edges[index]!
          if (!anchors.includes(edge.from) || edge.to !== 'blocked') continue
          edges.splice(index, 1)
          changed = true
        }
      }
      if (changed) {
        ensureReleaseApprovalIntent(ticket, state.workflows)
        ticket.workflowSteps = steps
        ticket.workflowEdges = ticket.route ? applyRouteToEdges(ticket.id, steps, edges, ticket.route) : edges
        ticket.updatedAt = this.now()
        affectedProjects.add(ticket.projectId)
      }
    }
    if (affectedProjects.size > 0) {
      this.recordWorkflowSystemActivity(
        state,
        affectedProjects,
        '流程恢复能力增量迁移：保留已合并票的旧主链，补入撤销合并 / 回滚正式发布节点，并补全解除阻塞后的可继续出口',
      )
    }
  }

  /**
   * 修复已经停在 merge-revert / release-rollback 的历史票：
   * 旧快照可能缺恢复边，或 workflowVersion 较老、mergedAt 缺失，导致
   * `supplementMergedTicketRecovery` 不会处理它。这里只补节点语义和可继续
   * 出口，不替用户决定“回滚 / 不滚”，也不自动改票状态。
   */
  private repairLegacyRecoveryRoutes(state: Store, def: WorkflowDef): void {
    const workflow = state.workflows.find((item) => item.templateId === def.templateId)
    if (!workflow) return
    const incoming = new Map(def.steps.filter((step) => step.id).map((step) => [step.id!, step]))
    const groups: Array<{
      recoveryId: 'merge-revert' | 'release-rollback'
      anchors: string[]
      returnTargets: string[]
    }> = [
      {
        recoveryId: 'merge-revert',
        anchors: ['staging-deploy', 'staging-regression'],
        returnTargets: ['staging-deploy'],
      },
      {
        recoveryId: 'release-rollback',
        anchors: ['production-deploy', 'production-smoke'],
        returnTargets: ['release-plan', 'staging-deploy'],
      },
    ]
    const affectedProjects = new Set<string>()
    for (const ticket of state.tickets) {
      if (
        ticket.archived
        || isFinalStatus(ticket.status)
        || ticket.workflowId !== workflow.templateId
      ) continue
      const steps = JSON.parse(JSON.stringify(ticket.workflowSteps ?? [])) as WorkflowStepDef[]
      const edges = JSON.parse(JSON.stringify(ticket.workflowEdges ?? [])) as WorkflowDef['edges']
      const ids = new Set(steps.map(stepIdOf).filter(Boolean))
      let changed = false
      for (const group of groups) {
        const recovery = incoming.get(group.recoveryId)
        if (!recovery) continue
        if (!ids.has(group.recoveryId) && ticket.status !== group.recoveryId) continue
        if (!ids.has(group.recoveryId)) {
          const step = structuredClone(recovery)
          const anchor = steps.find((item) => item.id && group.anchors.includes(item.id))
          step.x = anchor?.x
          step.y = anchor?.y !== undefined ? anchor.y + 220 : undefined
          step.step = steps.length + 1
          steps.push(step)
          ids.add(group.recoveryId)
          changed = true
        } else {
          const existing = steps.find((step) => stepIdOf(step) === group.recoveryId)!
          const before = JSON.stringify(existing)
          const keep = {
            title: existing.title,
            name: existing.name,
            color: existing.color,
            x: existing.x,
            y: existing.y,
            step: existing.step,
          }
          Object.assign(existing, structuredClone(recovery))
          for (const [key, value] of Object.entries(keep)) {
            if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value
          }
          if (JSON.stringify(existing) !== before) changed = true
        }
        for (const edge of def.edges.filter((item) => (
          item.to === group.recoveryId || item.from === group.recoveryId
        ))) {
          const fromExists = ids.has(edge.from) || edge.from === 'blocked'
          const toExists = ids.has(edge.to) || edge.to === 'blocked'
          if (!fromExists || !toExists) continue
          const existing = edges.find((item) => (
            item.id === edge.id
            || (item.from === edge.from && item.to === edge.to && item.kind === edge.kind)
          ))
          if (!existing) {
            edges.push(structuredClone(edge))
            changed = true
          } else {
            const before = JSON.stringify(existing)
            existing.label = edge.label
            existing.rules = edge.rules
            existing.kind = edge.kind
            if (JSON.stringify(existing) !== before) changed = true
          }
        }
        const returnTarget = group.returnTargets.find((id) => ids.has(id))
        if (
          returnTarget
          && !edges.some((edge) => (
            edge.from === group.recoveryId
            && edge.to === returnTarget
            && edge.kind !== 'reject'
          ))
        ) {
          const templateEdge = def.edges.find((edge) => (
            edge.from === group.recoveryId
            && edge.to === returnTarget
            && edge.kind !== 'reject'
          ))
          edges.push(templateEdge
            ? structuredClone(templateEdge)
            : {
                id: `${group.recoveryId}-${returnTarget}`,
                from: group.recoveryId,
                to: returnTarget,
                label: group.recoveryId === 'merge-revert'
                  ? '无需撤销或修复已验证，回到预发布重验'
                  : '修复已验证，回到发布计划重新审批',
                rules: group.recoveryId === 'merge-revert'
                  ? '先核实失败是否由本次合并引入；无需撤销时保留 main 并回到预发布部署重验。'
                  : '回滚或修复已留证后回到发布计划，不能绕过审批直接再次发布。',
              })
          changed = true
        }
      }
      if (!changed) continue
      ensureReleaseApprovalIntent(ticket, state.workflows)
      ticket.workflowSteps = steps
      ticket.workflowEdges = ticket.route ? applyRouteToEdges(ticket.id, steps, edges, ticket.route) : edges
      ticket.updatedAt = this.now()
      affectedProjects.add(ticket.projectId)
    }
    if (affectedProjects.size > 0) {
      this.recordWorkflowSystemActivity(
        state,
        affectedProjects,
        '流程恢复路线修复：为既有恢复节点补齐可继续出口',
      )
    }
  }

  /**
   * 标准流程补「待用户验收」：即使用户改过模板也只补这一段，保留其它自定义节点 / 边。
   * 幂等：已有 user-acceptance 就不动。
   */
  private ensureUserAcceptance(state: Store, def: WorkflowDef): boolean {
    if (def.templateId !== 'software-dev-standard') return false
    const workflow = state.workflows.find((w) => w.templateId === def.templateId)
    const node = def.steps.find((s) => s.id === 'user-acceptance')
    if (!workflow || !node) return false
    const existing = workflow.steps.find((s) => s.id === 'user-acceptance')
    if (existing) {
      // 老版本已经插了节点但没坐标（图里看不到）：补坐标并刷新快照。
      if (typeof existing.x === 'number' && typeof existing.y === 'number') return false
      this.placeUserAcceptance(workflow)
      workflow.revision = (workflow.revision ?? 1) + 1
      this.refreshWorkflowSnapshots(state, workflow, `流程模板更新：${workflow.name} v${workflow.version}，已补待用户验收节点坐标`)
      return true
    }
    const at = workflow.steps.findIndex((s) => s.id === 'production-deploy')
    workflow.steps.splice(at < 0 ? workflow.steps.length : at, 0, structuredClone(node))
    this.placeUserAcceptance(workflow)
    workflow.edges = workflow.edges.filter(
      (e) => !((e.from === 'staging-deploy' && (e.to === 'production-deploy' || e.to === 'done')) || e.from === 'user-acceptance'),
    )
    for (const edge of def.edges.filter((e) => e.from === 'user-acceptance' || (e.from === 'staging-deploy' && e.to === 'user-acceptance'))) {
      if (!workflow.edges.some((e) => e.from === edge.from && e.to === edge.to)) workflow.edges.push(structuredClone(edge))
    }
    workflow.version = def.version
    workflow.revision = (workflow.revision ?? 1) + 1
    this.refreshWorkflowSnapshots(state, workflow, `流程模板更新：${workflow.name} v${workflow.version}，已插入待用户验收节点`)
    return true
  }

  /** 给待用户验收节点补坐标：有手工布局时插在预发布之后并把后面的节点右移；否则整体自动布局。 */
  private placeUserAcceptance(workflow: WorkflowDef): void {
    const inserted = workflow.steps.find((s) => s.id === 'user-acceptance')
    const staging = workflow.steps.find((s) => s.id === 'staging-deploy')
    const production = workflow.steps.find((s) => s.id === 'production-deploy')
    if (!inserted) return
    if (
      staging &&
      production &&
      typeof staging.x === 'number' &&
      typeof staging.y === 'number' &&
      typeof production.x === 'number' &&
      typeof production.y === 'number'
    ) {
      const pitch = Math.abs(production.x - staging.x) || 292
      inserted.x = staging.x + pitch
      inserted.y = staging.y
      for (const s of workflow.steps) {
        if (s.id === 'user-acceptance') continue
        if (typeof s.x === 'number' && s.x >= inserted.x) s.x += pitch
      }
    } else {
      for (const s of workflow.steps) {
        delete s.x
        delete s.y
      }
    }
  }

  /**
   * 编辑 workflow（唯一入口）：整批原子应用、revision+1、引用保护、旧票待映射。
   * 默认拒绝删除有票停在其上的节点（产品文档 SEC-WF-1）；force=true 时放行并标 needsMapping（01 §11）。
   * SR-M2（#23）：工具层必传 actorSessionId；模板必须登记在调用方所属的某个未归档项目里，
   * 否则 workflow_caller_project_mismatch，整批不写。宿主面板命令（workflow.edit）同样带 actorSessionId
   * （来自界面当前会话，服务端仍按同一归属规则校验）；只有服务层直调才允许不传。
   */
  async editWorkflow(
    templateId: string,
    operations: WorkflowOperation[],
    options: { force?: boolean; actor?: string; actorSessionId?: string } = {},
  ): Promise<{ workflow: WorkflowDef; applied: number; needsMapping: string[]; message?: string }> {
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    let workflow!: WorkflowDef
    let applied = 0
    let editMessage: string | undefined
    const needsMapping: string[] = []
    await this.store.update((state) => {
      const index = state.workflows.findIndex((w) => w.templateId === templateId)
      if (index < 0) throw new ServiceError(`流程模板不存在：${templateId}`, 404, 'workflow_not_found')
      const current = state.workflows[index]!
      const editor = options.actorSessionId
        ? this.workflowTemplateEditorInState(state, templateId, options.actorSessionId)
        : undefined
      // #24 FR-3.3：set_builtin 只能解除，且只能对当前受保护的模板用。
      const hasSetBuiltin = operations.some((op) => op && typeof op === 'object' && (op as { op?: unknown }).op === 'set_builtin')
      if (hasSetBuiltin && !this.workflowBuiltinProtected(templateId, current)) {
        throw new ServiceError(`模板 ${templateId} 当前不是内置模板，不能解除内置保护。`, 422, 'not_builtin')
      }

      // 引用保护：被删节点上有未归档的票停着 → 默认 409。
      const removed = new Set(removedStepIds(operations))
      const inUse = removed.size
        ? state.tickets.filter((t) => !t.archived && t.workflowId === templateId && removed.has(t.status))
        : []
      if (inUse.length && !options.force) {
        throw new ServiceError(
          `节点 ${[...removed].join(', ')} 上有 ${inUse.length} 张任务（#${inUse.map((t) => t.number).join(', #')}）停留，不能删除；可先迁移任务或传 force=true 改为「待映射」。`,
          409,
          'step_in_use',
        )
      }

      let next: WorkflowDef
      try {
        next = applyWorkflowOperations(current, operations).def
      } catch (error) {
        if (error instanceof WorkflowEditError) throw new ServiceError(error.message, error.status, error.code)
        throw error
      }
      // #70 C（v3.2，M2-C）：模板上还有未批准的在途发版票时，拒改审批门禁（删除 / 改写审批节点、
      // 去掉 kind=release、新增绕过审批的直连边）；force 也不放行。审批完成后按既定规则编辑。
      const pendingReleaseTickets = unapprovedReleaseTicketsInFlight(state.tickets, templateId, current)
      if (pendingReleaseTickets.length) {
        const violation = releaseGateEditViolation(current, next, pendingReleaseTickets)
        if (violation) {
          throw new ServiceError(
            `流程模板「${next.name}」上还有未获批准的在途发版票，不能${violation}：审批门禁必须保留到这些发版票全部获批或终态；` +
              '请先完成发布审批（工作台用户批准，或 main 租约持有者用 alflow_move_ticket + overrideReason + userQuote 代批）。',
            409,
            'release_approval_pending',
          )
        }
      }
      // #24 FR-4.2：编辑后的模板库总量 / 数量也要在上限内（按净增量判定，见 helper）。
      this.assertWorkflowLibraryWithinLimit(state, next, templateId)
      state.workflows[index] = next
      workflow = next
      applied = operations.length
      if (hasSetBuiltin) {
        // 一次性放行：清 builtin、本次运行内不再按随包 id 保护；重启后 seed 会按随包 id 补标。
        delete next.builtin
        this.builtinProtectionReleased.add(templateId)
        const projectIds = state.projects
          .filter((p) => !p.archived && (p.defaultWorkflowId === templateId || p.workflowIds?.includes(templateId)))
          .map((p) => p.id)
        this.recordWorkflowSystemActivity(
          state,
          projectIds,
          `解除内置保护：${templateId}（本次运行内允许 import(overwrite) 覆盖）`,
          {
            ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
            ...(editor ? { originLabel: editor.origin } : {}),
          },
        )
        editMessage = `已解除内置保护：${templateId}（本次运行内允许 import(overwrite) 覆盖；重启后会按随包模板 id 重新保护）`
      }

      // 同步未归档、未终态票的流程快照：
      // - 当前节点被删 → 标待映射；
      // - 当前节点仍在 → 刷新 workflowSteps / workflowEdges（如新改的 assigneeRole / critical / skippable 立即对存量票生效）。
      const nextStepIds = new Set(stepIds(next))
      for (const t of state.tickets) {
        if (t.archived || t.workflowId !== templateId || isFinalStatus(t.status)) continue
        // v3.5（M5）：先按旧快照固化「需发布审批」意图，再刷新快照（模板削语义 / 删节点都不能把锚冲掉）。
        ensureReleaseApprovalIntent(t, state.workflows)
        if (removed.has(t.status)) {
          if (!t.needsMapping) {
            t.needsMapping = true
            needsMapping.push(t.id)
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              actor: 'host',
              text: `流程模板改版：当前节点 ${t.status} 已被删除，等待映射到新节点`,
            })
          }
          continue
        }
        if (nextStepIds.has(t.status) || isSystemState(t.status)) {
          const oldRole = findStep(t.workflowSteps, t.status)?.assigneeRole
          const newRole = findStep(next.steps, t.status)?.assigneeRole
          t.workflowSteps = structuredClone(next.steps)
          t.workflowEdges = t.route
            ? applyRouteToEdges(t.id, t.workflowSteps, structuredClone(next.edges), t.route)
            : structuredClone(next.edges)
          // R3-L3：子任务不写发版票缓存（isReleaseTicket 按 parentId 读时派生）。
          if (isReleaseTicket(t, [next])) t.releaseTicket = true
          else delete t.releaseTicket
          // 新快照下若票进入发版段 / 带门禁流程，同样置位。
          ensureReleaseApprovalIntent(t, state.workflows)
          if (newRole && newRole !== oldRole && (!t.assigneeRole || t.assigneeRole === oldRole)) {
            const prevRole = t.assigneeRole
            t.assigneeRole = newRole
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'assigned',
              from: prevRole,
              to: newRole,
              actor: 'host',
              text: `流程更新同步角色：${prevRole ?? '无'} → ${newRole}`,
            })
          }
          t.updatedAt = this.now()
        }
      }
      // SR-M2：编辑全局模板写一条项目级活动并记调用来源（原实现只有逐票 comment，没有来源）。
      if (editor) {
        this.pushActivity(state, {
          projectId: editor.projectId,
          type: 'workflow',
          actor: options.actor || 'main',
          text: `编辑流程模板「${next.name}」：${applied} 条操作${originSuffix(editor.origin)}`,
          ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
        })
      }
    })
    return { workflow, applied, needsMapping, ...(editMessage ? { message: editMessage } : {}) }
  }

  /**
   * SR-M2（#23）：流程模板是全局资产，没有单一项目归属；编辑权限按「模板登记在调用方所属的未归档项目」判定。
   * 调用方必须是该项目的 main 会话、绑定了该项目某张未归档票的编排会话，或创建过该项目未归档票的会话（#114 R4，
   * 与模板导入 orchestratorOriginInState 同口径：归档票不算、只认未归档项目）；
   * 不在任何登记了该模板的未归档项目中 → workflow_caller_project_mismatch。
   */
  private workflowTemplateEditorInState(
    state: Store,
    templateId: string,
    actorSessionId: string,
  ): { origin: string; projectId: string } {
    for (const project of state.projects) {
      if (project.archived || !isWorkflowRegistered(project, templateId)) continue
      if (this.isProjectMain(project, actorSessionId)) {
        return { origin: `项目 main 会话 ${shortSessionId(actorSessionId)}`, projectId: project.id }
      }
      const bound = state.tickets.find(
        (t) => !t.archived && t.projectId === project.id && t.sessionId === actorSessionId,
      )
      if (bound) return { origin: `绑定在 #${bound.number} 的会话 ${shortSessionId(actorSessionId)}`, projectId: project.id }
      // #114 R4：创建过该项目未归档票的会话同样认可（main 被换掉 / 票已改绑后仍可编辑其项目登记的模板）。
      const created = state.tickets.find(
        (t) => !t.archived && t.projectId === project.id && t.creatorSessionId === actorSessionId,
      )
      if (created) return { origin: `创建 #${created.number} 的会话 ${shortSessionId(actorSessionId)}`, projectId: project.id }
    }
    throw new ServiceError(
      '只有登记了该流程模板的项目的 main 会话、绑定了该项目某张任务的编排会话，或创建过该项目未归档任务的会话可以编辑这个模板。',
      403,
      CALLER_CODES.workflow.mismatch,
    )
  }

  /**
   * 待映射的票：映射到新节点并采用新模板快照。
   * #86 R2-4：当前无生产调用方（仅测试 / 内部辅助保留，未删除）；不回加已删除的执行设备写守卫模型。
   * 发版审批闸门判定仍按现行 C2 / M8 判据（releaseApprovalRequired / releaseGateSeen）。
   */
  async remapTicket(ticketId: string, to: string): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const wf = state.workflows.find((w) => w.templateId === current.workflowId)
      if (!wf) throw new ServiceError('找不到任务对应的流程模板。', 404, 'workflow_not_found')
      if (!stepIds(wf).includes(to)) throw new ServiceError(`目标节点不存在：${to}`, 422, 'unknown_target')
      // #70 C（v3.2）防御：待映射重映射也不能把未批准的发版票落到审批后 / 可部署节点（M2-B 同源入口）。
      // #70 M4（v3.4）：目标模板含 release 审批门禁（默认模板 kind 未定义）时，落点按交付语义判断；
      // 即使当前不在发版段（模板改版后的待映射票），也不能直接映射进正式发布侧。
      const remapGateAware = releaseApprovalGateIds(wf.steps).length > 0
      // v3.6（M8）：同一判据覆盖 remap —— 源快照含门禁、当前模板已无等效门禁且可走正式发布 / 部署路径时，
      // 先固化意图再替换快照（随后的落点检查会拒绝未批准的交付落点，审批前节点允许但不再丢锚）。
      if (
        releaseApprovalGateIds(current.workflowSteps).length > 0
        && targetDropsReleaseGateTowardShipment(wf)
      ) {
        current.releaseApprovalRequired = true
      }
      const remapTargetOnDeliverySide = releasePostApprovalNodeIds(wf.steps, wf.edges).has(to)
        || (remapGateAware ? isReleaseDeliveryStep(findStep(wf.steps, to)) : isReleaseShipmentNode(findStep(wf.steps, to)))
      if (
        (ticketRequiresReleaseApproval(current, [wf]) || remapGateAware)
        && !hasMatchingApprovedReleaseApproval(current)
        && remapTargetOnDeliverySide
      ) {
        throw new ServiceError(
          '发版票还没有得到与当前发布计划匹配的用户批准，不能映射到审批后 / 可部署节点；请先完成发布审批。',
          403,
          'release_approval_required',
        )
      }
      // v3.5（M5 / M6）：重映射前先固化意图（改版 / 重映射都不能丢锚）。
      ensureReleaseApprovalIntent(current, [wf])
      const from = current.status
      current.workflowSteps = structuredClone(wf.steps)
      current.workflowEdges = current.route
        ? applyRouteToEdges(current.id, current.workflowSteps, structuredClone(wf.edges), current.route)
        : structuredClone(wf.edges)
      if (isReleaseTicket(current, [wf])) current.releaseTicket = true
      else delete current.releaseTicket
      current.status = to
      ensureReleaseApprovalIntent(current, [wf])
      current.needsMapping = false
      current.version += 1
      current.updatedAt = this.now()
      const role = resolveAssignee(current, to)
      if (role) current.assigneeRole = role
      else delete current.assigneeRole
      this.pushActivity(state, {
        ticketId,
        type: 'transition',
        from,
        to,
        actor: 'user',
        text: `模板改版映射：${from} → ${to}（采用新模板）`,
      })
      ticket = current
    })
    return ticket
  }

  /**
   * 换流程迁移（#33 A）：把一张在途票迁到项目登记的另一套流程；目标节点必须由调用方显式指定。
   *
   * 拒绝条件（都在同一个 store.update 内抛错 = 不写任何东西，票完全不变）：
   * - 票已归档（ticket_archived）/ 已是终态 done·cancelled（final_status）；
   * - 当前节点有未结算轮次（node_round_open）；
   * - 目标流程就是当前流程（same_workflow）——重复迁移到同一流程同一节点因此不会产生第二条活动；
   * - 目标模板不存在（workflow_not_found）/ 目标流程不是该票所在项目登记的流程（workflow_not_registered）；
   * - 目标节点不在目标模板里（unknown_target；不自动映射节点）；
   * - 调用方不是该项目的 main 会话或绑定在该项目票上的编排会话（workflow_caller_project_mismatch；
   *   只在传了 actorSessionId 时校验，工具层必传，服务层 / 宿主面板可选——沿用 #18 口径）。
   *
   * 成功：流程快照（workflowId / workflowVersion / workflowSteps / workflowEdges / workflowCompletionModes）
   * 换成目标模板快照，status = targetNodeId、needsMapping = false、version + 1；
   * 节点轮次历史（nodeHistory / 已结算轮次）、worktree / repositoryWorktrees、合并记录、验收记录、
   * 发布记录、完成方式记录和 legacyStepLabels 全部保留（并补记目标流程里不存在的旧节点名）。
   */
  async migrateTicketWorkflow(
    ticketId: string,
    input: TicketWorkflowMigrationInput,
    actorSessionId?: string,
  ): Promise<TicketWorkflowMigrationResult> {
    const targetWorkflowId = String(input.targetWorkflowId ?? '').trim().slice(0, 120)
    const targetNodeId = String(input.targetNodeId ?? '').trim().slice(0, 120)
    const reason = input.reason?.trim().slice(0, 500)
    const allowFinal = input.allowFinal === true
    // 被取代轮次的会话不能借迁移继续写（#18 同口径）；写之前先拦，事务内不再产生任何副作用。
    if (actorSessionId) await this.assertActorRoundActive(actorSessionId)
    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      // 调用方归属（M-S2，同 #18）：只认该项目的 main 会话 / 绑定了该项目票的编排会话。
      const origin = actorSessionId ? this.callerOriginInState(state, current.projectId, actorSessionId, 'workflow') : undefined
      if (current.archived) throw new ServiceError('任务已归档，不能换流程。', 422, 'ticket_archived')
      if (isFinalStatus(current.status) && !allowFinal) {
        throw new ServiceError(
          `任务已处于终态 ${current.status}，不能换流程（终态票如只需换流程快照，显式传 allowFinal=true）。`,
          422,
          'final_status',
        )
      }
      // 终态票（done / cancelled）没有「当前节点」可迁：只换流程快照，状态、角色、等待态、待办一律不动。
      const keepFinalStatus = isFinalStatus(current.status)
      // 当前节点还有未结算轮次：先回写 / 中断，避免把在跑的子代理悄悄留在旧流程上。
      const sourceRef = current.nodeSessions?.[current.status]
      if (sourceRef && !sourceRef.finishedAt && !sourceRef.interruptedAt && !sourceRef.supersededAt) {
        const unbound = sourceRef.bindPending || !sourceRef.sessionId
        throw new ServiceError(
          `节点 ${current.status} 第 ${sourceRef.round} 轮还没有结算（${unbound ? 'unbound' : (sourceRef.state ?? 'running')}）。` +
            '先 alflow_record_node_result 回写，或 alflow_interrupt_node 中断这一轮，再换流程。',
          409,
          'node_round_open',
        )
      }
      if (targetWorkflowId === current.workflowId) {
        throw new ServiceError(
          `任务已经在流程「${targetWorkflowId}」上，不能迁到同一套流程；同一流程内换节点用 alflow_move_ticket。`,
          409,
          'same_workflow',
        )
      }
      const target = state.workflows.find((w) => w.templateId === targetWorkflowId)
      if (!target) throw new ServiceError(`流程模板不存在：${targetWorkflowId || '（空）'}`, 422, 'workflow_not_found')
      if (!isWorkflowRegistered(project, targetWorkflowId)) {
        throw new ServiceError(
          `项目没有登记流程「${targetWorkflowId}」（已登记：${registeredWorkflowIds(project).join('、') || '无'}）；先 alflow_set_project_workflows 登记。`,
          422,
          'workflow_not_registered',
        )
      }
      const targetStep = findStep(target.steps, targetNodeId)
      if (!targetStep && !(keepFinalStatus && !targetNodeId)) {
        throw new ServiceError(
          `目标节点不存在于流程「${target.name}」：${targetNodeId || '（空）'}；目标节点必须显式指定，不自动映射。`,
          422,
          'unknown_target',
        )
      }
      // #70 C（v3.2，M2-B）：换流程迁移也受发版审批判据约束。
      // 带 release.plan / 发版身份的票迁出、普通票迁入发版身份流程、任何票落到审批后 / 可部署节点：
      // 没有与当前 plan 匹配的 approved approval 时拒绝（审批必须在原流程完成，不能靠换流程绕过）。
      // v3.5（M5 / M6）：迁移前先固化意向 —— 受约束的票即使迁到无门禁模板的审批前节点，也仍须计划 + 审批
      // （r10 E2：迁移会替换快照，若只靠快照门禁推导，一次允许的迁移就能让锚消失）。
      const currentGoverned = ticketRequiresReleaseApproval(current, state.workflows)
      // v3.6（M8）：源票快照仍有 release 审批门禁的「发版前」在途票（尚未置位、未进入发版段）换到
      // 无等效门禁且可走正式发布 / 部署路径的流程，会整体拆掉闸门（r11 P6-A / P6-B）：
      // - 落点本身是审批后 / 部署 / 交付节点 → 直接 403，票与版本完全不变；
      // - 落点是审批前节点 → 允许迁移，但迁移前固化意图（之后 move / record_deploy 仍受 C/D 约束）。
      // 目标含门禁时按现行规则；目标无发布 / 部署语义时照常迁移且不置意图（不误伤普通流程 done）。
      const sourceHasReleaseGate = releaseApprovalGateIds(current.workflowSteps).length > 0
      const targetDropsGate = !keepFinalStatus && !currentGoverned && sourceHasReleaseGate
        && targetDropsReleaseGateTowardShipment(target)
      if (currentGoverned) current.releaseApprovalRequired = true
      if (!keepFinalStatus) {
        // M3-B：子任务不因 parentId 获得「迁入发版流程」的豁免；发版流程快照对子任务同样是发版身份。
        const targetIsReleaseIdentity = target.templateId === 'release-flow' || target.kind === 'release'
          || isReleaseTicket({ workflowId: target.templateId }, [target])
        // M4（v3.4）：目标模板自身含 release 审批门禁（如默认 software-dev-standard，kind 未定义）也是发版身份；
        // 但落点仍按交付语义判断，迁入公开审批前节点（release-plan / staging-deploy）不受影响。
        const targetHasReleaseGate = releaseApprovalGateIds(target.steps).length > 0
        const targetPost = releasePostApprovalNodeIds(target.steps, target.edges)
        const targetOnDeliverySide = targetPost.has(targetNodeId)
          || (targetHasReleaseGate ? isReleaseDeliveryStep(targetStep) : isReleaseShipmentNode(targetStep))
        if (targetDropsGate && targetOnDeliverySide && !hasMatchingApprovedReleaseApproval(current)) {
          throw new ServiceError(
            '这张票的当前流程快照还带着发版审批门禁（尚未进入发版段），不能迁到不含等效审批门禁且可走正式发布 / 部署的流程的审批后 / 部署节点' +
              '（会把审批与产物指纹判据随快照一起丢掉）。请保留在当前流程走完发布审批，或迁入同样带 release 审批门禁的流程，' +
              '或先选择审批前节点的迁移（意图会固化保留）。',
            403,
            'release_approval_required',
          )
        }
        if (targetDropsGate) current.releaseApprovalRequired = true
        if (currentGoverned || targetIsReleaseIdentity || targetHasReleaseGate) {
          if (targetOnDeliverySide && !hasMatchingApprovedReleaseApproval(current)) {
            throw new ServiceError(
              '发版票还没有得到与当前发布计划匹配的用户批准，不能迁移到审批后 / 可部署节点；请先在原流程完成发布审批（工作台用户批准，或 main 租约持有者用 alflow_move_ticket + overrideReason + userQuote 代批），或选择审批前 / 审批门禁节点。',
              403,
              'release_approval_required',
            )
          }
        }
      }

      // v3.7（M9）：替换快照前先记下「曾在带 release 审批门禁的流程里」（源快照含门禁即置位，单调不清）——
      // 换流程迁出到无门禁普通流程后仍可识别，之后模板再新增 deploy 语义也逃不过部署事实的审批闸门。
      ensureReleaseGateSeen(current)
      const fromWorkflowId = current.workflowId
      const fromWorkflow = state.workflows.find((w) => w.templateId === fromWorkflowId)
      const fromNodeId = current.status
      const at = this.now()
      // 旧节点名留下来：历史轮次的 nodeId 在目标流程里不存在，没有这个就会显示裸 id（与 alignProjectWorkflows 同口径）。
      // 已有标签优先保留：迁移只补目标流程里不存在的节点名，不覆盖历史标签。
      const targetIds = new Set(stepIds(target))
      const oldLabels: Record<string, string> = {}
      for (const step of current.workflowSteps ?? []) {
        const id = stepIdOf(step)
        if (id && !targetIds.has(id)) oldLabels[id] = step.title || step.name || id
      }
      const mergedLabels = { ...oldLabels, ...(current.legacyStepLabels ?? {}) }
      if (Object.keys(mergedLabels).length) current.legacyStepLabels = mergedLabels

      current.workflowId = target.templateId
      current.workflowVersion = target.version
      // state 里读出来的可能是 store 的 Proxy，structuredClone 会抛 DataCloneError；快照是纯 JSON，走 JSON 克隆。
      current.workflowSteps = JSON.parse(JSON.stringify(target.steps)) as Ticket['workflowSteps']
      const migratedEdges = JSON.parse(JSON.stringify(target.edges)) as Ticket['workflowEdges']
      current.workflowEdges = current.route
        ? applyRouteToEdges(current.id, current.workflowSteps, migratedEdges, current.route)
        : migratedEdges
      // v3.7（M9）：目标快照含门禁时同样记下（含 keepFinalStatus：终态票只换快照的那条路径）。
      ensureReleaseGateSeen(current)
      // 完成方式声明随快照走：目标流程声明什么，迁移后的票就按什么校验。
      const modes = normalizeCompletionModes(target.completionModes)
      if (modes.length) current.workflowCompletionModes = modes
      else delete current.workflowCompletionModes
      // L-S6：发版票身份跟着流程快照走（迁入 kind='release' 的流程 → 发版票；迁出则去掉标记）。
      if (isReleaseTicket(current, [target])) current.releaseTicket = true
      else delete current.releaseTicket
      current.needsMapping = false
      current.version += 1
      current.updatedAt = at
      let roleText = ''
      if (!keepFinalStatus) {
        current.status = targetNodeId
        // 迁入目标流程后若进入发版段（快照含门禁）也置位。
        ensureReleaseApprovalIntent(current, state.workflows)
        // 负责角色跟着目标节点走（与 remapTicket / editWorkflow 同口径）；目标节点没配角色就保留当前角色。
        const previousRole = current.assigneeRole
        const nextRole = targetStep?.assigneeRole ?? previousRole
        if (nextRole) current.assigneeRole = nextRole
        else delete current.assigneeRole
        roleText = previousRole === current.assigneeRole ? '' : `；负责角色 ${previousRole ?? '无'} → ${current.assigneeRole ?? '无'}`
        // 目标一定是模板里的真实节点：清掉只对旧节点有意义的等待态。
        delete current.blockedFrom
        delete current.autoAdvance
        delete current.waitReason
        const movedStep = findStep(current.workflowSteps, targetNodeId)
        current.executionState = movedStep && isHumanWorkflowGate(current, movedStep)
          ? 'waiting_human'
          : Object.values(current.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
            ? 'running'
            : 'idle'
        // 旧节点上的待办（派发 / 决策）随迁移收口；目标节点上的不动（可能还有效）。
        if (fromNodeId !== targetNodeId) {
          for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
            const obligation = state.obligations![index]!
            if (obligation.ticketId !== current.id || obligation.nodeId !== fromNodeId || obligation.state === 'done') continue
            const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = obligation
            state.obligations![index] = { ...rest, state: 'done', completedAt: at, updatedAt: at }
          }
        }
      }
      activity = this.pushActivity(state, {
        ticketId: current.id,
        type: 'transition',
        from: fromNodeId,
        to: keepFinalStatus ? current.status : targetNodeId,
        actor: input.actor || 'main',
        text: keepFinalStatus
          ? `换流程迁移（终态票，只换流程快照）：流程「${fromWorkflow?.name ?? (fromWorkflowId || '未知')}」（${fromWorkflowId || '未知'}）` +
            `→「${target.name}」（${target.templateId}）；状态保持 ${current.status}` +
            `${reason ? `；理由：${reason}` : ''}${originSuffix(origin)}`
          : `换流程迁移：流程「${fromWorkflow?.name ?? (fromWorkflowId || '未知')}」（${fromWorkflowId || '未知'}）` +
            `→「${target.name}」（${target.templateId}）；节点 ${fromNodeId} → ${targetNodeId}${roleText}` +
            `${reason ? `；理由：${reason}` : ''}${originSuffix(origin)}`,
        ...(actorSessionId ? { actorSessionId } : {}),
      })
      // 返回纯数据副本：draft 里的票是按路径读 live state 的 Proxy，不能交给调用方长期持有。
      ticket = JSON.parse(JSON.stringify(current)) as Ticket
    })
    return { ticket, activity }
  }

  /**
   * 换流程迁移建议（只读，#33 A-3）：按节点 id 同名匹配给建议，不执行任何迁移。
   * 目标模板没有同名节点（或票停在系统态）时明确返回「需要人工指定目标节点」。
   * blockers 是与 migrateTicketWorkflow 同口径的只读预检；传了 actorSessionId 才做调用方归属校验。
   */
  async suggestTicketWorkflowMigration(
    ticketId: string,
    targetWorkflowId: string,
    actorSessionId?: string,
  ): Promise<TicketWorkflowMigrationSuggestion> {
    const wanted = String(targetWorkflowId ?? '').trim().slice(0, 120)
    if (actorSessionId) await this.assertActorRoundActive(actorSessionId)
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    if (actorSessionId) this.callerOriginInState(state, ticket.projectId, actorSessionId, 'workflow')
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const currentWorkflow = state.workflows.find((w) => w.templateId === ticket.workflowId)
    const target = state.workflows.find((w) => w.templateId === wanted)
    const currentStep = findStep(ticket.workflowSteps, ticket.status)
    const currentNodeId = isSystemState(ticket.status) ? null : ticket.status
    const targetRegistered = !!project && isWorkflowRegistered(project, wanted)
    const candidates = (target?.steps ?? []).map((step) => {
      const nodeId = stepIdOf(step)
      return { nodeId, title: step.title || step.name || nodeId, sameId: !!currentNodeId && nodeId === currentNodeId }
    })
    const matched = currentNodeId ? candidates.find((candidate) => candidate.sameId) : undefined
    const blockers: Array<{ code: string; message: string }> = []
    if (ticket.archived) blockers.push({ code: 'ticket_archived', message: '任务已归档，不能换流程。' })
    if (isFinalStatus(ticket.status)) {
      blockers.push({
        code: 'final_status',
        message: `任务已处于终态 ${ticket.status}，默认不能换流程；只换流程快照（状态保持终态）时迁移要显式传 allowFinal=true。`,
      })
    }
    const sourceRef = ticket.nodeSessions?.[ticket.status]
    if (sourceRef && !sourceRef.finishedAt && !sourceRef.interruptedAt && !sourceRef.supersededAt) {
      blockers.push({
        code: 'node_round_open',
        message: `节点 ${ticket.status} 第 ${sourceRef.round} 轮还没有结算，先回写或中断。`,
      })
    }
    if (wanted === ticket.workflowId) {
      blockers.push({ code: 'same_workflow', message: `任务已经在流程「${wanted}」上。` })
    }
    if (!target) blockers.push({ code: 'workflow_not_found', message: `流程模板不存在：${wanted || '（空）'}` })
    else if (!targetRegistered) {
      blockers.push({ code: 'workflow_not_registered', message: `项目没有登记流程「${wanted}」。` })
    }
    const requiresManualTarget = !matched
    const message = !target
      ? `流程模板不存在：${wanted || '（空）'}；需要人工指定目标节点。`
      : matched
        ? `建议迁到「${target.name}」的同名节点 ${matched.nodeId}（仅建议，迁移时必须显式传 targetNodeId）。`
        : currentNodeId
          ? `需要人工指定目标节点：流程「${target.name}」里没有同名节点 ${currentNodeId}。`
          : `需要人工指定目标节点：任务当前处于系统态 ${ticket.status}，没有可匹配的节点。`
    return {
      ticketId: ticket.id,
      number: ticket.number,
      title: ticket.title,
      projectId: ticket.projectId,
      currentWorkflowId: ticket.workflowId,
      ...(currentWorkflow?.name ? { currentWorkflowName: currentWorkflow.name } : {}),
      currentNodeId,
      ...(currentStep ? { currentNodeTitle: currentStep.title || currentStep.name || stepIdOf(currentStep) } : {}),
      targetWorkflowId: wanted,
      ...(target?.name ? { targetWorkflowName: target.name } : {}),
      targetRegistered,
      suggestedNodeId: matched?.nodeId ?? null,
      ...(matched ? { suggestedNodeTitle: matched.title } : {}),
      requiresManualTarget,
      message,
      candidates,
      blockers,
      canMigrate: blockers.length === 0,
    }
  }

  /**
   * 流程对齐（放宽版，M17 起「一个项目一个流程」已被项目多流程推翻）：
   * 只处理「流程缺失」或「当前节点不存在」的票，不再把所有票对齐到项目默认流程——
   * 票可以停在项目登记的其它流程上，强行改写会把不同流程的票搅在一起。
   * - 票没有流程（最老的无 workflowId 票）/ 模板还在但票没有快照 → 按项目默认流程补写快照；当前节点不在新模板里就标 needsMapping。
   * - 票有流程也有快照，但模板此刻不在 state.workflows 里（#61：模板列表是同步实体，启动时序上可能短暂缺失）
   *   → 不改写任何快照字段，只标 needsMapping 并留一条活动；重复运行不重复写。
   * - 流程还在但当前节点既不在票快照、也不在模板里 → 只标 needsMapping，不改写快照。
   * - 归档的票不动（历史快照保留）。幂等：已处理的票不会重复写活动。
   *
   * 返回 templateMissing：因模板暂时找不到而只标待映射、快照原样保留的票 id。
   */
  async alignProjectWorkflows(projectId: string): Promise<{ aligned: number; needsMapping: string[]; templateMissing: string[] }> {
    let aligned = 0
    const needsMapping: string[] = []
    const templateMissing: string[] = []
    await this.store.update((state) => {
      const project = state.projects.find((p) => p.id === projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const fallback = project.defaultWorkflowId
        ? state.workflows.find((w) => w.templateId === project.defaultWorkflowId)
        : state.workflows[0]
      if (!fallback) throw new ServiceError('还没有可用的流程模板，请先导入。', 422, 'no_workflow')
      if (!project.defaultWorkflowId) project.defaultWorkflowId = fallback.templateId
      const fallbackIds = new Set(stepIds(fallback))
      for (const t of state.tickets) {
        if (t.projectId !== projectId || t.archived) continue
        // 系统态（阻塞 / 完成 / 取消）没有「当前节点」可映射：跳过，历史快照不动，也不会被标成待映射。
        if (isSystemState(t.status)) continue
        const own = state.workflows.find((w) => w.templateId === t.workflowId)
        // #61 安全分支：票带着完整快照、只是模板此刻没加载 → 保留快照，绝不按默认流程重写。
        // 重写是不可恢复的数据损坏（发版票被改成需求流程、状态与节点对不上），模板短暂缺失不等于模板被删。
        if (!own && t.workflowId && t.workflowSteps?.length) {
          needsMapping.push(t.id)
          if (!t.needsMapping) {
            templateMissing.push(t.id)
            t.needsMapping = true
            t.updatedAt = this.now()
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              actor: 'host',
              text: `流程对齐：票的流程「${t.workflowId}」当前未加载或不存在，已保留原流程快照与当前节点 ${t.status}，等待映射`,
            })
          }
          continue
        }
        if (!own || !t.workflowSteps?.length) {
          // 票没有流程、或（模板还在 / 票没有快照）→ 按项目默认流程重写。没有快照可丢，才允许重写。
          const from = t.workflowId
          // 文案按原因分支：模板没了 vs 票自己没快照（流程还在），避免都写成「流程已不存在」。
          const reason = own
            ? `票没有流程快照（流程「${own.name}」仍在）`
            : `票的流程「${from || '未知'}」已不存在`
          const action = own ? '补写快照' : '重写快照'
          // 旧节点名留下来：历史轮次的 nodeId 在新模板里不存在，没有这个就会显示裸 id。
          const oldLabels: Record<string, string> = {}
          for (const s of t.workflowSteps ?? []) {
            const id = stepIdOf(s)
            if (id && !fallbackIds.has(id)) oldLabels[id] = s.title || s.name || id
          }
      if (Object.keys(oldLabels).length) t.legacyStepLabels = { ...t.legacyStepLabels, ...oldLabels }
      // v3.5（M5）：补写 / 重写快照前先固化意图。
      ensureReleaseApprovalIntent(t, state.workflows)
      t.workflowId = fallback.templateId
          // state 里读出来的是 store 的 Proxy，structuredClone 会抛 DataCloneError；快照是纯 JSON，走 JSON 克隆。
          t.workflowSteps = JSON.parse(JSON.stringify(fallback.steps)) as Ticket['workflowSteps']
          const fallbackEdges = JSON.parse(JSON.stringify(fallback.edges)) as Ticket['workflowEdges']
          t.workflowEdges = t.route ? applyRouteToEdges(t.id, t.workflowSteps, fallbackEdges, t.route) : fallbackEdges
          t.workflowVersion = fallback.version
          const modes = normalizeCompletionModes(fallback.completionModes)
          if (modes.length) t.workflowCompletionModes = modes
          else delete t.workflowCompletionModes
      if (isReleaseTicket(t, [fallback])) t.releaseTicket = true
      else delete t.releaseTicket
      ensureReleaseApprovalIntent(t, state.workflows)
      let mapping = false
          if (!fallbackIds.has(t.status) && !isSystemState(t.status)) {
            t.needsMapping = true
            needsMapping.push(t.id)
            mapping = true
          }
          t.updatedAt = this.now()
          aligned++
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程统一：${reason}，按项目默认模板「${fallback.name}」${action}（原 ${from || '未知'}）${mapping ? `；当前节点 ${t.status} 在新模板里不存在，等待映射` : ''}`,
          })
          continue
        }
        // 流程还在：当前节点既不在票快照、也不在模板里 → 只标待映射，不改写快照。
        const ownIds = new Set<string>([...stepIds(own), ...(t.workflowSteps ?? []).map((s) => stepIdOf(s))])
        if (!isSystemState(t.status) && !ownIds.has(t.status)) {
          needsMapping.push(t.id)
          if (!t.needsMapping) {
            t.needsMapping = true
            t.updatedAt = this.now()
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              actor: 'host',
              text: `流程对齐：当前节点 ${t.status} 在流程「${own.name}」里已不存在，等待映射`,
            })
          }
        }
        // 已经对齐过、但当时还没留旧节点名（1.6.8 对齐的票）：从「流程统一」活动里找回原模板补上。
        const missing = new Set<string>()
        for (const ref of [...Object.keys(t.nodeSessions ?? {}), ...(t.nodeHistory ?? []).map((h) => h.nodeId)]) {
          if (!ownIds.has(ref) && !t.legacyStepLabels?.[ref]) missing.add(ref)
        }
        if (!missing.size) continue
        const note = state.activities
          .filter((a) => a.ticketId === t.id && a.type === 'comment')
          .map((a) => a.text)
          .reverse()
          .find((x) => x.startsWith('流程统一：'))
        const oldId = note ? /（原 (\S+?)）/.exec(note)?.[1] : undefined
        const old = oldId ? state.workflows.find((w) => w.templateId === oldId) : undefined
        if (!old) continue
        const labels: Record<string, string> = {}
        for (const s of old.steps) {
          const id = stepIdOf(s)
          if (id && missing.has(id)) labels[id] = s.title || s.name || id
        }
        if (Object.keys(labels).length) {
          t.legacyStepLabels = { ...t.legacyStepLabels, ...labels }
          t.updatedAt = this.now()
        }
      }
    })
    return { aligned, needsMapping, templateMissing }
  }

  /**
   * 启动时处理所有未归档项目：老项目没有 defaultWorkflowId 时补第一个模板；
   * 票只在「流程缺失 / 节点不存在」时才被处理（见 alignProjectWorkflows）。
   * 单个项目失败（例如默认流程指向已删模板 → no_workflow）只记日志并继续：
   * 不能因为一个项目让后面的项目和 repairLegacyRounds 都不执行。
   * 模板实体还没就绪（state.workflows 为空）时整轮跳过：没有模板就没有对齐依据，硬跑只会把票改坏。
   */
  async alignAllProjects(): Promise<Array<{ projectId: string; aligned: number; needsMapping: string[]; templateMissing?: string[]; error?: string }>> {
    const templateIds = (await this.read()).state.workflows.map((w) => w.templateId)
    if (!templateIds.length) {
      console.warn('[alflow-workbench] 流程对齐已跳过：模板列表为空（模板实体尚未就绪），本轮不改任何票。')
      return []
    }
    // 老项目没有 defaultWorkflowId 时补第一个模板，流程页才有确定的「当前流程」。
    await this.store.update((state) => {
      const fallback = state.workflows[0]?.templateId
      if (!fallback) return
      for (const project of state.projects) {
        if (!project.archived && !project.defaultWorkflowId) project.defaultWorkflowId = fallback
      }
    })
    const { state } = await this.read()
    const out: Array<{ projectId: string; aligned: number; needsMapping: string[]; templateMissing?: string[]; error?: string }> = []
    for (const project of state.projects.filter((p) => !p.archived)) {
      try {
        const result = await this.alignProjectWorkflows(project.id)
        out.push({ projectId: project.id, ...result })
        if (result.aligned || result.needsMapping.length) {
          console.log(
            `[alflow-workbench] 流程对齐：模板 [${templateIds.join(', ')}]；项目 ${project.id} 重写 ${result.aligned} 张，待映射 ${result.needsMapping.length} 张（其中模板未加载 ${result.templateMissing.length} 张）`,
          )
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[alflow-workbench] 流程对齐失败（项目 ${project.id}）：${message}`)
        out.push({ projectId: project.id, aligned: 0, needsMapping: [], error: message })
      }
    }
    return out
  }

  /**
   * 启动修复（幂等）：清掉已经不需要映射的 needsMapping 标记——
   * - 系统态（阻塞 / 完成 / 取消）：没有「当前节点」可映射，历史上被迁移 / 对齐误标过；
   * - 当前节点在票所属流程的现行模板里仍然存在：标记是历史遗留（例如曾在 blocked 被误标、后来迁到了正常节点）。
   * 只清标记：不写活动、不动快照、不改 updatedAt；节点在模板里确实不存在的票保持待映射。
   */
  async repairStaleNeedsMapping(): Promise<{ cleared: number }> {
    const { result } = await this.store.update((state) => {
      const stepsByTemplate = new Map(state.workflows.map((w) => [w.templateId, new Set(stepIds(w))]))
      let cleared = 0
      for (const t of state.tickets) {
        if (t.needsMapping !== true) continue
        const stale = isSystemState(t.status) || stepsByTemplate.get(t.workflowId)?.has(t.status) === true
        if (!stale) continue
        t.needsMapping = false
        cleared++
      }
      return cleared
    }, { shouldCommit: (result) => (result as number) > 0 })
    return { cleared: result }
  }

  // ── 任务 ──

  async createTicket(input: {
    projectId: string
    title: string
    description?: string
    priority?: Ticket['priority']
    assigneeRole?: string
    workflowId?: string
    labels?: string[]
    parentId?: string
    actor?: string
    /** 创建这张票的会话（工具调用方 / 面板当前会话）；不传才退到项目 main。 */
    creatorSessionId?: string
    /** P1-8：false = 建票后不自动派发（main 明确将立即流转）；显式 alflow_dispatch 后恢复。缺省 true。 */
    autoDispatch?: boolean
    /** #112 R0：建票路线；显式路线落盘为 source='create'。子任务不传时继承父票路线。 */
    route?: TicketRouteInput
    /** #112 R0：工具入口要求显式路线（缺 → 422 route_required，不建票、不写活动）。 */
    requireRoute?: boolean
  }): Promise<Ticket> {
    const title = String(input.title ?? '').trim().slice(0, 500)
    if (!title) throw new ServiceError('标题不能为空。')
    // #112 R0：路线校验必须在任何写入之前（AC-01：缺路线 / 非法路线不建票、不写活动）。
    const requestedRoute = input.route !== undefined ? parseRouteInput(input.route) : undefined
    if (input.route !== undefined && !requestedRoute) {
      throw new ServiceError('路线 route 必须是 { uiDesign: boolean, devKind: backend | frontend | fullstack }。', 422, 'invalid_route')
    }
    if (!requestedRoute && input.requireRoute && !input.parentId) {
      throw new ServiceError(
        '建票必须给出路线 route={uiDesign, devKind}：要做界面就 uiDesign=true；开发走后端 / 前端 / 两边都走由 devKind 指定。需要改路线用 alflow_set_ticket_route。',
        422,
        'route_required',
      )
    }
    const now = this.now()
    const actor = input.actor || 'user'
    const ticket: Ticket = {
      id: randomUUID(),
      projectId: input.projectId,
      number: 0,
      title,
      description: input.description ?? '',
      status: 'todo',
      priority: input.priority ?? 'none',
      assigneeRole: input.assigneeRole,
      workflowId: input.workflowId ?? '',
      workflowSteps: [],
      workflowEdges: [],
      labels: input.labels ?? [],
      version: 1,
      executionState: 'idle',
      generation: 0,
      archived: false,
      ...(input.autoDispatch === false ? { autoDispatch: false } : {}),
      createdAt: now,
      updatedAt: now,
    }

    await this.store.update((state) => {
      const project = state.projects.find((p) => p.id === input.projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      // 阻断-1（代码审查 r4）：createTicket 是除 bindSession / bindCreator 之外第三条写 ticket.sessionId 的路径。
      // 调用方会话已属于别的项目（别的项目 main，或绑定了别的项目的票——含归档）→ 拒绝，不在本项目建票；
      // 否则建完就凭 ticket.sessionId 取得「绑定了该项目某张票的编排会话」归属。
      // 不引入同项目「一个会话一张票」规则：已绑本项目票的会话仍可在本项目继续建票。
      // 阻断-1（代码审查 r6）：一个会话同时是两个项目的 main 是常规状态（面板切换项目会 claimMain），
      // 只有「占用别的项目 **且** 不属于本项目」才是跨项目越权——正向归属与 callerOriginInState 同口径。
      if (input.creatorSessionId) {
        const belongsHere = this.callerBelongsToProjectInState(state, input.projectId, input.creatorSessionId)
        const occupiedElsewhere =
          state.projects.some((p) => p.id !== input.projectId && this.isProjectMain(p, input.creatorSessionId)) ||
          state.tickets.some((t) => t.projectId !== input.projectId && t.sessionId === input.creatorSessionId)
        if (occupiedElsewhere && !belongsHere) {
          throw new ServiceError(
            '当前会话已经属于另一个项目（项目 main 或绑定了该项目的票），不能跨项目建票。',
            403,
            'ticket_caller_project_mismatch',
          )
        }
      }
      // 一个会话对应一个任务：票由项目当前 main 会话（用户正在对话的那个会话）建出来，编排会话就是它。
      // PTC 子调用拿不到调用方 session，只能用项目 main；面板会在会话切换时把它登记成 main。
      if (input.creatorSessionId) {
        ticket.sessionId = input.creatorSessionId
        ticket.creatorSessionId = input.creatorSessionId
      } else if (project.mainSessionId) {
        ticket.sessionId = project.mainSessionId
        ticket.creatorSessionId = project.mainSessionId
      }
      // M20 子任务：必须和父任务同项目、父任务未归档、父链不能有环；共享父任务的 main 会话。
      let parent: Ticket | undefined
      if (input.parentId) {
        parent = state.tickets.find((t) => t.id === input.parentId)
        if (!parent) throw new ServiceError('父任务不存在。', 404, 'parent_not_found')
        if (parent.archived) throw new ServiceError('父任务已归档，不能在它下面建子任务。', 422, 'parent_archived')
        if (isFinalStatus(parent.status)) throw new ServiceError('父任务已经结束，不能再在它下面建子任务。', 422, 'parent_finished')
        // #30 D36：父任务已进入交付阶段（用户验收 / 合并 / 待发版等交付节点）不能再加子任务；要补先打回。
        if (isDeliveryNode(parent, parent.status)) {
          throw new ServiceError('父任务已进入交付阶段（待用户验收 / 合并 / 发版），不能再加子任务；如需补充请先打回。', 422, 'parent_in_delivery')
        }
        if (parent.projectId !== input.projectId) throw new ServiceError('子任务必须和父任务在同一个项目里。', 422, 'parent_project_mismatch')
        const seen = new Set<string>()
        let cursor: Ticket | undefined = parent
        while (cursor?.parentId) {
          if (seen.has(cursor.id)) throw new ServiceError('父任务链有环，不能建子任务。', 422, 'parent_cycle')
          seen.add(cursor.id)
          cursor = state.tickets.find((t) => t.id === cursor!.parentId)
        }
        ticket.parentId = parent.id
        ticket.sessionId = parent.sessionId ?? ticket.sessionId
        ticket.creatorSessionId = parent.creatorSessionId ?? parent.sessionId ?? ticket.creatorSessionId
      }
      // 项目多流程：建票可以指定项目登记过的流程；不传用项目默认流程。
      // 模板不存在 → workflow_not_found；模板存在但项目没登记 → workflow_not_registered（不静默回退默认）。
      const requested = input.workflowId?.trim() || undefined
      if (requested && !state.workflows.some((w) => w.templateId === requested)) {
        throw new ServiceError(`流程模板不存在：${requested}`, 422, 'workflow_not_found')
      }
      if (requested && !isWorkflowRegistered(project, requested)) {
        throw new ServiceError(
          `项目没有登记流程「${requested}」（已登记：${registeredWorkflowIds(project).join('、') || '无'}）；先登记再建票。`,
          422,
          'workflow_not_registered',
        )
      }
      const wanted = requested ?? project.defaultWorkflowId ?? state.workflows[0]?.templateId
      const workflow = wanted ? state.workflows.find((w) => w.templateId === wanted) : state.workflows[0]
      if (!workflow) throw new ServiceError('还没有可用的流程模板，请先导入。', 422, 'no_workflow')
      // 老项目可能没有默认模板：第一次建票时补上。
      if (!project.defaultWorkflowId) project.defaultWorkflowId = workflow.templateId

      const snapshot = snapshotWorkflow(workflow)
      ticket.workflowId = snapshot.workflowId
      ticket.workflowVersion = workflow.version
      ticket.workflowSteps = snapshot.steps
      ticket.workflowEdges = snapshot.edges
      // 完成方式声明随快照冻结：模板之后改声明不影响已建好的票。
      if (snapshot.completionModes.length) ticket.workflowCompletionModes = snapshot.completionModes
      // 子任务继承父任务的流程快照（父任务用哪套流程、后来项目换了默认流程，子任务都跟父任务）。
      if (parent?.workflowSteps?.length) {
        ticket.workflowId = parent.workflowId
        ticket.workflowVersion = parent.workflowVersion
        // parent 来自 store 的 Proxy，structuredClone 会抛 DataCloneError；快照是纯 JSON 数据，走 JSON 克隆。
        ticket.workflowSteps = JSON.parse(JSON.stringify(parent.workflowSteps)) as Ticket['workflowSteps']
        ticket.workflowEdges = JSON.parse(JSON.stringify(parent.workflowEdges)) as Ticket['workflowEdges']
        if (parent.workflowCompletionModes?.length) {
          ticket.workflowCompletionModes = JSON.parse(JSON.stringify(parent.workflowCompletionModes)) as Ticket['workflowCompletionModes']
        } else {
          // 老父票没有声明快照：回落校验时按当前模板的声明算，不写空快照。
          delete ticket.workflowCompletionModes
        }
      }
      // L-S6 / R3-L3：发版票身份缓存随最终流程快照冻结——只认流程的显式 kind='release'（不按发版节点推断）；
      // 子任务永不单独发版，isReleaseTicket 读时按 parentId 返回 false，所以这里也不写缓存。
      const effectiveWorkflow = state.workflows.find((w) => w.templateId === ticket.workflowId)
      if (effectiveWorkflow && isReleaseTicket(ticket, [effectiveWorkflow])) ticket.releaseTicket = true
      else delete ticket.releaseTicket
      // #112 R0：建票即定路线。显式路线 → create；子任务未带 → 继承父票路线（source 同父票）；
      // 面板 / 老调用方未带（工具入口要求必填）→ 按描述推断一次（source='inferred'，可审计）。
      let route: TicketRoute
      if (requestedRoute) {
        route = { ...requestedRoute, source: 'create' }
      } else if (parent?.route) {
        route = { ...parent.route }
      } else {
        const inferred = inferRoute(ticket, state.activities)
        route = {
          ...inferred,
          source: 'inferred',
          reason: `建票入口未提供路线，按描述 / 现状推断（依据：${inferRouteBasis(ticket, inferred, state.activities)}）`,
        }
      }
      ticket.route = route
      // 边收敛（在票快照上打 selected，不删边；reject 边不参与）。
      ticket.workflowEdges = applyRouteToEdges(ticket.id, ticket.workflowSteps, ticket.workflowEdges, route)
      // 入口节点按最终快照算：子任务继承父任务流程时，入口也跟着父任务的流程走。
      const entry = findStartStep(ticket.workflowSteps, ticket.workflowEdges)
      ticket.status = entry ? stepIdOf(entry) : KEEP_CURRENT
      // v3.5（M5）：建票入口本身就在发版段（或带 plan / 发版身份）时同样固化意图。
      ensureReleaseApprovalIntent(ticket, state.workflows)
      // 自动分配（产品文档「自动分配流程」）：没显式指定角色时取入口节点的 assigneeRole；显式传入优先。
      if (!ticket.assigneeRole && entry?.assigneeRole) ticket.assigneeRole = entry.assigneeRole
      ticket.number = Math.max(0, ...state.tickets.filter((t) => t.projectId === input.projectId).map((t) => t.number)) + 1

      state.tickets.push(ticket)
      this.pushActivity(state, {
        ticketId: ticket.id,
        type: 'created',
        to: ticket.status,
        actor,
        text: `创建任务，落入节点 ${ticket.status}`,
      })
      if (ticket.assigneeRole) {
        this.pushActivity(state, {
          ticketId: ticket.id,
          type: 'assigned',
          to: ticket.assigneeRole,
          actor,
          text: `${input.assigneeRole ? '负责角色' : '自动分配角色'}：${ticket.assigneeRole}`,
        })
      }
      const startStep = findStep(ticket.workflowSteps, ticket.status)
      if (startStep && startStep.assigneeRole && !isHumanWorkflowGate(ticket, startStep)) {
        const risk = riskyWorkflowNode(ticket, startStep)
        const visit = lastVisitStartedAt(state, ticket, ticket.status)
        // #55 R3-1：编排会话候选与 dispatch() 对齐（票 sessionId ?? 项目 main）；隐式继承关闭时只认票自己的会话。
        const candidate = orchestratorCandidate(ticket, project, { implicitInherit: implicitInheritEnabled(state.settings) })
        if (!candidate) {
          pushWorkObligation(state, {
            ticket,
            kind: 'decision',
            nodeId: ticket.status,
            dedupeKey: `decision:${ticket.id}:${ticket.status}:${visit}:no-main`,
            reason: '任务没有编排会话，无法自动派发',
            decisionKind: 'orchestration',
            now,
          })
        } else if (risk) {
          pushWorkObligation(state, {
            ticket,
            kind: 'decision',
            nodeId: ticket.status,
            dedupeKey: `decision:${ticket.id}:${ticket.status}:${visit}:risk`,
            reason: risk,
            decisionKind: classifyDecisionReason(risk),
            now,
          })
        } else if (ticket.autoDispatch === false) {
          // #112 R2：autoDispatch=false 不再永久停摆——登记 held（持票 main，10 分钟后自动放行并派发）。
          const heldMs = state.settings?.heldReleaseMs ?? HELD_RELEASE_MS
          pushWorkObligation(state, {
            ticket,
            kind: 'held',
            nodeId: ticket.status,
            dedupeKey: `held:${ticket.id}:${ticket.status}:${visit}`,
            reason: `main 指定暂不派发，${Math.max(1, Math.round(heldMs / 60_000))} 分钟后自动放行`,
            availableAt: now + heldMs,
            ...(candidate ? { orchestratorSessionId: candidate } : {}),
            now,
          })
        } else {
          pushWorkObligation(state, {
            ticket,
            kind: 'dispatch',
            nodeId: ticket.status,
            dedupeKey: `dispatch:${ticket.id}:${ticket.status}:${visit}`,
            reason: '新任务进入可执行入口，等待宿主自动派发',
            orchestratorSessionId: candidate,
            now,
          })
        }
      }
    })
    return ticket
  }

  /**
   * #112 R0：显式改路线（唯一入口；不做自动改路线 / 推荐）。
   * 写活动（前 / 后 / 理由）、按新路线重新收敛快照边；当前节点不在新路线里 → decision（不自动 move）。
   * 安全审查 r1 B-1：调用方必须在事务内按 callerOriginInState 二次校验项目归属（项目 main，或绑定了该项目
   * 某张未归档票的编排会话）；无身份 / 跨项目 / 归档项目 / 归档票 / 终态票都在任何写入之前拒绝（零副作用），
   * 活动记 actorSessionId 与调用方来源。
   */
  async setTicketRoute(
    ticketId: string,
    routeInput: TicketRouteInput,
    reason?: string,
    actorSessionId?: string,
  ): Promise<Ticket> {
    const parsed = parseRouteInput(routeInput)
    if (!parsed) {
      throw new ServiceError('路线 route 必须是 { uiDesign: boolean, devKind: backend | frontend | fullstack }。', 422, 'invalid_route')
    }
    // 安全审查 r1 B-1：服务层不再接受「无身份的隐式 main」；调用方由工具 / 宿主显式传入。
    this.assertCallerIdentified(actorSessionId, 'ticket')
    const now = this.now()
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能改路线。', 422, 'ticket_archived')
      if (isFinalStatus(current.status)) throw new ServiceError('任务已处于终态，不能改路线。', 422, 'final_status')
      // 安全审查 SR-4：归档项目零权限——共享 helper 不排除归档项目，入口显式拒绝。
      if (state.projects.find((p) => p.id === current.projectId)?.archived) {
        throw new ServiceError('项目已归档，不能改路线。', 422, 'project_archived')
      }
      // 安全审查 r1 B-1 / 同 #55 SR-B1：事务内二次判定项目归属（调用方必须属于票所属项目）；
      // 不满足直接抛错 = 下面的 route / 边 / 活动 / 工作项一律不写。
      const origin = this.callerOriginInState(state, current.projectId, actorSessionId!, 'ticket')
      const before = current.route
      const trimmed = String(reason ?? '').trim().slice(0, 500)
      const next: TicketRoute = {
        ...parsed,
        source: 'changed',
        ...(trimmed ? { reason: trimmed } : {}),
        changedAt: now,
      }
      current.route = next
      current.workflowEdges = applyRouteToEdges(current.id, current.workflowSteps, current.workflowEdges, next)
      current.updatedAt = now
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'comment',
        actor: 'main',
        ...(actorSessionId ? { actorSessionId } : {}),
        text: `路线变更：前：${formatRoute(before)} 后：${formatRoute(next)} 理由：${trimmed || '未写明'}${originSuffix(origin)}`,
      })
      const missingKey = `decision:${current.id}:${current.status}:route-missing`
      const offRoute = !isSystemState(current.status) && !currentNodeOnRoute(current)
      // 旧路线生成的 advance 必须收口（否则会沿旧路线推进）；脱线时也关闭该节点存活的派发 / held，交给 decision。
      for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
        const item = state.obligations![index]!
        if (item.ticketId !== current.id || item.nodeId !== current.status || !isActiveObligation(item)) continue
        const stale = item.kind === 'advance'
          || (offRoute && (item.kind === 'dispatch' || item.kind === 'recover' || item.kind === 'held'))
        if (!stale) continue
        const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
        state.obligations![index] = {
          ...rest,
          state: 'done',
          closedReason: 'route_updated',
          completedAt: now,
          updatedAt: now,
        }
      }
      if (offRoute) {
        pushWorkObligation(state, {
          ticket: current,
          kind: 'decision',
          nodeId: current.status,
          dedupeKey: missingKey,
          reason: `当前节点 ${current.status} 不在新路线（${routeStops(current).join(' → ') || '空'}）内，需要编排决定去向`,
          decisionKind: 'orchestration',
          now,
        })
      } else {
        // 路线又包含当前节点了 → 关闭之前的脱线决策。
        for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
          const item = state.obligations![index]!
          if (item.ticketId !== current.id || item.dedupeKey !== missingKey || !isActiveObligation(item)) continue
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations![index] = { ...rest, state: 'done', closedReason: 'route_updated', completedAt: now, updatedAt: now }
        }
      }
      ticket = current
    })
    return ticket
  }

  getTicket(state: Store, ticketId: string): Ticket {
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) throw new ServiceError('任务不存在。', 404, 'ticket_not_found')
    return ticket
  }

  /** #70 E2：该票最近一次 transition 活动。 */
  lastTransition(state: Store, ticketId: string): Activity | undefined {
    let latest: Activity | undefined
    for (const activity of state.activities) {
      if (activity.ticketId !== ticketId || activity.type !== 'transition') continue
      if (!latest || activity.at >= latest.at) latest = activity
    }
    return latest
  }

  /** #70 E2：ticket 详情「最后由 <设备> 在 <时间> 推进到 <节点>」的结构化数据。 */
  describeLastTransition(state: Store, ticket: Ticket, deviceName?: string): { deviceId?: string; deviceName?: string; at: number; from?: string; to: string; text: string } | undefined {
    const latest = this.lastTransition(state, ticket.id)
    if (!latest) return undefined
    const deviceId = latest.actorDeviceId
    const name = latest.actorDeviceName ?? deviceName
    return {
      ...(deviceId ? { deviceId } : {}),
      ...(name ? { deviceName: name } : {}),
      at: latest.at,
      ...(latest.from ? { from: latest.from } : {}),
      to: latest.to ?? ticket.status,
      text: `最后由 ${name ?? deviceId ?? latest.actor} 在 ${new Date(latest.at).toISOString()} 推进到 ${latest.to ?? ticket.status}`,
    }
  }

  /**
   * 写票活动 execution_device_transfer，并给原执行设备的会话投一条 agent_message 收件箱。
   */
  async recordExecutionDeviceTransfer(
    ticketId: string,
    input: { fromDeviceId?: string; toDeviceId: string; reason: string; sessionId?: string },
  ): Promise<Activity> {
    const now = this.now()
    // #86 S9b：toDeviceId 必填（空 / 空白 → 422 to_device_required，不写活动、不改执行设备）。
    const toDeviceId = crossDeviceText(typeof input.toDeviceId === 'string' ? input.toDeviceId.trim() : '', 120)
    if (!toDeviceId) {
      throw new ServiceError('执行设备转移必须提供 toDeviceId。', 422, 'to_device_required')
    }
    // #86 S11：跨设备文本（设备 id / 原因 / 旧设备名）进活动 / 收件箱前去控制字符与换行，并标注不可信。
    const fromLabel = crossDeviceText(input.fromDeviceId, 120) || '无'
    const toLabel = crossDeviceText(toDeviceId, 120)
    const reasonText = crossDeviceText(input.reason, 500)
    let created!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const from = input.fromDeviceId ?? current.executionDeviceId
      current.executionDeviceId = toLabel
      current.updatedAt = now
      created = this.pushActivity(state, {
        ticketId,
        type: 'execution_device_transfer',
        actor: 'main',
        actorDeviceId: toLabel,
        ...(input.sessionId ? { actorSessionId: input.sessionId } : {}),
        text: `执行设备显式转移：${fromLabel} → ${toLabel}；原因：${withUntrustedNote(reasonText)}`,
      })
      if (from && from !== toLabel) {
        this.pushInbox(state, {
          type: 'agent_message',
          ticketId,
          ticketNumber: current.number,
          actor: 'host',
          kind: 'info',
          title: `#${current.number} 执行设备已转移到 ${toLabel.slice(0, 8)}`.slice(0, 40),
          detail:
            `任务 #${current.number} 的执行设备已从 ${fromLabel} 转移到 ${toLabel}；` +
            `原因：${withUntrustedNote(reasonText)}`,
        })
      }
    })
    return created
  }

  /**
   * 用户本人验收入口（工作台界面 / 机器人卡片）。main 的代为验收走 moveTicket + overrideReason，两条路径都保留真实身份。
   * 通过或打回都与具体 preview commit 绑定，并在同一次 store.update 中写验收与流转。
   */
  async decideUserAcceptance(
    ticketId: string,
    decision: 'pass' | 'fail',
    note?: string,
    target?: string,
  ): Promise<{ ticket: Ticket; activity: Activity }> {
    const { state } = await this.store.snapshot()
    const current = this.getTicket(state, ticketId)
    const step = findStep(current.workflowSteps, current.status)
    if (step?.approvalBy !== 'user' || step.approvalKind === 'release') {
      throw new ServiceError('当前节点不是用户验收节点。', 409, 'not_user_acceptance')
    }
    const edges = outgoingEdges(current.status, current.workflowEdges).filter((e) =>
      decision === 'pass' ? e.kind !== 'reject' : e.kind === 'reject',
    )
    const chosen = target ? edges.find((e) => e.to === target) : edges.length === 1 ? edges[0] : undefined
    if (!chosen) {
      throw new ServiceError(
        target
          ? `目标 ${target} 不是用户验收${decision === 'pass' ? '通过' : '不通过'}的合法去向。`
          : decision === 'pass'
            ? '用户验收通过需要唯一正向边，或显式指定目标。'
            : '用户验收不通过有多个打回去向，请明确选择。',
        422,
        'acceptance_edge_invalid',
      )
    }
    return this.moveTicket({
      ticketId,
      to: chosen.to,
      actor: 'user',
      verdict: decision,
      reason: decision === 'pass' ? '用户确认验收通过' : '用户确认验收不通过',
      userDecision: { ...(note?.trim() ? { note } : {}) },
    })
  }

  /** 用户本人发布审批入口：审批绑定 ReleasePlan 和全部生产目标；main 的代为审批走 moveTicket + overrideReason。 */
  async decideReleaseApproval(
    ticketId: string,
    decision: 'pass' | 'fail',
    note?: string,
    target?: string,
  ): Promise<{ ticket: Ticket; activity: Activity }> {
    const { state } = await this.store.snapshot()
    const current = this.getTicket(state, ticketId)
    const step = findStep(current.workflowSteps, current.status)
    if (step?.approvalBy !== 'user' || step.approvalKind !== 'release') {
      throw new ServiceError('当前节点不是正式发布审批节点。', 409, 'not_release_approval')
    }
    const edges = outgoingEdges(current.status, current.workflowEdges).filter((e) =>
      decision === 'pass' ? e.kind !== 'reject' : e.kind === 'reject',
    )
    const chosen = target ? edges.find((e) => e.to === target) : edges.length === 1 ? edges[0] : undefined
    if (!chosen) {
      throw new ServiceError(
        target ? `目标 ${target} 不是发布审批${decision === 'pass' ? '通过' : '拒绝'}的合法去向。` : '发布审批需要明确去向。',
        422,
        'release_approval_edge_invalid',
      )
    }
    return this.moveTicket({
      ticketId,
      to: chosen.to,
      actor: 'user',
      verdict: decision,
      reason: decision === 'pass' ? '用户批准正式发布计划' : '用户拒绝正式发布计划',
      releaseDecision: { ...(note?.trim() ? { note } : {}) },
    })
  }

  /** 唯一的迁移入口。 */
  async moveTicket(request: TransitionRequest): Promise<{ ticket: Ticket; activity: Activity; persistCheck?: PersistCheckHint }> {
    const mainOverrideReason = normalizeMainOverrideReason(request.actor, request.mainOverrideReason)
    // #30 安全审查 S2：hostPolicy 只属于宿主自动流转（closeSubtask / advanceParentIfReady，actor 恒为 host）。
    // 非 host actor 携带它一律拒绝——工具 / 命令层今天不透传，这里兜底，免得 main / 子代理借它越过用户验收与预览门禁
    // （main 代表用户流转走 overrideReason，留痕在 overrideAudit）。下面的门禁判定也只认 host + hostPolicy。
    if (request.hostPolicy && request.actor !== 'host') {
      throw new ServiceError(
        'hostPolicy 只能由宿主自动流转使用；main 代表用户流转请填写 overrideReason，普通流转不要传 hostPolicy。',
        403,
        'host_policy_forbidden',
      )
    }
    const hostAutoFlow = request.actor === 'host' && !!request.hostPolicy
    const overrideBypassed: string[] = []
    // P1-5：事务内只标记 superseded，事务外再中断子代理（副作用不进 Store 事务）。
    const supersededToInterrupt: Array<{ sessionId: string; nodeId: string; round: number }> = []
    const allowOverride = (code: string): boolean => {
      if (!mainOverrideReason) return false
      overrideBypassed.push(code)
      return true
    }
    let acceptanceToWrite: Ticket['acceptance']
    let releaseApprovalToWrite: import('./types').ReleaseApproval | undefined
    /** #55 R2-2：本次流转是否因替代证据策略放行（写活动留痕）。 */
    let alternativeAcceptedBy: 'step' | 'project' | undefined
    // #70 C（v3.2）：预检时是否走的是「已有匹配当前 plan 的 approved approval」幂等重放；事务内复查要用。
    let approvalReplayAtPreflight = false
    // #70 C/E：调用方设备（工具层透传；否则用宿主注入的本机设备）——落审批 deviceId 与 transition 的 actorDeviceId。
    const localDeviceId = request.localDeviceId ?? (await this.resolveLocalDeviceId())
    // 离开 merge 节点正向流转前：必须验证票分支提交已进入主干（有 origin 时校验 origin/<main>）。
    {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, request.ticketId)
      const sourceStep = findStep(current.workflowSteps, current.status)
      const edge = outgoingEdges(current.status, current.workflowEdges).find((e) => e.to === request.to)
      const isReject = edge?.kind === 'reject'
      const targetStep = findStep(current.workflowSteps, request.to)
      // #30 §5.3：子任务不单独验收 / 合并 / 发版——交付节点不是子任务的目标（先于验收 / 预览门禁判定，避免被别的门盖住）；
      // main 带 overrideReason 可应急越过并留痕。
      if (
        current.parentId
        && !isFinalStatus(request.to)
        && !isSystemState(request.to)
        && isDeliveryStep(targetStep)
        && !hostAutoFlow
        && !allowOverride('subtask_delivery_via_parent')
      ) {
        const parent = state.tickets.find((t) => t.id === current.parentId)
        throw new ServiceError(
          `子任务 #${current.number} 不单独验收 / 合并 / 发版（交付在父任务 #${parent?.number ?? current.parentId} 上做）；质量门禁通过后由宿主自动收口为 done。main 确需应急越过请填写 overrideReason。`,
          409,
          'subtask_delivery_via_parent',
        )
      }
      const project = state.projects.find((p) => p.id === current.projectId)
      // #42 A4 / #74 C3：合并后的有效模板是否声明无验收预览；以及逐仓库的当前 HEAD 快照。
      const noPreviewDeclared = envTemplateIsNoPreview(this.envTemplateFor(current, project))
      const repoHeads = current.worktree ? await this.repositoryHeads(current) : undefined
      const branchHead = repoHeads?.primary
      const previewMeta = current.env?.status === 'active' ? current.env.preview : undefined
      const previewIsCurrent = !!previewMeta && !!repoHeads
        && staleRepositoryIds(previewMeta.commits, repoHeads, previewMeta.commit).length === 0
      // 功能测试必须绑定当前全部仓库 HEAD（逐仓库比较；无 commits 的旧记录回落只比主仓 commit）。
      const functionalTestIsCurrent = !!current.functionalTest
        && current.functionalTest.verdict === 'pass'
        && (current.functionalTest.commits
          ? !!repoHeads && commitsMatchHeads(current.functionalTest.commits, repoHeads)
          : !!branchHead && current.functionalTest.commit === branchHead)
      const previewTestIsCurrent = !!previewMeta
        && !!current.functionalTest
        && current.functionalTest.verdict === 'pass'
        && current.functionalTest.runId === previewMeta.runId
        && (current.functionalTest.commits
          ? !!repoHeads && commitsMatchHeads(current.functionalTest.commits, repoHeads)
          : current.functionalTest.commit === previewMeta.commit)
      // #30 §3.5：父任务的集成记录可替代「功能测试通过」——仅在父任务没有针对该 commit 的 QA 记录时生效（有记录以记录为准）。
      // #74 审查整改：无预览票同样保留这个兜底（无质量验收节点的父任务流程唯一的通过依据），无预览时把当前 HEAD 当作绑定 commit。
      const integrationTestOk = integrationSatisfiesTest({
        ticket: current,
        children: unarchivedChildren(state.tickets, current.id),
        previewCommit: noPreviewDeclared ? branchHead : previewMeta?.commit,
        head: branchHead,
      })
      const testIsCurrent = noPreviewDeclared
        ? functionalTestIsCurrent || integrationTestOk
        : !!previewMeta && (previewTestIsCurrent || integrationTestOk)
      // #55 R2-2：替代证据放行——策略 accept（节点 > 项目）且替代证据 pass 针对当前分支 HEAD 时，视同当前功能测试。
      // 有当前预览且预览测试也当前时仍以预览为准（不改）；commit ≠ HEAD 一律不放行（不放宽到过期证据）。
      // 策略节点取「产出证据的 QA 节点」：宿主离开 QA 节点时就是 sourceStep；用户本人在验收节点点通过时回查 requiresPreview 节点。
      const evidenceStep = sourceStep?.requiresPreview
        ? sourceStep
        : (current.workflowSteps.find((s) => s.requiresPreview === true && s.evidence === 'qa')
          ?? current.workflowSteps.find((s) => s.requiresPreview === true))
      const alternative = alternativeEvidenceSatisfiesTest({ ticket: current, branchHead, step: evidenceStep, project })
      const altAccepted = !testIsCurrent && alternative.accepted
      const markAlternativeAccepted = (): void => {
        alternativeAcceptedBy = alternative.source === 'step' ? 'step' : 'project'
      }

      // 用户审批默认由界面专用入口写入；main 带 overrideReason 时可以代表用户执行，
      // 但记录里的 decidedBy 仍是 main，不会伪装成用户点击。
      // #30 宿主自动流转（子任务收口 / 存量转换）离开用户验收等交付节点不是用户决定，不写验收记录、不走审批门禁。
      // 用户验收节点（非 release）：保持原有 user_approval_required 语义。
      if (sourceStep?.approvalBy === 'user' && sourceStep.approvalKind !== 'release' && !hostAutoFlow) {
        const decision = request.verdict ?? (edge?.kind === 'reject' ? 'fail' : 'pass')
        if (!request.userDecision || request.actor !== 'user') {
          if (!allowOverride('user_approval_required')) {
            throw new ServiceError(
              '用户验收默认由用户确认；main 如已根据用户诉求和证据作出通过 / 不通过决定，请填写 overrideReason。',
              403,
              'user_approval_required',
            )
          }
        }
        if (decision !== 'pass' && decision !== 'fail') {
          throw new ServiceError('用户验收必须给出通过或不通过。', 422, 'acceptance_decision_required')
        }
        if (!noPreviewDeclared && (!previewMeta || !previewIsCurrent)) {
          // 审查 r1：只有「通过」才记 host:alternative_evidence_accepted；「不通过」的拒绝动作不能写放行留痕。
          if (altAccepted) { if (decision === 'pass') markAlternativeAccepted() }
          else if (!allowOverride('preview_not_current')) {
            throw new ServiceError('当前分支没有与 HEAD 一致的可用验收预览，不能确认。', 409, 'preview_not_current')
          }
        }
        if (!testIsCurrent) {
          if (altAccepted) { if (decision === 'pass') markAlternativeAccepted() }
          else {
            // #42 A4：声明无预览的票不做 preview_not_current 判定，统一报 functional_test_not_current
            // （A-AC7：QA 通过后出现新 commit → 再次失败）；有预览的票保持原来的 functional_test_not_passed。
            const code = noPreviewDeclared ? 'functional_test_not_current' : 'functional_test_not_passed'
            if (!allowOverride(code)) {
              throw new ServiceError(
                noPreviewDeclared
                  ? '当前 HEAD 还没有通过功能测试，不能提交用户验收；代码变化后必须重新测试。'
                  : '这个预览 commit 还没有通过功能测试，不能提交用户验收。',
                409,
                code,
              )
            }
          }
        }
        acceptanceToWrite = {
          decision: decision === 'pass' ? 'accepted' : 'rejected',
          // #55 R2-2：替代证据放行时验收记录绑定替代证据的 commit（= 分支 HEAD）。
          // #42 A5：无预览票确认的对象是当前 HEAD（上面已校验 functionalTest 通过且绑定当前 HEAD）。
          // #74 审查整改 r2：只有 functionalTest 确实绑定当前 HEAD 时才取它的 commit；走集成兜底时即使还留着
          // 过期 functionalTest 记录，也必须写当前 HEAD（否则 moveTicket 放行、merge_check 又报「确认已过期」）。
          commit: altAccepted
            ? (current.functionalTest?.commit ?? branchHead ?? 'unknown')
            : (noPreviewDeclared
              ? (functionalTestIsCurrent ? current.functionalTest!.commit : (branchHead ?? current.mergedRev ?? 'unknown'))
              : (previewMeta?.commit ?? branchHead ?? current.mergedRev ?? 'unknown')),
          ...(repoHeads ? { commits: repoHeads } : {}),
          // 无预览票没有 preview run：把 QA 的替代证据 runId 记进验收（store 规范要求用户验收有 runId）。
          // #74 审查整改 r2：functionalTest 不是 current（无记录 / 过期记录，走集成兜底）时统一用固定值 'integration'
          // 占位（无预览票的 merge_check 不再比较 runId），否则 normalizeAcceptance 会因 decidedBy=user 缺 runId 丢掉验收记录。
          ...(noPreviewDeclared
            ? { runId: functionalTestIsCurrent ? current.functionalTest!.runId : 'integration' }
            : (previewMeta?.runId ? { runId: previewMeta.runId } : {})),
          // #74 审查整改：无预览票不从残留的旧 preview 抄 artifactHash（merge_check 对无预览票已不再比较它）。
          ...(!noPreviewDeclared && previewMeta?.artifactHash ? { artifactHash: previewMeta.artifactHash } : {}),
          ...((request.userDecision?.note ?? mainOverrideReason)?.trim()
            ? { note: (request.userDecision?.note ?? mainOverrideReason)!.trim().slice(0, 2000) }
            : {}),
          decidedBy: request.actor === 'user' ? 'user' : 'main',
          ...(mainOverrideReason ? { overrideReason: mainOverrideReason } : {}),
          decidedAt: this.now(),
        }
      }

      // #70 C（v3.2）：发版审批统一判据（security r3 / code-review r7 的 M2 修复）。
      // 审批是部署 / 完成的前置事实，不只挂在审批节点出口：
      //   ① 离开 release-approval 节点（原有 C2 / C3）；
      //   ② 跨过审批边界的任何前向迁移：no_edge / overrideReason / skipRemaining 直跳 done / 已在审批后节点。
      // 稳定锚 = release.plan（+ 发版身份兜底）；有匹配当前 plan 的 approved approval 才放行，否则必须 C2
      // （main 租约持有者 + overrideReason + 逐字 userQuote，同事务写 release.approval）；C3 重放不再要求租约 / 原话。
      const releaseGoverned = !hostAutoFlow && ticketRequiresReleaseApproval(current, state.workflows)
      const sourceReleaseGate = sourceStep?.approvalBy === 'user' && sourceStep.approvalKind === 'release'
      const crossesReleaseApproval = releaseGoverned && !sourceReleaseGate
        && moveCrossesReleaseApprovalBoundary(current, request.to, edge?.kind)
      if (!hostAutoFlow && (sourceReleaseGate || crossesReleaseApproval)) {
        const decision = request.verdict ?? (edge?.kind === 'reject' ? 'fail' : 'pass')
        const userWorkbenchApproval = sourceReleaseGate && request.actor === 'user' && !!request.releaseDecision
        const planBefore = current.release?.plan
        const existingApprovalBefore = current.release?.approval
        const approvalReplay = decision === 'pass' && !!planBefore
          && existingApprovalBefore?.decision === 'approved'
          && existingApprovalBefore.planId === planBefore.id
          && existingApprovalBefore.planHash === planBefore.hash
        approvalReplayAtPreflight = approvalReplay
        if (sourceReleaseGate) {
          if (!userWorkbenchApproval) {
            if (!allowOverride('release_approval_required')) {
              throw new ServiceError(
                '正式发布审批默认由用户确认；main 如已根据用户诉求和证据作出决定，请填写 overrideReason。',
                403,
                'release_approval_required',
              )
            }
            // #70 C2（v3）：对话批准只在 main 租约持有者 + 用户原话引用齐全时有效（与 #71 对齐后不再要求执行设备）。
            // #86 S13 / S14：非工作台用户点击（main，或伪造 actor:'user' 且无 releaseDecision）一律复查有效租约；
            // L5 的幂等重放（approvalReplay）只免原话校验（已有 approval 即原话已留档），不免租约 ——
            // 租约过期 / 被接管后旧会话不能消费已有批准；C3 幂等由 alreadyApproved 保证不写第二条 approval 活动。
            const lease = project?.mainLease
            const leaseActive = !!lease && this.now() - lease.heartbeatAt < lease.ttlMs
            if (!leaseActive || !request.actorSessionId || lease!.sessionId !== request.actorSessionId) {
              throw new ServiceError(
                '对话批准只能由项目 main 租约持有者落票 / 重放；当前会话不是有效租约持有者（租约已过期或被接管时先 alflow_claim_main 续租，或由宿主在工作台面板显式接管 main 后再落票 / 重放）。',
                403,
                'main_lease_required',
              )
            }
            if (!approvalReplay && !request.userQuote?.trim()) {
              throw new ServiceError(
                '对话批准必须在 userQuote 里逐字引用用户原话（≤500 字），不能只写 overrideReason。',
                403,
                'user_quote_required',
              )
            }
          }
          if (decision !== 'pass' && decision !== 'fail') {
            throw new ServiceError('发布审批必须给出批准或拒绝。', 422, 'release_decision_required')
          }
          const planMatches = Boolean(planBefore && planBefore.commit === current.mergedRev)
          if (!planMatches) {
            // #70 M4（v3.4）：发版票离开审批门禁必须有绑定当前 main commit 的计划；普通 main override 不能把「没 prepare」当成放行。
            if (releaseGoverned || !allowOverride('release_plan_missing')) {
              throw new ServiceError('还没有当前 main commit 的正式发布计划，不能审批。', 409, 'release_plan_missing')
            }
          }
          if (
            planMatches && planBefore
            && (!current.stagingRegression || current.stagingRegression.verdict !== 'pass' || current.stagingRegression.commit !== planBefore.commit)
          ) {
            if (!allowOverride('staging_regression_required')) {
              throw new ServiceError('正式发布计划对应的测试服务器回归尚未通过。', 409, 'staging_regression_required')
            }
          }
          if (planMatches && planBefore) {
            const alreadyApproved = decision === 'pass'
              && existingApprovalBefore?.decision === 'approved'
              && existingApprovalBefore.planId === planBefore.id
              && existingApprovalBefore.planHash === planBefore.hash
            // #70 C3：同一 plan 已批准 → 幂等，不再写 release.approval / 第二条 approval 活动，照常迁移。
            if (!alreadyApproved) {
              const quote = request.userQuote?.trim().slice(0, 500)
              releaseApprovalToWrite = {
                planId: planBefore.id,
                planHash: planBefore.hash,
                decision: decision === 'pass' ? 'approved' : 'rejected',
                decidedBy: request.actor === 'user' ? 'user' : 'main',
                ...(mainOverrideReason ? { overrideReason: mainOverrideReason } : {}),
                decidedAt: this.now(),
                ...((request.releaseDecision?.note ?? mainOverrideReason)?.trim()
                  ? { note: (request.releaseDecision?.note ?? mainOverrideReason)!.trim().slice(0, 2000) }
                  : {}),
                // #70 C1/C2：工作台点击 = via:'workbench'；对话批准 = via:'chat' + 用户原话 + 会话 / 设备。
                ...(request.actor === 'user'
                  ? { via: 'workbench' as const }
                  : {
                      via: 'chat' as const,
                      ...(quote ? { quote } : {}),
                      ...(request.actorSessionId ? { sessionId: request.actorSessionId } : {}),
                      ...(localDeviceId ? { deviceId: localDeviceId } : {}),
                    }),
              }
            }
          }
        } else {
          // 跨审批边界（源节点不是审批节点）：已有匹配当前 plan 的 approved approval → C3 幂等放行，不写第二条；
          // 否则必须走 C2（当前 main 租约持有者 + overrideReason + 逐字 userQuote）并在同一事务内写 release.approval。
          // 普通 main override 不能绕过：缺批准 / 不是租约持有者 / 缺原话分别返回 release_approval_required / main_lease_required / user_quote_required。
          if (!approvalReplay) {
            // 票上已有 approval 但与当前 plan 不匹配（planId / planHash 不同，或为 rejected）→ 不能当作已批准，
            // 也不能靠跨边界 C2 覆盖重批：必须回到发布审批节点重新取得用户批准（同 plan 的 approved 才是重放）。
            if (existingApprovalBefore) {
              throw new ServiceError(
                '票上现有的 release.approval 与当前发布计划不匹配（或为拒绝），不能跨过发布审批继续；请回到发布审批节点重新取得用户批准。',
                403,
                'release_approval_required',
              )
            }
            if (decision !== 'pass') {
              throw new ServiceError('正式发布计划还没有得到用户批准，不能向前迁移。', 403, 'release_approval_required')
            }
            if (!planBefore) {
              throw new ServiceError(
                '还没有生成正式发布计划，不能跨过发布审批；请先走发布准备（alflow_prepare_release）生成绑定当前 main commit 的计划。',
                409,
                'release_plan_missing',
              )
            }
            if (planBefore.commit !== current.mergedRev) {
              throw new ServiceError(
                '发布计划不是针对当前 main commit 生成的（release.plan.commit ≠ mergedRev），不能据此跨过发布审批；请重新走发布准备。',
                409,
                'release_plan_missing',
              )
            }
            if (!allowOverride('release_approval_required')) {
              throw new ServiceError(
                '正式发布计划还没有得到用户批准（或审批已失效），不能跨过发布审批向前迁移；main 如已根据用户诉求和证据作出决定，请填写 overrideReason 并用 userQuote 逐字引用用户原话。',
                403,
                'release_approval_required',
              )
            }
            // #86 S14：判定键是「不是工作台用户点击」，不是 actor==='main' —— 伪造 actor:'user' 且无
            // releaseDecision 的调用同样必须过租约 + 原话。
            if (!(request.actor === 'user' && request.releaseDecision)) {
              const lease = project?.mainLease
              const leaseActive = !!lease && this.now() - lease.heartbeatAt < lease.ttlMs
              if (!leaseActive || !request.actorSessionId || lease!.sessionId !== request.actorSessionId) {
                throw new ServiceError(
                  '跨审批边界的对话批准只能由项目 main 租约持有者落票；当前会话不是有效租约持有者（租约已过期或被接管时先 alflow_claim_main 续租，或由宿主在工作台面板显式接管 main 后再落票）。',
                  403,
                  'main_lease_required',
                )
              }
              if (!request.userQuote?.trim()) {
                throw new ServiceError(
                  '跨审批边界的对话批准必须在 userQuote 里逐字引用用户原话（≤500 字），不能只写 overrideReason。',
                  403,
                  'user_quote_required',
                )
              }
            }
            if (
              !current.stagingRegression
              || current.stagingRegression.verdict !== 'pass'
              || current.stagingRegression.commit !== planBefore.commit
            ) {
              if (!allowOverride('staging_regression_required')) {
                throw new ServiceError('正式发布计划对应的测试服务器回归尚未通过。', 409, 'staging_regression_required')
              }
            }
            const quote = request.userQuote?.trim().slice(0, 500)
            releaseApprovalToWrite = {
              planId: planBefore.id,
              planHash: planBefore.hash,
              decision: 'approved',
              decidedBy: request.actor === 'user' ? 'user' : 'main',
              ...(mainOverrideReason ? { overrideReason: mainOverrideReason } : {}),
              decidedAt: this.now(),
              ...(mainOverrideReason?.trim() ? { note: mainOverrideReason.trim().slice(0, 2000) } : {}),
              // 跨审批边界的批准要么来自 main 对话代批（C2），要么是 main 代表用户在对话里确认；记录 via='chat'。
              via: 'chat' as const,
              ...(quote ? { quote } : {}),
              ...(request.actorSessionId ? { sessionId: request.actorSessionId } : {}),
              ...(localDeviceId ? { deviceId: localDeviceId } : {}),
            }
          }
        }
      }

      // 预览 / 功能测试后正向推进必须绑定当前 commit 的真实环境与测试结果。
      // #30 宿主自动流转（子任务收口 / 父任务自动推进）不走这条：质量门禁已结算，收口为 done 不需要再绑定预览。
      if (!isReject && sourceStep?.requiresPreview && request.to !== 'blocked' && request.to !== 'cancelled' && !hostAutoFlow) {
        // #42 A4：声明无预览的票没有 previewMeta 可要求，改为只看「功能测试通过且绑定当前 HEAD」。
        if (!noPreviewDeclared && (!previewMeta || !previewIsCurrent)) {
          if (altAccepted) markAlternativeAccepted()
          else if (!allowOverride('preview_not_current')) {
            throw new ServiceError(
              `节点 ${current.status} 还不能流转：先部署当前分支 HEAD 的验收预览。`,
              409,
              'preview_not_current',
            )
          }
        }
        if (sourceStep.evidence === 'qa' && !testIsCurrent) {
          if (altAccepted) markAlternativeAccepted()
          else if (!allowOverride('functional_test_not_current')) {
            throw new ServiceError(
              '功能测试报告不针对当前预览 commit，或尚未通过；修复后必须重新测试。',
              409,
              'functional_test_not_current',
            )
          }
        }
      }
      if (edge && !isReject && targetStep?.approvalBy === 'user' && targetStep.approvalKind !== 'release' && !testIsCurrent) {
        if (altAccepted) markAlternativeAccepted()
        else if (!allowOverride('functional_test_not_current')) {
          throw new ServiceError('进入用户验收前，必须先让当前预览 commit 的功能测试通过。', 409, 'functional_test_not_current')
        }
      }
      if (edge && !isReject && targetStep?.approvalBy === 'user' && targetStep.approvalKind === 'release' && !current.release?.plan) {
        // #70 M4（v3.4）：进入审批门禁也必须先 prepare（发版票不再仅凭普通 main override 跳过）。
        if (releaseGoverned || !allowOverride('release_plan_missing')) {
          throw new ServiceError('还没有生成正式发布计划，不能进入发布审批。', 409, 'release_plan_missing')
        }
      }
      if (
        !isReject &&
        sourceStep?.requiresStagingRegression &&
        request.to !== 'blocked' &&
        request.to !== 'cancelled' &&
        (!current.stagingRegression ||
          current.stagingRegression.verdict !== 'pass' ||
          current.stagingRegression.commit !== current.mergedRev)
      ) {
        if (!allowOverride('staging_regression_required')) {
          throw new ServiceError('测试服务器回归尚未通过，不能进入正式发布准备。', 409, 'staging_regression_required')
        }
      }
      if (edge && !isReject && targetStep?.requiresReleaseApproval) {
        const approval = releaseApprovalToWrite ?? current.release?.approval
        const plan = current.release?.plan
        if (!plan || !approval || approval.decision !== 'approved' || approval.planId !== plan.id || approval.planHash !== plan.hash) {
          // #70 M4（v3.4）：发版票不能靠普通 main override 越过「目标节点需要发布审批」。
          if (releaseGoverned || !allowOverride('release_approval_required')) {
            throw new ServiceError('正式发布计划还没有得到用户批准。', 409, 'release_approval_required')
          }
        }
      }
      if (!isReject && sourceStep?.requiresReleasePlan && !current.release?.plan) {
        // #70 M4（v3.4）：发版票离开发布准备必须有 ReleasePlan；普通 main override 不再放行。
        if (releaseGoverned || !allowOverride('release_plan_missing')) {
          throw new ServiceError('发布准备节点还没有生成 ReleasePlan。', 409, 'release_plan_missing')
        }
      }
      if (!isReject && sourceStep?.requiresReleaseLive && current.release?.execution?.status !== 'live') {
        if (!allowOverride('release_not_live')) {
          throw new ServiceError('所有正式发布目标还没有确认 live，不能流转。', 409, 'release_not_live')
        }
      }

      // #30：子任务收口（宿主自动迁 done）离开合并节点时不要求 mergedRev——存量子任务可能停在合并节点但没有合并记录。
      if (hostAutoFlow && request.hostPolicy?.kind === 'subtask-close' && isMergeStep(sourceStep) && request.to === 'done') {
        // 宿主收口，跳过合并节点离开校验。
      } else if (mainOverrideReason && isMergeStep(sourceStep) && request.to !== 'blocked' && request.to !== 'cancelled' && !isReject) {
        allowOverride('merge_preconditions')
      } else if (isMergeStep(sourceStep) && request.to !== 'blocked' && request.to !== 'cancelled' && !isReject) {
        if (project?.repoPath) {
          const trunk = mainBranchOf(project)
          // 硬门禁：合并节点必须留下 mergedRev。手工 git merge 不落记录，会把
          // 「已合并」误判成「未提交」，交付状态也会跟着错。
          if (!current.mergedRev) {
            throw new ServiceError(
              '代码合并节点没有合并记录（mergedRev）。请用 alflow_merge 合并；如果已经手工合并，用 alflow_record_merge 补录实际 merge commit。',
              422,
              'record_merge_required',
            )
          }
          const commitToVerify = current.mergedRev
          const onMain = await checkCommitOnMain({ repoPath: project.repoPath, commit: commitToVerify, mainBranch: trunk, fetchRemote: true })
          if (!onMain.ok) {
            throw new ServiceError(`代码尚未合入主干，不能离开合并节点：${onMain.reason}`, 422, 'merge_not_on_main')
          }
          if (current.worktree?.branch) {
            const branchHead = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${current.worktree.branch}`]).catch(() => undefined)
            if (branchHead) {
              const contains = await runGit(project.repoPath, ['merge-base', '--is-ancestor', branchHead, commitToVerify])
                .then(() => true)
                .catch(() => false)
              if (!contains) {
                throw new ServiceError(
                  `合并记录 ${commitToVerify.slice(0, 12)} 不包含任务分支 ${current.worktree.branch}（${branchHead.slice(0, 12)}）的提交，请用 alflow_record_merge 补录正确的 merge commit。`,
                  422,
                  'merge_record_mismatch',
                )
              }
            }
          }
        }
      }
    }
    let ticket!: Ticket
    let activity!: Activity
    let check!: TransitionCheck
    // #70 E：transition 活动记录推进设备 / 设备名；租约 / 审批不再要求执行设备（v3 与 #71 对齐）。
    const actorDeviceName = localDeviceId ? await this.resolveDeviceName(localDeviceId) : undefined
    // #102 审查 M1：persistCheck 需要知道迁移前的状态，才能区分「写入丢失」与「已被合法流转推进」。
    let fromStatus: string | undefined

    await this.store.update((state) => {
      const current = this.getTicket(state, request.ticketId)
      fromStatus = current.status
      // M28：gate 流转没显式传 verdict 时，取这个节点最近一次 record_result 的判定，省得 main 手工重传。
      const gateStep = findStep(current.workflowSteps, current.status)
      const recorded = gateStep?.gate === true && request.verdict === undefined ? current.nodeSessions?.[current.status]?.verdict : undefined
      const withRecorded = recorded ? { ...request, verdict: recorded } : request
      const implicitMainSkip = Boolean(
        mainOverrideReason && withRecorded.to === 'done' && !withRecorded.skipRemaining && remainingSteps(current).length > 0,
      )
      if (implicitMainSkip) allowOverride('remaining_steps')
      const withImplicitSkip = implicitMainSkip
        ? { ...withRecorded, skipRemaining: true, skipReason: mainOverrideReason }
        : withRecorded
      const effective = mainOverrideReason && withImplicitSkip.to === 'done' && withImplicitSkip.skipRemaining && !withImplicitSkip.skipReason?.trim()
        ? { ...withImplicitSkip, skipReason: mainOverrideReason }
        : withImplicitSkip
      check = checkTransition(current, effective)
      if (!check.ok) throw new ServiceError(check.message, check.code === 'version_conflict' ? 409 : 422, check.code)
      if (check.bypassed) overrideBypassed.push(...check.bypassed)
      // #70 C（v3.2）：审批前置在最终事务内复查（N2 + 跨审批边界）——
      // 预检快照到落盘之间若发生 force 接管 / 租约自然过期 / 计划被重新准备 / approval 被并发改写，
      // 旧租约持有者不能再写入 release.approval，旧的批准也不能被沿用（TOCTOU）。
      if (!hostAutoFlow) {
        const txSourceStep = findStep(current.workflowSteps, current.status)
        const txSourceGate = txSourceStep?.approvalBy === 'user' && txSourceStep.approvalKind === 'release'
        const txEdge = outgoingEdges(current.status, current.workflowEdges).find((e) => e.to === request.to)
        const txGoverned = ticketRequiresReleaseApproval(current, state.workflows)
        const txCrosses = txGoverned && !txSourceGate
          && moveCrossesReleaseApprovalBoundary(current, request.to, txEdge?.kind)
        if (txSourceGate || txCrosses) {
          const txDecision = request.verdict ?? (txEdge?.kind === 'reject' ? 'fail' : 'pass')
          const txPlan = current.release?.plan
          const txApproval = current.release?.approval
          const txReplay = txDecision === 'pass'
            && !!txPlan
            && txApproval?.decision === 'approved'
            && txApproval.planId === txPlan.id
            && txApproval.planHash === txPlan.hash
          // 并发重放：预检后另一个入口已写入同一 plan 的 approved approval → 沿用已有对象，不写第二条 / 不覆盖。
          if (txReplay && releaseApprovalToWrite) releaseApprovalToWrite = undefined
          if (releaseApprovalToWrite) {
            if (!txPlan || txPlan.id !== releaseApprovalToWrite.planId || txPlan.hash !== releaseApprovalToWrite.planHash) {
              throw new ServiceError(
                '发布计划在审批落票前已变化（被重新准备 / 被并发修改），请按最新计划重新确认批准。',
                409,
                'release_approval_required',
              )
            }
          }
          // 预检是幂等重放 / 跨审批边界，但事务内 approval 已不再匹配当前 plan，且没有新的批准可落 → 拒绝。
          if ((txCrosses || (txSourceGate && approvalReplayAtPreflight)) && !txReplay && !releaseApprovalToWrite) {
            throw new ServiceError(
              '正式发布计划还没有得到用户批准（或审批已失效），不能跨过发布审批向前迁移。',
              403,
              'release_approval_required',
            )
          }
          // 需要落新批准的对话批准（main 代批）：落盘前复查租约仍由本会话持有。
          const writingChatApproval = !!releaseApprovalToWrite && releaseApprovalToWrite.decidedBy === 'main'
          // #86 S13 / S14：非工作台点击（含幂等重放）在落盘前再复查一次有效租约 ——
          // 防预检后 force 接管 / 租约自然过期 / 计划被改写（TOCTOU）。
          // 覆盖：离开 release-approval 门禁（含重放）与新建对话批准（C2）；下游非审批迁移沿用既有口径。
          if (!(request.actor === 'user' && request.releaseDecision) && (txSourceGate || writingChatApproval)) {
            const txLease = state.projects.find((p) => p.id === current.projectId)?.mainLease
            const txLeaseActive = !!txLease && this.now() - txLease.heartbeatAt < txLease.ttlMs
            if (!txLeaseActive || !request.actorSessionId || txLease!.sessionId !== request.actorSessionId) {
              throw new ServiceError(
                '对话批准只能由项目 main 租约持有者落票 / 重放；落盘前复查发现租约已失效或被接管，请先 alflow_claim_main 续租或由当前租约持有者重新确认。',
                403,
                'main_lease_required',
              )
            }
          }
        }
      }
      // #30：宿主自动流转放行的门禁写进活动（host:<code> 来自 checkTransition，其余在下面按 hostPolicy 判定）；main 的 override 另由 overrideAudit 记录。
      const hostBypassed = (check.bypassed ?? []).filter((code) => code.startsWith('host:')).map((code) => code.slice(5))
      const hostBypass = (code: string): boolean => {
        if (request.actor !== 'host' || !request.hostPolicy?.bypass.some((item) => item === code)) return false
        if (!hostBypassed.includes(code)) hostBypassed.push(code)
        return true
      }
      // 完成方式（done 细分）：只有迁 done 能带，且必须是本票流程声明的方式；没声明的流程不接受。
      let completionToWrite: Ticket['completion'] | undefined
      // 发布记录（通用字段）：只有迁 done 能带；与完成方式解耦，任何流程都能写。
      let releaseRecordToWrite: Ticket['releaseRecord'] | undefined
      if (request.releaseRecord) {
        if (request.to !== 'done') {
          throw new ServiceError('只有迁到 done 才能带发布记录。', 422, 'release_record_only_on_done')
        }
        const releaseCheck = resolveReleaseRecord(request.releaseRecord, {
          now: this.now(),
          releaseTicketExists: (id) => state.tickets.some((t) => t.id === id),
        })
        if (!releaseCheck.ok) throw new ServiceError(releaseCheck.message, 422, releaseCheck.code)
        releaseRecordToWrite = releaseCheck.record
      }
      if (request.completion) {
        if (request.to !== 'done') {
          throw new ServiceError('只有迁到 done 才能带完成方式。', 422, 'completion_only_on_done')
        }
        const completionCheck = resolveCompletion(
          current,
          state.workflows.find((w) => w.templateId === current.workflowId),
          {
            modeId: request.completion.modeId,
            // 版本号 / 发版票 id 可以只写在发布记录里：完成方式与发布记录共用同一份事实。
            version: request.completion.version ?? request.releaseRecord?.version,
            releaseTicketId: request.completion.releaseTicketId ?? request.releaseRecord?.releaseTicketId,
          },
          { now: this.now(), releaseTicketExists: (id) => state.tickets.some((t) => t.id === id) },
        )
        if (!completionCheck.ok) throw new ServiceError(completionCheck.message, 422, completionCheck.code)
        completionToWrite = completionCheck.record
      }
      // #24 FR-10.2：与票上现有记录完全相同的写入幂等跳过（不改字段、不写那条活动）。
      if (completionToWrite && sameCompletionRecord(current.completion, completionToWrite)) completionToWrite = undefined
      if (releaseRecordToWrite && sameReleaseRecord(current.releaseRecord, releaseRecordToWrite)) releaseRecordToWrite = undefined
      // M20 完成门禁：还有未归档、非终态的子任务时，父任务不能进 done / cancelled。
      if (isFinalStatus(request.to)) {
        const children = state.tickets.filter((t) => t.parentId === current.id && !t.archived && !isFinalStatus(t.status))
        if (children.length && !allowOverride('children_not_finished')) {
          throw new ServiceError(
            `这个任务下面还有 ${children.length} 个未完成的子任务（#${children.map((t) => t.number).join(', #')}），先完成或取消它们。`,
            409,
            'children_not_finished',
          )
        }
      }
      // 轮次结算守卫：当前节点还有未结算轮次时，不允许静默流转。
      // 只有显式中止（blocked/cancelled）、显式跳过（done+skipRemaining）或 allowOpenRound 才允许带走，
      // 且必须把这一轮标为 superseded 并留痕。
      const sourceRef = current.nodeSessions?.[current.status]
      const sourceStep = findStep(current.workflowSteps, current.status)
      // 关键节点：没有独立执行并留下 verdict/结果，不能离开；也不允许被 skipRemaining 带走。
      if (sourceStep?.critical) {
        // #102 审查 B2：superseded 轮次补了 finishedAt 后，不能把「被取代且没有结果」当成已执行
        //（supersededAt 存在且无 resultStatus / verdict = 没执行过），否则 critical_node_not_completed 被静默放开。
        const supersededWithoutResult = !!sourceRef?.supersededAt && !sourceRef.resultStatus && !sourceRef.verdict
        const missingExecution = !sourceRef || !sourceRef.finishedAt || supersededWithoutResult
        const needVerdict = sourceStep.gate || sourceStep.evidence === 'review' || sourceStep.evidence === 'qa'
        const missingVerdict = needVerdict && !sourceRef?.verdict
        // #30 父任务自动推进：子任务全部完成后从任意前置节点（含关键节点）推进，放行事实写进活动。
        if (missingExecution && !hostBypass('critical_node_not_completed') && !allowOverride('critical_node_not_completed')) {
          throw new ServiceError(`关键节点 ${current.status} 还没有执行并回写结果，不能流转。`, 409, 'critical_node_not_completed')
        }
        if (!missingExecution && missingVerdict && !hostBypass('critical_node_verdict_missing') && !allowOverride('critical_node_verdict_missing')) {
          throw new ServiceError(`关键节点 ${current.status} 已结束但没有 verdict，不能流转。`, 409, 'critical_node_not_completed')
        }
      }
      if (effective.skipRemaining) {
        const blocked = remainingSteps(current)
          .map((r) => findStep(current.workflowSteps, r.nodeId))
          .filter((s) => !!s && (s.critical || s.skippable === false))
        if (blocked.length && !hostBypass('critical_node_not_skippable') && !allowOverride('critical_node_not_skippable')) {
          throw new ServiceError(
            `关键节点不可跳过：${blocked.map((s) => s!.title || s!.name || stepIdOf(s!)).join('、')}`,
            409,
            'critical_node_not_skippable',
          )
        }
      }
      const openRound = sourceRef && !sourceRef.finishedAt && !sourceRef.interruptedAt && !sourceRef.supersededAt
      if (openRound) {
        const allowed =
          Boolean(mainOverrideReason) ||
          request.allowOpenRound === true ||
          request.to === 'blocked' ||
          request.to === 'cancelled' ||
          (request.to === 'done' && request.skipRemaining)
        if (!allowed) {
          const unbound = sourceRef.bindPending || !sourceRef.sessionId
          throw new ServiceError(
            `节点 ${current.status} 第 ${sourceRef.round} 轮还没有结算（${unbound ? 'unbound' : (sourceRef.state ?? 'running')}）。` +
              (unbound
                ? '先 alflow_bind_node_child 绑定真实会话，或 alflow_dispatch(force=true) 重派；确实要中止就传 allowOpenRound=true 并写原因。'
                : '先 alflow_record_node_result 回写；确实要中止就传 allowOpenRound=true 并写原因。'),
            409,
            'node_round_open',
          )
        }
        if (mainOverrideReason) allowOverride('node_round_open')
        const at = this.now()
        markRoundSuperseded(sourceRef, at)
        sourceRef.summary = sourceRef.summary || request.skipReason || request.reason || mainOverrideReason || '轮次被取代'
        resolveRoundInbox(state, current.id, current.status, sourceRef.round)
        if (sourceRef.sessionId) supersededToInterrupt.push({ sessionId: sourceRef.sessionId, nodeId: current.status, round: sourceRef.round })
        this.pushActivity(state, {
          ticketId: current.id,
          type: 'comment',
          from: current.status,
          actor: 'host',
          round: sourceRef.round,
          text: `节点「${current.status}」第 ${sourceRef.round} 轮未结算，随流转标为已取代（${mainOverrideReason || request.reason || request.skipReason || request.to}）。`,
        })
      }
      if (isFinalStatus(request.to)) {
        const at = this.now()
        for (const [nodeId, ref] of Object.entries(current.nodeSessions ?? {})) {
          if (nodeId === current.status) continue
          if (ref.finishedAt || ref.interruptedAt || ref.supersededAt) continue
          markRoundSuperseded(ref, at)
          ref.summary = ref.summary || '任务已结束，轮次被取代'
          resolveRoundInbox(state, current.id, nodeId, ref.round)
          if (ref.sessionId) supersededToInterrupt.push({ sessionId: ref.sessionId, nodeId, round: ref.round })
          this.pushActivity(state, {
            ticketId: current.id,
            type: 'comment',
            from: nodeId,
            actor: 'host',
            round: ref.round,
            text: `任务进入终态，节点「${nodeId}」第 ${ref.round} 轮标为已取代（未回写结果）。`,
          })
        }
      }
      // 任何新的流转都结束上一轮“自动推进等待派发”标记；auto-advance 会在 moveTicket 后重新写入。
      delete current.autoAdvance
      // 打回 = 上一轮的验收 / 反馈请求已被这次返工取代，旧的 agent 留言不能再把票顶成「待用户回复」。
      const rejectMove = outgoingEdges(current.status, current.workflowEdges).find((e) => e.to === request.to)?.kind === 'reject'
      // v3.5（M5）：离开前若已被发版审批判据覆盖（含 blocked 经 blockedFrom 的存量票），先记住意图 ——
      // blocked → cancelled 等会清 blockedFrom，但锚不能因此丢；后续 record_deploy / record_result 仍受 C/D 约束。
      const hadReleaseAnchor = current.releaseApprovalRequired === true || ticketRequiresReleaseApproval(current, state.workflows)
      const moved = applyTransition(current, effective, this.now())
      // v3.5（M5 / M7）：一旦进入发版段（或带 plan / 发版身份），把「需发布审批」意图固化到票上，之后单调保持。
      if (hadReleaseAnchor) moved.releaseApprovalRequired = true
      ensureReleaseApprovalIntent(moved, state.workflows)
      const movedTargetStep = findStep(moved.workflowSteps, request.to)
      if (releaseRecordToWrite) {
        moved.releaseRecord = releaseRecordToWrite
        // #24 FR-10.1：保留发布记录历史（最新在前，最多 20 条；旧 releaseRecord 补进历史）。
        moved.releaseRecords = pushReleaseRecordHistory(current, releaseRecordToWrite)
      }
      if (completionToWrite) moved.completion = completionToWrite
      if (acceptanceToWrite) moved.acceptance = acceptanceToWrite
      if (releaseApprovalToWrite) {
        moved.release = { ...(moved.release ?? {}), approval: releaseApprovalToWrite }
      }
      // 回滚后重新准备发布时，旧计划、审批和执行结果已经失效；只保留回滚审计，
      // 强制 release-plan 节点重新生成绑定新 commit 的计划，不能靠旧计划直接再次上线。
      if (sourceStep?.recoveryKind === 'release-rollback' && movedTargetStep?.requiresReleasePlan === true && moved.release) {
        const rollback = moved.release.rollback
        if (rollback) moved.release = { rollback }
        else delete moved.release
      }
      moved.waitReason = undefined
      // #80：解除限流熔断（blocked → blockedFrom / 其它节点）→ 同票同节点连续 429 计数清零。
      if (current.status === 'blocked' && request.to !== 'blocked') delete moved.rateLimit
      moved.executionState = isFinalStatus(request.to)
        ? 'done'
        : request.to === 'blocked'
          ? 'blocked'
          : movedTargetStep && isHumanWorkflowGate(moved, movedTargetStep)
            ? 'waiting_human'
            : Object.values(moved.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
              ? 'running'
              : 'idle'
      // #102 · B（PRD D3 a）：进入终态时清掉本机缓存的远端执行状态（running / waiting 残留）。
      if (isFinalStatus(moved.status)) delete moved.remoteExecutionStatus
      // M31：离开节点 = 这一轮中断链结束，清掉自动续跑标记（下次访问该节点是新的「一次」）。
      const movedSourceRef = moved.nodeSessions?.[current.status]
      if (movedSourceRef) {
        delete movedSourceRef.interruptedAt
        delete movedSourceRef.autoResume
      }
      this.touchEnv(moved)
      // #130：节点流转/返工按条件关闭事实（node_changed / user_replied / question_answered），
      // 不再代用户标已读（read 只影响未读计数，仅用户渠道可改）。
      for (const e of state.inbox ?? []) {
        if (e.ticketId !== request.ticketId || !isUserPendingMessage(e) && !isMainPendingMessage(e)) continue
        if (e.messageType === 'user.question') {
          closeCanonicalMessage(e, 'question_answered', this.now())
        } else if (rejectMove && (e.messageType === 'user.review' || e.messageType === 'user.confirm')) {
          closeCanonicalMessage(e, 'user_replied', this.now())
        } else if (e.messageType === 'main.result_missing' || e.messageType === 'main.resume_blocked'
          || e.messageType === 'main.child_question') {
          closeCanonicalMessage(e, e.messageType === 'main.result_missing' ? 'result.recorded'
            : e.messageType === 'main.resume_blocked' ? 'resume.succeeded'
              : 'child_question.answered', this.now())
        }
      }
      const index = state.tickets.findIndex((t) => t.id === request.ticketId)
      state.tickets[index] = moved
      const override = overrideAudit(mainOverrideReason, overrideBypassed)
      const baseTransitionText = describeTransition(current, effective)
      const skipText = effective.to === 'done' && effective.skipRemaining
        ? `（跳过剩余节点：${remainingSteps(current).map((s) => s.title).join('、') || '无'}；原因：${effective.skipReason ?? ''}）`
        : ''
      const overrideText = override
        ? `（main 授权覆盖：${override.reason}${override.bypassed.length ? `；绕过：${override.bypassed.join('、')}` : ''}）`
        : ''
      // #30 宿主自动流转（子任务收口 / 父任务自动推进）放行的门禁如实留痕：实际放行过的在前，其余声明的策略照列。
      const hostPolicyCodes = [...new Set([...hostBypassed, ...(request.hostPolicy?.bypass ?? [])])]
      const hostText = request.hostPolicy ? `（宿主自动流转放行：${hostPolicyCodes.join('、')}）` : ''
      activity = this.pushActivity(state, {
        ticketId: moved.id,
        type: 'transition',
        from: current.status,
        to: moved.status,
        actor: request.actor || 'user',
        ...(localDeviceId ? { actorDeviceId: localDeviceId } : {}),
        ...(actorDeviceName ? { actorDeviceName } : {}),
        text: `${baseTransitionText}${skipText}${overrideText}${hostText}${originSuffix(request.originLabel)}`,
        ...(override ? { mainOverride: override } : {}),
        ...(request.actorSessionId ? { actorSessionId: request.actorSessionId } : {}),
      })
      if (alternativeAcceptedBy) {
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'comment',
          from: current.status,
          to: moved.status,
          actor: request.actor || 'user',
          text: `host:alternative_evidence_accepted（策略：${alternativeAcceptedBy}）：替代证据 pass（commit ${current.functionalTest?.commit?.slice(0, 12) ?? '未知'}）视同当前功能测试；原因：${current.functionalTest?.evidenceReason ?? '未填写'}`,
        })
      }
      // #42 D3：预览类 override 达到阈值 → 写一条 host info 收件箱留言（同票去重，只提示不阻断）。
      if (override) this.maybeHintEnvTemplateMisconfigured(state, moved)
      if (completionToWrite) {
        const releaseTicket = completionToWrite.releaseTicketId
          ? state.tickets.find((t) => t.id === completionToWrite!.releaseTicketId)
          : undefined
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'comment',
          from: current.status,
          to: moved.status,
          actor: request.actor || 'user',
          text: `完成方式：${describeCompletion(completionToWrite)}${releaseTicket ? `（发版票 #${releaseTicket.number}）` : ''}${originSuffix(request.originLabel)}`,
          ...(request.actorSessionId ? { actorSessionId: request.actorSessionId } : {}),
        })
      }
      if (releaseRecordToWrite) {
        const releaseTicket = releaseRecordToWrite.releaseTicketId
          ? state.tickets.find((t) => t.id === releaseRecordToWrite!.releaseTicketId)
          : undefined
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'comment',
          from: current.status,
          to: moved.status,
          actor: request.actor || 'user',
          text: `发布记录：版本 ${releaseRecordToWrite.version}${releaseTicket ? `（发版票 #${releaseTicket.number}）` : ''}${originSuffix(request.originLabel)}`,
          ...(request.actorSessionId ? { actorSessionId: request.actorSessionId } : {}),
        })
      }
      if (acceptanceToWrite) {
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'acceptance',
          from: current.status,
          to: moved.status,
          actor: acceptanceToWrite.decidedBy,
          text:
            acceptanceToWrite.decision === 'accepted'
              ? `${acceptanceToWrite.decidedBy === 'main' ? 'main 代表用户验收通过' : '用户验收通过'} commit ${acceptanceToWrite.commit.slice(0, 12)}${acceptanceToWrite.note ? `：${acceptanceToWrite.note}` : ''}`
              : `${acceptanceToWrite.decidedBy === 'main' ? 'main 代表用户验收不通过' : '用户验收不通过'} commit ${acceptanceToWrite.commit.slice(0, 12)}${acceptanceToWrite.note ? `：${acceptanceToWrite.note}` : ''}`,
          ...(acceptanceToWrite.decidedBy === 'main' ? { mainOverride: override } : {}),
        })
      }
      if (releaseApprovalToWrite) {
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'release',
          from: current.status,
          to: moved.status,
          actor: releaseApprovalToWrite.decidedBy,
          text:
            releaseApprovalToWrite.decision === 'approved'
              ? `${releaseApprovalToWrite.decidedBy === 'main' ? 'main 代表用户批准' : '用户批准'}正式发布计划 ${releaseApprovalToWrite.planId}${releaseApprovalToWrite.note ? `：${releaseApprovalToWrite.note}` : ''}`
              : `${releaseApprovalToWrite.decidedBy === 'main' ? 'main 代表用户拒绝' : '用户拒绝'}正式发布计划 ${releaseApprovalToWrite.planId}${releaseApprovalToWrite.note ? `：${releaseApprovalToWrite.note}` : ''}`,
          ...(releaseApprovalToWrite.decidedBy === 'main' ? { mainOverride: override } : {}),
        })
      }
      if (moved.assigneeRole !== current.assigneeRole) {
        this.pushActivity(state, {
          ticketId: moved.id,
          type: 'assigned',
          from: current.assigneeRole,
          to: moved.assigneeRole,
          actor: request.actor || 'user',
          text: `角色：${current.assigneeRole ?? '无'} → ${moved.assigneeRole ?? '无'}`,
        })
      }
      const destinationStep = findStep(moved.workflowSteps, moved.status)
      if (!isFinalStatus(moved.status) && moved.status !== 'blocked'
        && destinationStep?.assigneeRole && !isHumanWorkflowGate(moved, destinationStep)) {
        const visit = lastVisitStartedAt(state, moved, moved.status)
        const destinationRisk = riskyWorkflowNode(moved, destinationStep)
        const destinationRef = moved.nodeSessions?.[moved.status]
        const destinationCurrent = destinationRef && destinationRef.startedAt >= visit ? destinationRef : undefined
        if (!destinationCurrent) {
          // #55 R3-1：候选与 dispatch() 对齐（票 sessionId ?? 项目 main）；不在这里改写 ticket.sessionId，派发时才回退。
          const destinationProject = state.projects.find((p) => p.id === moved.projectId)
          const candidate = orchestratorCandidate(moved, destinationProject, { implicitInherit: implicitInheritEnabled(state.settings) })
          if (!candidate) {
            pushWorkObligation(state, {
              ticket: moved,
              kind: 'decision',
              nodeId: moved.status,
              dedupeKey: `decision:${moved.id}:${moved.status}:${visit}:no-main`,
              reason: '任务没有编排会话，无法自动派发',
              decisionKind: 'orchestration',
              now: visit,
            })
          } else if (destinationRisk && !mainOverrideReason) {
            pushWorkObligation(state, {
              ticket: moved,
              kind: 'decision',
              nodeId: moved.status,
              dedupeKey: `decision:${moved.id}:${moved.status}:${visit}:risk`,
              reason: destinationRisk,
              decisionKind: classifyDecisionReason(destinationRisk),
              now: visit,
            })
          } else if (moved.autoDispatch === false) {
            // #112 R2：流转进入新节点且 autoDispatch=false → 登记 held，到期由宿主自动放行并派发。
            const heldMs = state.settings?.heldReleaseMs ?? HELD_RELEASE_MS
            pushWorkObligation(state, {
              ticket: moved,
              kind: 'held',
              nodeId: moved.status,
              dedupeKey: `held:${moved.id}:${moved.status}:${visit}`,
              reason: `main 指定暂不派发，${Math.max(1, Math.round(heldMs / 60_000))} 分钟后自动放行`,
              availableAt: visit + heldMs,
              orchestratorSessionId: candidate,
              now: visit,
            })
          } else {
            pushWorkObligation(state, {
              ticket: moved,
              kind: 'dispatch',
              nodeId: moved.status,
              dedupeKey: `dispatch:${moved.id}:${moved.status}:${visit}`,
              reason: `流转进入「${destinationStep.title || destinationStep.name || moved.status}」，等待宿主派发`,
              orchestratorSessionId: candidate,
              now: visit,
            })
          }
        }
      }
      // 用户 / main 已经手工完成本次流转时，旧节点上的待办和等待用户项一并收口。
      for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
        const obligation = state.obligations![index]!
        if (obligation.ticketId !== moved.id || obligation.nodeId !== current.status || obligation.state === 'done') continue
        const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = obligation
        state.obligations![index] = {
          ...rest,
          state: 'done',
          completedAt: activity.at,
          updatedAt: activity.at,
        }
      }
      this.reconcileInState(state)
      ticket = moved
    })

    void check
    await this.interruptSupersededSessions(supersededToInterrupt, ticket.id)
    // #102 · C：持久化回读提示（仅提示，不阻塞返回；宿主 30s 后只读回读一次）。
    const persistCheck: PersistCheckHint = {
      afterMs: PERSIST_CHECK_AFTER_MS,
      ticketId: ticket.id,
      expectedStatus: ticket.status,
      ...(fromStatus !== undefined ? { fromStatus } : {}),
    }
    const replayRequest = { ...request }
    delete replayRequest.expectedVersion
    this.schedulePersistCheck(persistCheck, () => this.moveTicket(replayRequest))
    return { ticket, activity, persistCheck }
  }

  /**
   * 给已经 done 的票补写 / 改写完成方式（发版回写、补录用）。
   * 校验与迁 done 完全一致：必须是本票流程声明的方式；老票没有声明快照时按当前模板算。
   */
  async setTicketCompletion(input: {
    ticketId: string
    completion: CompletionInput
    actor?: string
    reason?: string
    /** 发版回写传入：活动里记调用方会话与来源（M-S2）。其它调用方不传。 */
    actorSessionId?: string
    originLabel?: string
  }): Promise<{ ticket: Ticket; activity?: Activity }> {
    let ticket!: Ticket
    let activity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能写完成方式。', 422, 'ticket_archived')
      const check = resolveCompletion(
        current,
        state.workflows.find((w) => w.templateId === current.workflowId),
        input.completion,
        { now: this.now(), requireDone: true, releaseTicketExists: (id) => state.tickets.some((t) => t.id === id) },
      )
      if (!check.ok) throw new ServiceError(check.message, 422, check.code)
      // #24 FR-10.2：与票上现有 completion 的 modeId / version / releaseTicketId 全相同 → 幂等跳过（不改票、不 bump、不写活动）。
      if (sameCompletionRecord(current.completion, check.record)) {
        ticket = current
        return
      }
      const index = state.tickets.findIndex((t) => t.id === current.id)
      const next: Ticket = { ...current, completion: check.record, version: current.version + 1, updatedAt: this.now() }
      state.tickets[index] = next
      const releaseTicket = check.record.releaseTicketId
        ? state.tickets.find((t) => t.id === check.record.releaseTicketId)
        : undefined
      const reason = singleLineReason(input.reason)
      activity = this.pushActivity(state, {
        ticketId: current.id,
        type: 'comment',
        actor: input.actor || 'main',
        text: `完成方式：${describeCompletion(check.record)}${releaseTicket ? `（发版票 #${releaseTicket.number}）` : ''}${reason ? `；${reason}` : ''}${originSuffix(input.originLabel)}`,
        ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
      })
      ticket = next
    })
    return { ticket, activity }
  }

  /**
   * 给已经 done 的票补写 / 改写发布记录（版本号 + 发版票 id + 时间）。
   * 发布记录是票上的通用字段：流程没声明完成方式也能写。
   * #24 FR-10：releaseRecord 是最新一条，releaseRecords 保留历史（最新在前 ≤ 20）；同版本 + 同发版票幂等跳过。
   */
  async setTicketReleaseRecord(input: {
    ticketId: string
    releaseRecord: ReleaseRecordInput
    actor?: string
    reason?: string
    /** 发版回写传入：活动里记调用方会话与来源（M-S2）。其它调用方不传。 */
    actorSessionId?: string
    originLabel?: string
  }): Promise<{ ticket: Ticket; activity?: Activity }> {
    let ticket!: Ticket
    let activity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能写发布记录。', 422, 'ticket_archived')
      if (current.status !== 'done') {
        throw new ServiceError('只有已完成的票才能写发布记录。', 422, 'release_record_only_on_done')
      }
      const check = resolveReleaseRecord(input.releaseRecord, {
        now: this.now(),
        releaseTicketExists: (id) => state.tickets.some((t) => t.id === id),
      })
      if (!check.ok) throw new ServiceError(check.message, 422, check.code)
      // #24 FR-10.2：同版本 + 同发版票 → 幂等跳过（不改票、不 bump、不写活动）。
      if (sameReleaseRecord(current.releaseRecord, check.record)) {
        ticket = current
        return
      }
      const index = state.tickets.findIndex((t) => t.id === current.id)
      const next: Ticket = {
        ...current,
        releaseRecord: check.record,
        releaseRecords: pushReleaseRecordHistory(current, check.record),
        version: current.version + 1,
        updatedAt: this.now(),
      }
      state.tickets[index] = next
      const releaseTicket = check.record.releaseTicketId
        ? state.tickets.find((t) => t.id === check.record.releaseTicketId)
        : undefined
      const reason = singleLineReason(input.reason)
      activity = this.pushActivity(state, {
        ticketId: current.id,
        type: 'comment',
        actor: input.actor || 'main',
        text: `发布记录：版本 ${check.record.version}${releaseTicket ? `（发版票 #${releaseTicket.number}）` : ''}${reason ? `；${reason}` : ''}${originSuffix(input.originLabel)}`,
        ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
      })
      ticket = next
    })
    return { ticket, activity }
  }

  /**
   * 发版回写：
   * - 发布记录（版本号 + 发版票 id + 时间）是票上的通用字段，对任何成员票都写；
   * - 完成方式只在成员票流程声明了「已上线」（id=released / 名称「已上线」）时写；没声明就只写发布记录，不算失败；
   * - 仍在「待发版」节点的成员票迁到 done（带理由）；发版票上写一条活动流。
   * - 成员票必须属于发版票所在项目；跨项目的票逐条失败（member_project_mismatch），不写任何东西。
   * 逐票处理：单张失败不影响其它票，失败原因逐条返回，方便重试。
   * - 调用方归属（M-S2）：传了 actorSessionId 就只允许「发版票所在项目的 main 会话」或「绑定了该项目某张票的
   *   编排会话」，其它会话整体拒绝（release_caller_project_mismatch），不写任何东西；活动里记来源。
   *   工具层必传；服务层直调（宿主 / 单测）不传时不做归属校验。
   * - 版本号不允许换行 / 控制字符（invalid_version），发版票、成员票都不写。
   * - #30 D35：成员只传父任务；传子任务 id 逐条失败（subtask_release_via_parent，不自动映射）。父任务写发布记录成功后级联给
   *   全部未归档、done 的子任务写同版本发布记录 + comment 活动（流程声明 released 且已 done 的同时写完成方式），返回 cascaded[]。
   */
  async recordReleaseCompletion(input: {
    releaseTicketId: string
    version: string
    ticketIds: string[]
    /** 显式指定完成方式 id；缺省取成员票流程声明里的 released / 「已上线」，没有就只写发布记录。 */
    modeId?: string
    actor?: string
    /** 调用会话 id（工具层必传）：传了就按发版票所在项目校验调用方，并在活动里记来源。 */
    actorSessionId?: string
  }): Promise<{
    releaseTicketId: string
    releaseTicketNumber: number
    version: string
    updated: Array<{ ticketId: string; number: number; moved: boolean; status: string; completionWritten: boolean; modeId?: string; unchanged?: true }>
    failed: Array<{ ticketId: string; number?: number; code: string; message: string; parentTicketId?: string }>
    /** #30：随父任务级联拿到发布记录的子任务。 */
    cascaded: Array<{ ticketId: string; number: number; parentId: string; completionWritten: boolean }>
    /** #24 M-2：级联失败不再只 console.warn，随结果返回（再调一次可幂等补齐）。 */
    cascadedFailed?: Array<{ ticketId: string; number: number; parentId: string; code: string; message: string }>
    /** #72：发版票自身尚未 done 时仍允许回写成员票，但必须明确给出警告（warnings[]）。 */
    warnings?: string[]
    /** #102 · C：持久化回读提示（仅提示，不阻塞返回）。 */
    persistCheck?: PersistCheckHint
  }> {
    const versionCheck = normalizeVersion(String(input.version ?? ''))
    if (!versionCheck.ok) throw new ServiceError(versionCheck.message, 422, 'invalid_version')
    const version = versionCheck.version
    if (!version) throw new ServiceError('发版回写必须带版本号。', 422, 'release_version_required')
    const ticketIds = [...new Set((Array.isArray(input.ticketIds) ? input.ticketIds : []).map((id) => String(id ?? '').trim()).filter(Boolean))]
    if (!ticketIds.length) throw new ServiceError('发版回写至少要一张成员票。', 422, 'empty_member_tickets')
    const actor = input.actor || 'main'
    if (input.actorSessionId) await this.assertActorRoundActive(input.actorSessionId)
    const { state } = await this.store.snapshot()
    const statusBefore = new Map(state.tickets.map((t) => [t.id, t.status]))
    const releaseTicket = state.tickets.find((t) => t.id === input.releaseTicketId)
    if (!releaseTicket) throw new ServiceError(`发版票不存在：${input.releaseTicketId}`, 404, 'release_ticket_not_found')
    // L-S6：发版票身份——只认票上的显式发版标记（由 workflow.kind === 'release' 的快照写入）。
    // 不能按「流程里有待发版 / 发布审批节点」推断：req-flow / software-dev-standard 都带这种节点。
    // S-10：发版票身份读时派生——按票冻结的 workflowId 查本机当前模板的 kind，票上的 releaseTicket 只是缓存。
    if (!isReleaseTicket(releaseTicket, state.workflows)) {
      throw new ServiceError(
        `票 #${releaseTicket.number} 不是发版票：它不是用发版流程（kind='release'）建出来的票。`,
        422,
        'release_ticket_not_release_flow',
      )
    }
    // M-S2：调用方必须是发版票所在项目的 main 会话，或绑定了该项目某张票的编排会话；不满足就整体拒绝，不写任何东西。
    const origin = input.actorSessionId
      ? this.callerOriginInState(state, releaseTicket.projectId, input.actorSessionId, 'release')
      : undefined
    // #72：发版票自身还没 done 就回写成员票（当前允许）——必须给出警告，不能悄悄写完。
    const warnings: string[] = []
    if (releaseTicket.status !== 'done') {
      warnings.push(`发版票 #${releaseTicket.number} 尚未 done（当前节点 ${releaseTicket.status}）：发版流程还没走完，请先完成正式环境验证并把发版票迁到 done，再回写成员票。`)
    }
    const attribution = input.actorSessionId
      ? { actorSessionId: input.actorSessionId, originLabel: origin }
      : {}

    const updated: Array<{ ticketId: string; number: number; moved: boolean; status: string; completionWritten: boolean; modeId?: string; unchanged?: true }> = []
    const failed: Array<{ ticketId: string; number?: number; code: string; message: string; parentTicketId?: string }> = []
    const cascaded: Array<{ ticketId: string; number: number; parentId: string; completionWritten: boolean }> = []
    const cascadedFailed: Array<{ ticketId: string; number: number; parentId: string; code: string; message: string }> = []
    for (const ticketId of ticketIds) {
      const { state: fresh } = await this.store.snapshot()
      const member = fresh.tickets.find((t) => t.id === ticketId)
      if (!member) {
        failed.push({ ticketId, code: 'ticket_not_found', message: '成员票不存在。' })
        continue
      }
      // #30 D35：成员传子任务 id → 拒绝（不自动映射到父任务，避免把不该本次发版的父任务写上发布记录）。
      if (member.parentId) {
        const parent = fresh.tickets.find((t) => t.id === member.parentId)
        failed.push({
          ticketId,
          number: member.number,
          code: 'subtask_release_via_parent',
          message: `子任务 #${member.number} 随父任务 #${parent?.number ?? member.parentId} 发版，请传父任务 id。`,
          parentTicketId: member.parentId,
        })
        continue
      }
      // 班车只收本项目的票：跨项目的成员票逐条失败，不写发布记录也不迁状态（#18 前端节点追加）。
      if (member.projectId !== releaseTicket.projectId) {
        const other = fresh.projects.find((p) => p.id === member.projectId)
        failed.push({
          ticketId,
          number: member.number,
          code: 'member_project_mismatch',
          message: `成员票 #${member.number} 属于项目「${other?.name ?? member.projectId}」，不是发版票所在项目；发版回写只处理发版票所在项目的票。`,
        })
        continue
      }
      if (member.archived) {
        failed.push({ ticketId, number: member.number, code: 'ticket_archived', message: '成员票已归档，不写发布记录。' })
        continue
      }
      const workflow = fresh.workflows.find((w) => w.templateId === member.workflowId)
      const modes = declaredCompletionModes(member, workflow)
      const explicit = input.modeId?.trim()
      // 显式指定的方式必须真的声明过；没指定就找「已上线」，没有就只写发布记录（不算失败）。
      const modeId = explicit || pickReleasedMode(modes)?.id
      if (explicit && !modes.some((mode) => mode.id === explicit)) {
        failed.push({
          ticketId,
          number: member.number,
          code: modes.length ? 'invalid_completion_mode' : 'completion_mode_not_declared',
          message: modes.length
            ? `完成方式 ${explicit} 不在成员票流程「${member.workflowId}」的声明里（可选：${modes.map((m) => `${m.id}=${m.name}`).join('、')}）。`
            : `成员票流程「${member.workflowId}」没有声明完成方式，不能指定 modeId=${explicit}；去掉 modeId 就只写发布记录。`,
        })
        continue
      }
      const releaseRecord: ReleaseRecordInput = { version, releaseTicketId: releaseTicket.id }
      const completion: CompletionInput | undefined = modeId
        ? { modeId, version, releaseTicketId: releaseTicket.id }
        : undefined
      if (completion) {
        const precheck = resolveCompletion(member, workflow, completion, {
          now: this.now(),
          releaseTicketExists: (id) => fresh.tickets.some((t) => t.id === id),
        })
        if (!precheck.ok) {
          failed.push({ ticketId, number: member.number, code: precheck.code, message: precheck.message })
          continue
        }
      }
      const reason = `发版回写：随发版票 #${releaseTicket.number} 上线（版本 ${version}）`
      try {
        if (member.status === 'done') {
          // #24 FR-9.1：done 成员票的发布记录 + 完成方式合并成一次 store.update（事务内重读 + 版本 + 解析）；
          // 任一校验失败整体不落盘、failed 记该票，别的票不受影响。
          // #24 FR-10.2：同版本 + 同发版票 / 同完成方式 → 幂等跳过（不改票、不 bump、不写活动）。
          let unchanged = false
          await this.store.update((draft) => {
            const current = draft.tickets.find((t) => t.id === ticketId)
            if (!current) throw new ServiceError('成员票不存在。', 404, 'ticket_not_found')
            if (current.archived) throw new ServiceError('成员票已归档，不写发布记录。', 422, 'ticket_archived')
            if (current.status !== 'done') {
              throw new ServiceError('成员票已被其它操作修改，请重试。', 409, 'version_conflict')
            }
            if (current.version !== member.version) {
              throw new ServiceError('成员票已被其它操作修改，请重试。', 409, 'version_conflict')
            }
            const wf = draft.workflows.find((w) => w.templateId === current.workflowId)
            const releaseCheck = resolveReleaseRecord(releaseRecord, {
              now: this.now(),
              releaseTicketExists: (id) => draft.tickets.some((t) => t.id === id),
            })
            if (!releaseCheck.ok) throw new ServiceError(releaseCheck.message, 422, releaseCheck.code)
            const completionCheck = completion
              ? resolveCompletion(current, wf, completion, {
                  now: this.now(),
                  releaseTicketExists: (id) => draft.tickets.some((t) => t.id === id),
                })
              : undefined
            if (completionCheck && !completionCheck.ok) {
              throw new ServiceError(completionCheck.message, 422, completionCheck.code)
            }
            const sameRelease = sameReleaseRecord(current.releaseRecord, releaseCheck.record)
            const sameCompletion = !completionCheck || sameCompletionRecord(current.completion, completionCheck.record)
            if (sameRelease && sameCompletion) {
              unchanged = true
              return
            }
            const next: Ticket = {
              ...current,
              ...(!sameRelease
                ? { releaseRecord: releaseCheck.record, releaseRecords: pushReleaseRecordHistory(current, releaseCheck.record) }
                : {}),
              ...(completionCheck && !sameCompletion ? { completion: completionCheck.record } : {}),
              version: current.version + 1,
              updatedAt: this.now(),
            }
            const index = draft.tickets.findIndex((t) => t.id === current.id)
            draft.tickets[index] = next
            const actorAttribution = attribution.actorSessionId ? { actorSessionId: attribution.actorSessionId } : {}
            if (!sameRelease) {
              const rt = releaseCheck.record.releaseTicketId
                ? draft.tickets.find((t) => t.id === releaseCheck.record.releaseTicketId)
                : undefined
              this.pushActivity(draft, {
                ticketId: current.id,
                type: 'comment',
                actor,
                text: `发布记录：版本 ${releaseCheck.record.version}${rt ? `（发版票 #${rt.number}）` : ''}；${reason}${originSuffix(attribution.originLabel)}`,
                ...actorAttribution,
              })
            }
            if (completionCheck && !sameCompletion) {
              const rt = completionCheck.record.releaseTicketId
                ? draft.tickets.find((t) => t.id === completionCheck.record.releaseTicketId)
                : undefined
              this.pushActivity(draft, {
                ticketId: current.id,
                type: 'comment',
                actor,
                text: `完成方式：${describeCompletion(completionCheck.record)}${rt ? `（发版票 #${rt.number}）` : ''}；${reason}${originSuffix(attribution.originLabel)}`,
                ...actorAttribution,
              })
            }
          })
          // #24 M-2：幂等 unchanged 也要补级联——上次级联失败（或新出现 done 子任务）时，重跑才能补齐子任务的发布记录。
          await this.cascadeReleaseToChildren({ parentId: ticketId, parentNumber: member.number, version, releaseTicketId: releaseTicket.id, modeId: explicit, actor, attribution, cascaded, cascadedFailed })
          updated.push({
            ticketId,
            number: member.number,
            moved: false,
            status: 'done',
            completionWritten: unchanged ? false : !!completion,
            ...(modeId ? { modeId } : {}),
            ...(unchanged ? { unchanged: true as const } : {}),
          })
          continue
        }
        if (!isAwaitingRelease(member)) {
          failed.push({
            ticketId,
            number: member.number,
            code: 'not_awaiting_release',
            message: `成员票当前在节点 ${member.status}，不是「待发版」节点，也不是 done；发版回写只迁待发版的票。`,
          })
          continue
        }
        const moved = await this.moveTicket({
          ticketId,
          to: 'done',
          actor,
          reason,
          skipRemaining: true,
          skipReason: reason,
          allowOpenRound: true,
          releaseRecord,
          ...(completion ? { completion } : {}),
          ...attribution,
          // #24 FR-9.2：用本轮预检快照的版本号做乐观锁，并发下已被移走的票不会写发布记录。
          expectedVersion: member.version,
        })
        await this.cascadeReleaseToChildren({ parentId: ticketId, parentNumber: member.number, version, releaseTicketId: releaseTicket.id, modeId: explicit, actor, attribution, cascaded, cascadedFailed })
        updated.push({
          ticketId,
          number: member.number,
          moved: true,
          status: moved.ticket.status,
          completionWritten: !!completion,
          ...(modeId ? { modeId } : {}),
        })
      } catch (error) {
        const code = error instanceof ServiceError ? error.code : 'release_writeback_failed'
        failed.push({
          ticketId,
          number: member.number,
          code,
          message: code === 'version_conflict'
            ? '成员票已被其它操作修改，请重试。'
            : error instanceof Error ? error.message : String(error),
        })
      }
    }

    const done = updated.map((item) => `#${item.number}`).join(' ')
    const skipped = failed.map((item) => (item.number ? `#${item.number}` : item.ticketId)).join(' ')
    const cascadedNote = cascaded.length ? `；级联子任务 ${cascaded.length} 张（${cascaded.map((item) => `#${item.number}`).join(' ')}）` : ''
    const cascadedFailedNote = cascadedFailed.length ? `；级联失败 ${cascadedFailed.length} 张（${cascadedFailed.map((item) => `#${item.number}`).join(' ')}）` : ''
    const unchangedCount = updated.filter((item) => item.unchanged === true).length
    const unchangedNote = unchangedCount ? `；其中 ${unchangedCount} 张已是相同版本，未重复写入` : ''
    await this.comment(
      releaseTicket.id,
      `发版回写：版本 ${version}；已处理 ${updated.length} 张${done ? `（${done}）` : ''}${unchangedNote}${cascadedNote}${cascadedFailedNote}${failed.length ? `；未处理 ${failed.length} 张（${skipped}）` : ''}${warnings.length ? `；⚠ ${warnings[0]}` : ''}`,      actor,
      input.actorSessionId,
      attribution,
    )
    // #102 · C：持久化回读提示（仅提示，不阻塞返回）。回读不一致时宿主重放本次 record_release。
    const persistTarget = updated.find((item) => item.unchanged !== true) ?? updated[0]
    const persistFromStatus = persistTarget ? statusBefore.get(persistTarget.ticketId) : undefined
    const persistCheck: PersistCheckHint | undefined = persistTarget
      ? {
          afterMs: PERSIST_CHECK_AFTER_MS,
          ticketId: persistTarget.ticketId,
          expectedStatus: persistTarget.status,
          ...(persistFromStatus !== undefined ? { fromStatus: persistFromStatus } : {}),
        }
      : undefined
    if (persistCheck) {
      const replayInput = { ...input }
      delete replayInput.actorSessionId
      this.schedulePersistCheck(persistCheck, () => this.recordReleaseCompletion(replayInput))
    }
    return {
      releaseTicketId: releaseTicket.id,
      releaseTicketNumber: releaseTicket.number,
      version,
      updated,
      failed,
      cascaded,
      ...(cascadedFailed.length ? { cascadedFailed } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(persistCheck ? { persistCheck } : {}),
    }
  }

  /** #30 发版级联：父任务拿到发布记录后，给全部未归档、done 的子任务写同版本发布记录（覆盖旧记录）+ comment 活动；声明了 released 的同时写完成方式。 */
  private async cascadeReleaseToChildren(input: {
    parentId: string
    parentNumber: number
    version: string
    releaseTicketId: string
    modeId?: string
    actor: string
    attribution: { actorSessionId?: string; originLabel?: string }
    cascaded: Array<{ ticketId: string; number: number; parentId: string; completionWritten: boolean }>
    cascadedFailed: Array<{ ticketId: string; number: number; parentId: string; code: string; message: string }>
  }): Promise<void> {
    const { state } = await this.store.snapshot()
    const children = unarchivedChildren(state.tickets, input.parentId).filter((child) => child.status === 'done')
    const releaseRecord: ReleaseRecordInput = { version: input.version, releaseTicketId: input.releaseTicketId }
    const reason = `发版回写：随父任务 #${input.parentNumber} 上线（版本 ${input.version}）`
    for (const child of children) {
      const workflow = state.workflows.find((w) => w.templateId === child.workflowId)
      const modes = declaredCompletionModes(child, workflow)
      const modeId = input.modeId || pickReleasedMode(modes)?.id
      const completion: CompletionInput | undefined = modeId && modes.some((mode) => mode.id === modeId)
        ? { modeId, version: input.version, releaseTicketId: input.releaseTicketId }
        : undefined
      try {
        const wroteRecord = await this.setTicketReleaseRecord({ ticketId: child.id, releaseRecord, actor: input.actor, reason, ...input.attribution })
        const wroteCompletion = completion
          ? await this.setTicketCompletion({ ticketId: child.id, completion, actor: input.actor, reason, ...input.attribution })
          : undefined
        // 幂等重跑：两步都跳过时不再追加 comment 活动（#24 FR-10.2）。
        if (wroteRecord.activity || wroteCompletion?.activity) {
          await this.comment(child.id, reason, input.actor, input.attribution.actorSessionId, input.attribution)
        }
        // R3-L4：以本轮是否真的写入完成方式为准（幂等跳过时 setTicketCompletion 不返回 activity），
        // 与 updated[].completionWritten 口径一致。
        input.cascaded.push({
          ticketId: child.id,
          number: child.number,
          parentId: input.parentId,
          completionWritten: !!wroteCompletion?.activity,
        })
      } catch (error) {
        const code = error instanceof ServiceError ? error.code : 'release_cascade_failed'
        const message = error instanceof Error ? error.message : String(error)
        input.cascadedFailed.push({ ticketId: child.id, number: child.number, parentId: input.parentId, code, message })
        console.warn(`[alflow-workbench] 发版级联子任务失败：#${child.number}：${message}`)
      }
    }
  }

  // ── #30 子任务统一交付：子任务收口 / 父任务集成 / 自动推进 / 存量迁移 ──

  /**
   * R1 子任务收口：质量门禁通过且后面只剩交付节点 → 宿主直接迁 done（跳过交付节点并留痕），不再单独验收 / 合并 / 待发版。
   * 幂等：已终态 / 非子任务直接返回。
   */
  async closeSubtask(ticketId: string, reason = '子任务交付收口：质量门禁通过，随父任务统一验收 / 合并 / 发版'): Promise<Ticket> {
    const { state } = await this.store.snapshot()
    const child = this.getTicket(state, ticketId)
    if (!child.parentId || isFinalStatus(child.status)) return child
    const parent = state.tickets.find((t) => t.id === child.parentId)
    const { ticket } = await this.moveTicket({
      ticketId,
      to: 'done',
      actor: 'host',
      skipRemaining: true,
      skipReason: `${reason}（父任务 #${parent?.number ?? child.parentId}）`,
      allowOpenRound: true,
      hostPolicy: { kind: 'subtask-close', bypass: ['remaining_steps', 'critical_node_not_skippable'] },
    })
    return ticket
  }

  /**
   * R2 集成：把父任务全部未归档、done、有分支的子任务分支逐仓库 `git merge --no-ff` 并入父任务分支（在父任务 worktree 内，幂等）。
   * - 本机没有父任务的仓库 / worktree（同步的第二台设备）或 git 执行失败 → deferred（deferredReason 写明「仓库 / worktree 不在本机」），
   *   不能当成「干净 / 分支不存在」报 integrated；循环中途 deferred 时本轮已并入 / 已跳过的子任务照常登记（N4）；
   * - 父任务 worktree 有已跟踪改动 → deferred（等提交 / 丢弃后重算）；
   * - 子分支已是父分支祖先 → skipped（已登记 merged[] 的不重复登记）；
   * - 冲突：abortOnConflict=false 时留置冲突（status=conflict，conflict.repositoryId 记所在仓库，等 concludeMerge 收尾），
   *   true 时 abort 并抛 integration_conflict；留置冲突所在仓库在本机 git 不可用时同样保持 conflict（N3）；
   * - 项目没有仓库 / 父任务没有 worktree（无代码交付）时视为已集成，带分支的 done 子任务记 skipped「父任务无代码交付（无 worktree / 仓库）」，
   *   integrationNeedsRun 才会收敛、worker 不再每 5 秒重算（N1）；
   * - 结果与现有记录一致时不写盘（不刷 updatedAt、不产生同步事件）。
   */
  async integrateChildren(
    parentId: string,
    options: { abortOnConflict?: boolean } = {},
  ): Promise<{ status: TicketIntegration['status']; ticket: Ticket }> {
    const abortOnConflict = options.abortOnConflict === true
    const { state } = await this.store.snapshot()
    const parent0 = this.getTicket(state, parentId)
    const project = state.projects.find((p) => p.id === parent0.projectId)
    const repos = project?.repoPath && parent0.worktree ? this.taskRepositories(state, parent0) : []
    const doneChildren = unarchivedChildren(state.tickets, parentId).filter((child) => child.status === 'done')
    const writeIntegration = async (patch: Partial<TicketIntegration> & Pick<TicketIntegration, 'status'>): Promise<Ticket> => {
      let ticket!: Ticket
      await this.store.update((s) => {
        const current = this.getTicket(s, parentId)
        current.integration = {
          merged: [],
          skipped: [],
          ...(current.integration ?? {}),
          ...patch,
          updatedAt: this.now(),
        }
        current.updatedAt = this.now()
        ticket = current
      })
      return ticket
    }
    /** 不写盘时也返回当前票（snapshot 是只读引用，不能把函数开头的陈旧对象交出去）。 */
    const latest = async (): Promise<Ticket> => this.getTicket((await this.store.snapshot()).state, parentId)
    // 登记项按「子任务 × 仓库 × commit」/「子任务 × 原因」比较：没有变化就不写盘。
    const sameMerged = (a: TicketIntegration['merged'], b: TicketIntegration['merged']): boolean =>
      a.length === b.length && a.every((m) => b.some((n) => n.ticketId === m.ticketId
        && (n.repositoryId ?? 'primary') === (m.repositoryId ?? 'primary') && n.commit === m.commit && n.at === m.at))
    const sameSkipped = (a: TicketIntegration['skipped'], b: TicketIntegration['skipped']): boolean =>
      a.length === b.length && a.every((s) => b.some((t) => t.ticketId === s.ticketId && t.reason === s.reason))
    const settledSame = (
      current: TicketIntegration | undefined,
      merged: TicketIntegration['merged'],
      skipped: TicketIntegration['skipped'],
      head: string,
    ): boolean => !!current && current.status === 'integrated' && !current.conflict && !current.deferredReason
      && sameMerged(current.merged, merged) && sameSkipped(current.skipped, skipped)
      && (!head || current.head === head)
    if (!repos.length) {
      // 无代码交付：带分支的 done 子任务没有父分支可并，如实记 skipped；全部登记过 → integrationNeedsRun 收敛为 false。
      const skipped: TicketIntegration['skipped'] = doneChildren
        .filter((child) => childHasBranch(child))
        .map((child) => ({ ticketId: child.id, number: child.number, reason: INTEGRATION_SKIP_NO_PARENT_REPO }))
      if (settledSame(parent0.integration, [], skipped, '')) return { status: 'integrated', ticket: await latest() }
      const ticket = await writeIntegration({ status: 'integrated', merged: [], skipped, conflict: undefined, deferredReason: undefined })
      return { status: 'integrated', ticket }
    }
    const defer = async (
      deferredReason: string,
      lists?: Pick<TicketIntegration, 'merged' | 'skipped'>,
    ): Promise<{ status: 'deferred'; ticket: Ticket }> => {
      const current = parent0.integration
      const unchanged = current?.status === 'deferred' && current.deferredReason === deferredReason
        && (!lists || (sameMerged(current.merged, lists.merged) && sameSkipped(current.skipped, lists.skipped)))
      if (unchanged) return { status: 'deferred', ticket: await latest() }
      const ticket = await writeIntegration({
        status: 'deferred',
        deferredReason,
        conflict: undefined,
        // N4：循环中途 deferred 时带上本轮已并入 / 已跳过的登记，下次不会把它们改记成「已在父分支」。
        ...(lists ? { merged: lists.merged, skipped: lists.skipped } : {}),
      })
      return { status: 'deferred', ticket }
    }
    // 上一轮留置的冲突还在等 concludeMerge：不重复 merge（除非调用方要求 abort 重来）。
    // 本机没有冲突所在的仓库时同样保持 conflict：登记的子分支 / 文件留给有仓库的设备收尾，不能被改写成 deferred / integrated。
    // #43 QA-2：merge 阶段一 abort 后登记的冲突（aborted=true）没有留置 merge，不能在这里被当成「等 concludeMerge」保持——
    // 本机有冲突所在仓库且没有进行中的 merge 时放行重新 merge 并留置；本机没有仓库（N3）/ 已经重新留置（有 MERGE_HEAD）时同样保持。
    if (parent0.integration?.status === 'conflict') {
      const conflictRepo = repos.find((repo) => repo.id === (parent0.integration?.conflict?.repositoryId ?? 'primary'))
      // N3：守卫看 git 是否可用，而不是目录在不在——linked worktree 的目录还在、主仓库（gitdir）不在本机时目录检查通过但 git 不可用，
      // 一旦落到下面的脏检查就会被改写成 deferred，登记的冲突就丢了。
      const usable = conflictRepo ? await runGit(conflictRepo.worktree.path, ['rev-parse', 'HEAD']).then(() => true).catch(() => false) : false
      const held = usable && !!conflictRepo && !!(await mergeHeadOf(conflictRepo.worktree.path))
      if (!abortOnConflict && (!usable || held || !parent0.integration.conflict?.aborted)) return { status: 'conflict', ticket: await latest() }
      // #43 低-1：留置冲突中（冲突仓库有 MERGE_HEAD）再调 alflow_merge（abortOnConflict=true）：不能落到脏检查——
      // 冲突文件会把它改写成 deferred，之后 concludeMerge 报 no_integration_conflict，用户解决后再合并还会被 merge --abort 丢掉解决。
      // 这里按留置冲突直接返回，登记与留置 merge 原样保留，等 concludeMerge 收尾。
      if (abortOnConflict && held) return { status: 'conflict', ticket: await latest() }
    }
    if (abortOnConflict) {
      // #43 低-1 恢复：旧版本已把登记覆盖成 deferred / 清掉，但父任务 worktree 仍留置着某个子分支的 merge（有 MERGE_HEAD）——
      // 同样不 abort，按 MERGE_HEAD 反查子任务恢复 conflict 登记，让 concludeMerge 能接上。
      for (const repo of repos) {
        const mergeHead = await mergeHeadOf(repo.worktree.path).catch(() => undefined)
        if (!mergeHead) continue
        let heldBranch: string | undefined
        let heldChild: Ticket | undefined
        for (const child of doneChildren) {
          const childWorktree = repo.primary ? child.worktree : child.repositoryWorktrees?.[repo.id]
          if (!childWorktree?.branch) continue
          const head = await runGit(repo.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${childWorktree.branch}`]).catch(() => '')
          if (head && head === mergeHead) {
            heldChild = child
            heldBranch = childWorktree.branch
            break
          }
        }
        if (!heldChild || !heldBranch) continue
        const files = conflictedFiles(await runGit(repo.worktree.path, ['status', '--porcelain', '-z']).catch(() => ''))
        const ticket = await writeIntegration({
          status: 'conflict',
          merged: (parent0.integration?.merged ?? []).map((m) => ({ ...m })),
          skipped: (parent0.integration?.skipped ?? []).map((s) => ({ ...s })),
          conflict: { ticketId: heldChild.id, number: heldChild.number, branch: heldBranch, files: files.slice(0, 50), at: this.now(), repositoryId: repo.id },
          deferredReason: undefined,
        })
        return { status: 'conflict', ticket }
      }
    }
    // 前置（M1）：父任务每个仓库的 worktree 必须在本机且 git 可用，已跟踪文件无改动（未跟踪文件如 setup 标记不影响）。
    for (const repo of repos) {
      let dirty: string
      try {
        dirty = await runGit(repo.worktree.path, ['status', '--porcelain', '--untracked-files=no'])
      } catch (error) {
        const reason = gitFailureLine(error)
        return defer(`仓库 / worktree 不在本机：${repoDisplayName(project, repo.id)} ${repo.worktree.path}（${reason}），子任务分支无法并入；在有仓库的设备上会自动继续`)
      }
      if (!dirty) continue
      const count = dirty.split('\n').filter(Boolean).length
      return defer(`父任务 worktree（${repo.primary ? '主仓库' : repo.name}）有 ${count} 个未提交文件，子任务分支无法并入；提交或丢弃后自动继续`)
    }

    // snapshot 是只读引用：登记项逐条复制后再改（下面改写 reason 不能动到 store 里的对象）。
    const merged: TicketIntegration['merged'] = (parent0.integration?.merged ?? []).map((m) => ({ ...m }))
    const skipped: TicketIntegration['skipped'] = (parent0.integration?.skipped ?? []).map((s) => ({ ...s }))
    for (const repo of repos) {
      // S3：合并信息里要写父分支名（传完整 ref 时 git 的默认主题会带 refs/heads/ 前缀，见下面的 merge）；只在真要并入时才查。
      let parentBranch: string | undefined
      for (const child of doneChildren) {
        const childWorktree = repo.primary ? child.worktree : child.repositoryWorktrees?.[repo.id]
        if (!childWorktree?.branch) continue
        let childHead: string
        try {
          childHead = await runGit(repo.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${childWorktree.branch}`])
        } catch (error) {
          // M1：ref 不存在是正常退出码；git 没能执行（仓库目录不在本机等）不能当成「分支不存在」。
          const spawn = gitSpawnFailure(error)
          if (spawn) {
            return defer(`仓库 / worktree 不在本机：${repoDisplayName(project, repo.id)} ${repo.repoPath}（${spawn}），无法读取子任务分支；在有仓库的设备上会自动继续`, { merged, skipped })
          }
          childHead = ''
        }
        const recorded = merged.some((m) => m.ticketId === child.id)
        const skippedEntry = skipped.find((s) => s.ticketId === child.id)
        if (!childHead) {
          if (!recorded && !skippedEntry) skipped.push({ ticketId: child.id, number: child.number, reason: `分支不存在：${childWorktree.branch}` })
          continue
        }
        const parentHead = await runGit(repo.worktree.path, ['rev-parse', 'HEAD'])
        const contained = await runGit(repo.repoPath, ['merge-base', '--is-ancestor', childHead, parentHead]).then(() => true).catch(() => false)
        if (contained) {
          // L6：已登记 merged[] 的子任务不再进 skipped[]（详情「已并入 N · M 个已在父分支」不双计）。
          if (recorded) continue
          if (skippedEntry) skippedEntry.reason = INTEGRATION_SKIP_CONTAINED
          else skipped.push({ ticketId: child.id, number: child.number, reason: INTEGRATION_SKIP_CONTAINED })
          continue
        }
        const repoSuffix = repo.primary ? '' : `（${repoDisplayName(project, repo.id)}）`
        try {
          parentBranch ??= (await runGit(repo.worktree.path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
          // S3：子分支传完整 ref（refs/heads/<分支>），与上面 rev-parse 的写法一致——裸分支名以 - 开头时会被 git 当成选项解析
          // （安全审查探针：update-ref 可建 refs/heads/-n，`git merge -n` 报 No remote for the current branch）。
          await runGitIdentified(repo.worktree.path, [
            'merge',
            '--no-ff',
            '--no-edit',
            '-m',
            `Merge branch '${childWorktree.branch}' into ${parentBranch || 'HEAD'}（集成子任务 #${child.number}）`,
            `refs/heads/${childWorktree.branch}`,
          ])
          const commit = await runGit(repo.worktree.path, ['rev-parse', 'HEAD'])
          const at = this.now()
          merged.push({ ticketId: child.id, number: child.number, branch: childWorktree.branch, commit, at, repositoryId: repo.id })
          // L6：并入成功后移除同一子任务的 skipped 记录（之前可能因分支不存在被跳过）。
          const staleSkip = skipped.findIndex((s) => s.ticketId === child.id)
          if (staleSkip >= 0) skipped.splice(staleSkip, 1)
          await this.store.update((s) => {
            this.pushActivity(s, {
              ticketId: parentId,
              type: 'merge',
              actor: 'host',
              text: `集成：并入子任务 #${child.number} 分支 ${childWorktree.branch}${repoSuffix} → ${commit.slice(0, 12)}`,
            })
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const files = conflictedFiles(await runGit(repo.worktree.path, ['status', '--porcelain', '-z']).catch(() => ''))
          // M2：冲突记录所在仓库，concludeMerge 按它定位对应仓库的 worktree 收尾。
          const conflict = { ticketId: child.id, number: child.number, branch: childWorktree.branch, files: files.slice(0, 50), at: this.now(), repositoryId: repo.id }
          if (abortOnConflict) {
            await runGit(repo.worktree.path, ['merge', '--abort']).catch(() => undefined)
            // #43 QA-2：abort 后仍登记 conflict（aborted=true）+ error 活动 + decision 工作项，并给出真实恢复路径：
            // 此时没有留置 merge，concludeMerge 会被 no_integration_conflict 拒绝；宿主下次自动推进会重新集成并留置，之后才能收尾。
            const ticket = await writeIntegration({ status: 'conflict', merged, skipped, conflict: { ...conflict, aborted: true }, deferredReason: undefined })
            await this.store.update((s) => {
              this.pushActivity(s, {
                ticketId: parentId,
                type: 'error',
                actor: 'host',
                text: `合并中止：子任务 #${child.number} 分支并入父任务分支冲突${repoSuffix}，本次合并已中止、主干不变${files.length ? `；冲突文件：${files.join(', ')}` : `；${message.slice(0, 300)}`}。冲突已登记，宿主会重新集成并留置；留置后在父任务${repoDisplayName(project, repo.id)} worktree 解决并用 alflow_commit_worktree(concludeMerge=true${repo.primary ? '' : `, repositoryId=${repo.id}`}) 收尾。`,
              })
            })
            await this.pushIntegrationDecision(parentId)
            throw new ServiceError(
              `子任务 #${child.number} 分支并入父任务分支冲突${repoSuffix}，本次合并中止、主干不变：${(files.length ? files.join(', ') : message).slice(0, 500)}。冲突已登记，宿主会重新集成并留置；留置后在父任务 worktree 解决并用 alflow_commit_worktree(concludeMerge=true${repo.primary ? '' : `, repositoryId=${repo.id}`}) 收尾。`,
              409,
              'integration_conflict',
            )
          }
          // 不 abort：保留冲突状态，等开发在父任务对应仓库的 worktree 改文件后用 concludeMerge 收尾。
          const ticket = await writeIntegration({ status: 'conflict', merged, skipped, conflict, deferredReason: undefined })
          await this.store.update((s) => {
            this.pushActivity(s, {
              ticketId: parentId,
              type: 'error',
              actor: 'host',
              text: `集成冲突：并入子任务 #${child.number} 分支 ${childWorktree.branch}${repoSuffix} 失败${files.length ? `；冲突文件：${files.join(', ')}` : `；${message.slice(0, 300)}`}。在父任务${repoDisplayName(project, repo.id)} worktree 解决后用 alflow_commit_worktree(concludeMerge=true${repo.primary ? '' : `, repositoryId=${repo.id}`}) 收尾。`,
            })
          })
          return { status: 'conflict', ticket }
        }
      }
    }
    const head = repos[0] ? await runGit(repos[0]!.worktree.path, ['rev-parse', 'HEAD']).catch(() => '') : ''
    // 与现有记录一致（没有新并入、HEAD 没动）→ 不写盘：worker 周期重算不会每 5 秒刷一次 updatedAt / 同步事件。
    if (settledSame(parent0.integration, merged, skipped, head)) return { status: 'integrated', ticket: await latest() }
    const ticket = await writeIntegration({ status: 'integrated', merged, skipped, conflict: undefined, deferredReason: undefined, ...(head ? { head } : {}) })
    // #130 审查 F6：子任务分支并入父任务使 HEAD 前进 → 立即对账，避免验收 gate 保留过期的 preview / 测试待办。
    await this.reconcileMessages().catch((error) =>
      console.warn(`[alflow-workbench] 集成后验收 gate 对账失败：#${parentId}：${error instanceof Error ? error.message : String(error)}`),
    )
    return { status: 'integrated', ticket }
  }

  /** 集成冲突 / 待集成 → decision 工作项（main 处理）；同一次冲突 / 同一节点只生成一条。 */
  private async pushIntegrationDecision(parentId: string): Promise<void> {
    const { state } = await this.store.snapshot()
    const parent = this.getTicket(state, parentId)
    const integration = parent.integration
    if (!integration || (integration.status !== 'conflict' && integration.status !== 'deferred')) return
    const conflict = integration.conflict
    const dedupeKey = `decision:${parent.id}:${parent.status}:integration:${integration.status}${conflict ? `:${conflict.at}` : ''}`
    // #43 低-3：同一父任务旧的 integration decision 项（上一轮 aborted / 旧留置 / deferred）文案已过期——推新项时一并结算，只剩一条活跃。
    const staleDecisions = (state.obligations ?? []).filter(
      (item) => item.ticketId === parent.id && item.kind === 'decision' && item.dedupeKey !== dedupeKey
        && isActiveObligation(item) && item.dedupeKey.startsWith(`decision:${parent.id}:${parent.status}:integration:`),
    )
    // 已有活跃（pending / leased / waiting_user）的同键决策项就不再写盘，worker 周期重算不会每 5 秒落一次盘。
    if (!staleDecisions.length && (state.obligations ?? []).some((item) => item.dedupeKey === dedupeKey && isActiveObligation(item))) return
    const project = state.projects.find((p) => p.id === parent.projectId)
    const reason = integration.status === 'conflict' && conflict
      ? integrationConflictReason(project, conflict)
      : integration.deferredReason || '父任务 worktree 有未提交改动，子任务分支无法并入；提交或丢弃后自动继续'
    await this.store.update((s) => {
      const now = this.now()
      for (const stale of staleDecisions) {
        const index = (s.obligations ?? []).findIndex((item) => item.id === stale.id)
        if (index < 0) continue
        const rest = s.obligations![index]!
        s.obligations![index] = { ...rest, state: 'done', completedAt: now, updatedAt: now, closedReason: 'superseded' }
      }
      pushWorkObligation(s, {
        ticket: this.getTicket(s, parentId),
        kind: 'decision',
        nodeId: parent.status,
        dedupeKey,
        reason,
        now: this.now(),
      })
    })
  }

  /**
   * R3 父任务自动推进（幂等）：未归档子任务 ≥1 且全部终态 → 集成（R2）→ 目标节点（质量验收优先，D32）。
   * 兜底路径（流程没有质量验收节点、直接进用户验收）才预部署集成预览，并用 §3.5 的集成记录满足门禁。
   * 条件不满足只返回原因，不改状态。
   */
  async advanceParentIfReady(
    parentId: string,
    options: { source?: string } = {},
  ): Promise<{ ok: boolean; reason?: string; target?: string; ticket: Ticket }> {
    void options
    const { state } = await this.store.snapshot()
    const parent = this.getTicket(state, parentId)
    const children = unarchivedChildren(state.tickets, parentId)
    const nope = (reason: string, ticket: Ticket = parent, target?: string) => ({ ok: false as const, reason, ticket, ...(target ? { target } : {}) })
    if (parent.archived || isFinalStatus(parent.status)) return nope('parent_finished')
    // #43 R6-1：父任务在别的设备上执行 → 本机（可能有陈旧 worktree 副本）不集成、不推进、不写工作项。
    const localDeviceId = await this.resolveLocalDeviceId()
    if (localDeviceId && parent.executionDeviceId && parent.executionDeviceId !== localDeviceId) return nope('not_execution_device')
    // 已在交付阶段（用户验收 / 合并 / 待发版…）就不动，只刷新进度。
    if (parentInDelivery(parent)) return nope('parent_in_delivery')
    if (!children.length) return nope('no_children')
    if (!allChildrenFinal(children)) return nope('children_not_finished')
    const target = pickParentAdvanceTarget(parent)
    if (!target) {
      const dedupeKey = `decision:${parent.id}:${parent.status}:no-delivery-target`
      if ((state.obligations ?? []).some((item) => item.dedupeKey === dedupeKey && isActiveObligation(item))) return nope('no_target')
      await this.store.update((s) => {
        const current = this.getTicket(s, parentId)
        pushWorkObligation(s, {
          ticket: current,
          kind: 'decision',
          nodeId: current.status,
          dedupeKey,
          reason: '子任务已全部完成，但父任务流程没有质量验收 / 用户验收 / 合并节点，请手工流转',
          now: this.now(),
        })
      })
      return nope('no_target')
    }
    if (parent.status === target) {
      // L5：父任务已停在目标节点（如先到了质量验收、子任务晚完成）仍要把晚完成的子分支并进来（幂等），
      // 否则 QA / 验收测的是旧 HEAD、直到合并阶段一才补并入 → 验收过期。HEAD 变化后预览 / 验收按既有规则自然过期。
      if (!integrationNeedsRun(parent, children)) return nope('already_at_target', parent, target)
      const late = await this.integrateChildren(parentId)
      if (late.status !== 'integrated') {
        await this.pushIntegrationDecision(parentId)
        return nope(late.status === 'conflict' ? 'integration_conflict' : 'integration_deferred', late.ticket, target)
      }
      return nope('already_at_target', late.ticket, target)
    }
    const integration = await this.integrateChildren(parentId)
    if (integration.status !== 'integrated') {
      await this.pushIntegrationDecision(parentId)
      return nope(integration.status === 'conflict' ? 'integration_conflict' : 'integration_deferred', integration.ticket, target)
    }
    const targetStep = findStep(parent.workflowSteps, target)
    const progress = `${children.filter((child) => child.status === 'done').length}/${children.length}`
    const targetLabel = targetStep?.title || targetStep?.name || target
    // 兜底路径（目标 = 用户验收）：预览 = 集成后的父分支 HEAD，用户只验收这一次；排队 / 开通中由 worker 的 settleParentDelivery 重试。
    if (isUserAcceptanceStep(targetStep)) {
      // M3：预览失败后按 previewRetryAt 退避，免得 worker 每 5 秒重建一次（含构建命令）；预览已就绪（env_ready / 人工 alflow_deploy_preview）不受限。
      if (await this.parentPreviewBackoff(integration.ticket)) return nope('preview_backoff', integration.ticket, target)
      const preview = await this.ensureParentPreview(integration.ticket)
      if (preview === 'waiting') {
        await this.setWaitReason(parentId, 'waiting_env', '等待父任务集成预览就绪', 'host')
        return nope('waiting_env', integration.ticket, target)
      }
      if (preview === 'failed') {
        await this.deferParentPreviewRetry(parentId)
        // N2：开通失败（env.status=failed）与构建失败分开说——前者的 waiting_env 不会被环境巡检清掉，靠退避到期后宿主自动重试
        // 或修复环境后人工 alflow_deploy_preview；两种情况 5 分钟自动重试都会发生（settleParentDelivery 对到期票放行）。
        const envFailed = this.getTicket((await this.store.snapshot()).state, parentId).env?.status === 'failed'
        await this.notifyResultMissing(parentId, parent.status, undefined, {
          reason: 'decision_required',
          detail: envFailed
            ? `子任务全部完成，但父任务集成预览环境开通失败；修复环境后可 alflow_deploy_preview 立即重试，否则宿主每 ${PARENT_PREVIEW_RETRY_MINUTES} 分钟自动重试`
            : `子任务全部完成，但父任务集成预览部署失败；修复后可 alflow_deploy_preview 立即重试，否则 ${PARENT_PREVIEW_RETRY_MINUTES} 分钟后自动重试`,
          reopenRead: true,
        })
        return nope('preview_failed', integration.ticket, target)
      }
      if (integration.ticket.integration?.previewRetryAt) await this.clearParentPreviewRetry(parentId)
    }
    const { ticket } = await this.moveTicket({
      ticketId: parentId,
      to: target,
      actor: 'host',
      allowOpenRound: true,
      reason: `子任务全部完成（${progress}），自动进入「${targetLabel}」`,
      hostPolicy: {
        kind: 'parent-advance',
        bypass: ['no_edge', 'blocked_recovery_only', 'critical_node_not_completed', 'critical_node_verdict_missing'],
      },
    })
    if (isUserAcceptanceStep(targetStep)) {
      await this.notifyResultMissing(ticket.id, ticket.status, undefined, {
        reason: 'decision_required',
        detail: `任务已进入「${targetLabel}」：集成自 ${children.length} 个子任务（${progress} 完成），等待你确认`,
      })
    }
    return { ok: true, target, ticket }
  }

  /**
   * 兜底路径的集成预览：ready（已就绪 / 复用）/ waiting（排队 / 开通中）/ skipped（没有环境模板或 worktree，交给用户自行部署）/
   * failed（构建失败，deployPreview 已写 error 活动）。
   */
  private async ensureParentPreview(parent: Ticket): Promise<'ready' | 'waiting' | 'skipped' | 'failed'> {
    const { state } = await this.store.snapshot()
    const project = state.projects.find((p) => p.id === parent.projectId)
    const template = this.envTemplateFor(parent, project)
    // #42 A2：声明无验收预览的父任务同样不走集成预览（本来也没有资源可申请）。
    if (!parent.worktree || !template || envTemplateIsNoPreview(template)) return 'skipped'
    try {
      const preview = await this.deployPreview(parent.id, { actor: 'host' })
      if (preview.waiting) return 'waiting'
      if (preview.run && preview.run.status !== 'ready') return preview.run.status === 'failed' ? 'failed' : 'waiting'
      return 'ready'
    } catch (error) {
      const code = error instanceof ServiceError ? error.code : ''
      if (code === 'env_template_missing' || code === 'worktree_missing') return 'skipped'
      throw error
    }
  }

  /**
   * M3：兜底路径预览失败后的退避是否仍在生效。预览已经就绪（env_ready / 人工 alflow_deploy_preview 成功）时不受限——
   * deployPreview 会直接复用现成预览，不会重新构建。
   */
  private async parentPreviewBackoff(parent: Ticket): Promise<boolean> {
    const retryAt = parent.integration?.previewRetryAt
    if (!retryAt || retryAt <= this.now()) return false
    const head = parent.worktree ? await runGit(parent.worktree.path, ['rev-parse', 'HEAD']).catch(() => '') : ''
    const ready = !!head && parent.env?.status === 'active' && parent.env.preview?.commit === head
    return !ready
  }

  /** M3：预览失败（构建失败 / 环境开通失败）→ 记 previewRetryAt（5 分钟后）+ waiting_env；worker 到期前不再重建预览。 */
  private async deferParentPreviewRetry(parentId: string): Promise<void> {
    await this.store.update((s) => {
      const current = this.getTicket(s, parentId)
      // 只在已有集成记录（刚跑完 R2）时记退避时间；没有记录说明不是本路径，不动。
      if (!current.integration) return
      current.integration.previewRetryAt = this.now() + PARENT_PREVIEW_RETRY_MS
      current.integration.updatedAt = this.now()
      current.updatedAt = this.now()
    })
    await this.setWaitReason(
      parentId,
      'waiting_env',
      `父任务集成预览未能就绪，${PARENT_PREVIEW_RETRY_MINUTES} 分钟后自动重试；修复后可 alflow_deploy_preview 立即重试`,
      'host',
      { dedupeExisting: true },
    )
  }

  private async clearParentPreviewRetry(parentId: string): Promise<void> {
    await this.store.update((s) => {
      const current = this.getTicket(s, parentId)
      if (!current.integration?.previewRetryAt) return
      current.integration.previewRetryAt = undefined
      current.integration.updatedAt = this.now()
      current.updatedAt = this.now()
    })
  }

  /**
   * worker 周期重算：找出「子任务全部终态、父任务还没推进（或已停在目标节点但集成尚未覆盖晚完成的子任务）」的父任务逐个尝试
   * 自动推进（幂等；集成冲突等 concludeMerge、环境等待等 env_ready、预览失败等退避到期后再试）。返回本次评估 / 推进数量。
   * 无需重算的跳过（本机没有仓库 / worktree 脏而 deferred、已到目标节点且集成已覆盖、预览退避期内）不计入本次限额：
   * 否则一张这样的父票会一直占着 limit=1，把排在后面的其它父任务挤掉。
   */
  async settleParentDelivery(options: { limit?: number; localDeviceId?: string } = {}): Promise<{ evaluated: number; advanced: number }> {
    const { state } = await this.store.snapshot()
    const limit = Math.max(1, options.limit ?? 2)
    let evaluated = 0
    let advanced = 0
    for (const parent of state.tickets) {
      if (evaluated >= limit) break
      if (parent.archived || isFinalStatus(parent.status)) continue
      if (options.localDeviceId && parent.executionDeviceId && parent.executionDeviceId !== options.localDeviceId) continue
      if (parentInDelivery(parent)) {
        // #43 QA-2：alflow_merge 阶段一冲突 abort 只发生在交付节点（合并），登记的 aborted 冲突没有留置 merge、无法 concludeMerge——
        // 这里重新集成并留置（仓库不可用 / 已留置时 integrateChildren 保持登记），不计入限额（无变化时不写盘）。
        if (parent.integration?.status === 'conflict' && parent.integration.conflict?.aborted) {
          const reintegrated = await this.integrateChildren(parent.id).catch((error) => {
            console.warn(`[alflow-workbench] 重新集成中止的合并冲突失败：#${parent.number}：${error instanceof Error ? error.message : String(error)}`)
            return undefined
          })
          // #43 低-3：重新留置 / 推迟后刷新 decision 项（结算文案过期的 aborted 项）；仍是 aborted（仓库不可用 / 已留置）时不写盘。
          if (reintegrated && reintegrated.status !== 'integrated' && !reintegrated.ticket.integration?.conflict?.aborted) {
            await this.pushIntegrationDecision(parent.id)
          }
        }
        continue
      }
      const children = unarchivedChildren(state.tickets, parent.id)
      if (!children.length || !allChildrenFinal(children)) continue
      // 留置冲突等 concludeMerge，跳过；aborted 冲突（无留置 merge）放行重新集成并留置。
      if (parent.integration?.status === 'conflict' && !parent.integration.conflict?.aborted) continue
      const retryAt = parent.integration?.previewRetryAt ?? 0
      const envActive = parent.env?.status === 'active'
      // M3：兜底路径预览失败后的退避期内不评估；预览已就绪（人工 alflow_deploy_preview / env_ready）时立即重试。
      if (retryAt > this.now() && !envActive) continue
      // 等环境（排队 / 开通中）：等 env_ready 再评估。N2：预览失败记的退避已到期 → 放行重试，不受 waiting_env 限制——
      // 环境开通失败（env.status=failed）时巡检按既有设计不清 waiting_env，否则 5 分钟自动重试永远不触发。
      if (parent.waitReason === 'waiting_env' && !envActive && !retryAt) continue
      const target = pickParentAdvanceTarget(parent)
      if (!target) continue
      // L5：父任务已在目标节点但集成还没覆盖全部带分支的 done 子任务（子任务晚完成）→ 仍评估一次把子分支并进来；已集成的不重复评估。
      if (parent.status === target && !integrationNeedsRun(parent, children)) continue
      try {
        const result = await this.advanceParentIfReady(parent.id, { source: 'worker' })
        if (!SETTLE_UNCOUNTED.has(result.reason ?? '')) evaluated++
        if (result.ok) advanced++
      } catch (error) {
        evaluated++
        console.warn(`[alflow-workbench] 父任务自动推进失败：#${parent.number} → ${target}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { evaluated, advanced }
  }

  /**
   * R9 存量迁移（启动时、幂等）：停在交付节点的非终态子任务转 done；有合并记录的保留 mergedRev 并如实写明已合入 main。
   * 迁移后对每个父任务执行一次 R3 评估（按 executionDeviceId 过滤到本机，与 settleParentDelivery 一致：其它执行环境不替执行设备集成 / 推进）。
   */
  async migrateSubtaskDelivery(options: { localDeviceId?: string } = {}): Promise<{ converted: number; parentsEvaluated: number }> {
    const { state } = await this.store.snapshot()
    const targets = state.tickets.filter(
      (t) => t.parentId && !t.archived && !isFinalStatus(t.status) && isDeliveryNode(t, t.status),
    )
    let converted = 0
    const convertedNumbers: number[] = []
    const parentIds = new Set<string>()
    for (const child of targets) {
      const parent = state.tickets.find((t) => t.id === child.parentId)
      const parentLabel = `父任务 #${parent?.number ?? child.parentId}`
      const reason = child.mergedRev
        ? `存量转换：已合入 main（${child.mergedRev.slice(0, 8)}），随${parentLabel}统一发版`
        : `存量转换：子任务交付收口，随${parentLabel}验收 / 合并 / 发版`
      try {
        await this.closeSubtask(child.id, reason)
        converted++
        convertedNumbers.push(child.number)
        parentIds.add(child.parentId!)
      } catch (error) {
        console.warn(`[alflow-workbench] 子任务存量转换失败：#${child.number}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    for (const parentId of parentIds) {
      // M1：父任务在别的设备上执行时不由本机推进（本机多半没有它的仓库 / worktree，集成会 deferred）。
      const parent = state.tickets.find((t) => t.id === parentId)
      if (options.localDeviceId && parent?.executionDeviceId && parent.executionDeviceId !== options.localDeviceId) {
        parentIds.delete(parentId)
        continue
      }
      try {
        await this.advanceParentIfReady(parentId, { source: 'migration' })
      } catch (error) {
        console.warn(`[alflow-workbench] 存量转换后父任务自动推进失败：${parentId}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (converted) {
      const byProject = new Map<string, number[]>()
      for (const child of targets) {
        if (!convertedNumbers.includes(child.number)) continue
        const list = byProject.get(child.projectId)
        if (list) list.push(child.number)
        else byProject.set(child.projectId, [child.number])
      }
      await this.store.update((s) => {
        for (const [projectId, numbers] of byProject) {
          this.pushActivity(s, {
            projectId,
            type: 'comment',
            actor: 'host',
            text: `子任务统一交付存量转换：${numbers.length} 张停在交付节点的子任务转为 done（#${numbers.join(' #')}），随父任务统一验收 / 合并 / 发版`,
          })
        }
      })
    }
    return { converted, parentsEvaluated: parentIds.size }
  }

  /**
   * F4 / D34 集成冲突收尾：开发在父任务**冲突所在仓库**的 worktree 改好文件后调用。校验本票 integration.status==='conflict'、
   * 调用方给的 repositoryId 与登记一致、该仓库 worktree 的 MERGE_HEAD 指向登记的子分支、冲突文件里没有残留冲突标记 →
   * 暂存全部改动（沿用常规提交的密钥 / 嵌套仓库 gitlink 守卫）并提交（沿用 merge 默认信息）→ 记 merged[] → 继续集成剩余子分支 → 重算自动推进。
   */
  private async concludeIntegrationMerge(
    ticketId: string,
    message: string,
    requestedRepositoryId?: string,
  ): Promise<{ commit: string; branch: string; files: number; repositoryId: string; repositoryLabel: string }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const integration = ticket.integration
    const conflict = integration?.conflict
    if (integration?.status !== 'conflict' || !conflict) {
      throw new ServiceError('本票没有待收尾的集成冲突（integration.status 不是 conflict）；普通提交不要传 concludeMerge。', 422, 'no_integration_conflict')
    }
    // M2：按登记的仓库定位 worktree（旧记录没有 repositoryId → 主仓库）；调用方显式指定了别的仓库 → 拒绝。
    const repositoryId = conflict.repositoryId ?? 'primary'
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const worktree = repositoryId === 'primary' ? ticket.worktree : ticket.repositoryWorktrees?.[repositoryId]
    const repositoryLabel = repoDisplayName(project, repositoryId)
    if (requestedRepositoryId && requestedRepositoryId !== repositoryId) {
      throw new ServiceError(
        `集成冲突登记在${repositoryLabel}，不能按仓库 ${requestedRepositoryId} 收尾；${repositoryId === 'primary' ? '不要传 repositoryId' : `请传 repositoryId=${repositoryId}`}。`,
        409,
        'integration_conclude_repo_mismatch',
      )
    }
    if (!worktree?.path) {
      throw new ServiceError(`${repositoryLabel}还没有任务 worktree，不能收尾集成冲突；先 alflow_prepare_worktree。`, 422, 'no_worktree')
    }
    const cwd = worktree.path
    const mergeHead = (await mergeHeadOf(cwd)) ?? ''
    const conflictHead = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${conflict.branch}`]).catch(() => '')
    if (!mergeHead || !conflictHead || mergeHead !== conflictHead) {
      // #43 QA-2：merge 阶段一 abort 登记的冲突（aborted）没有留置 merge——说清楚要等宿主重新集成并留置，而不是笼统的「重新集成」。
      const abortedHint = conflict.aborted
        ? `上次合并已中止、主干不变，还没有留置的 merge；宿主下次自动推进会重新集成并留置，之后再收尾。`
        : '请先在父任务上重新集成。'
      throw new ServiceError(
        `${repositoryLabel} worktree 没有指向子任务 #${conflict.number} 分支（${conflict.branch}）的进行中 merge，不能按收尾提交；${abortedHint}`,
        409,
        'integration_merge_head_mismatch',
      )
    }
    // 子代理在沙箱里无法 git add，这里由宿主暂存；再检查冲突文件没有残留冲突标记（防止把冲突标记提交进父分支）。
    const changes = parseStatusZ(await runGit(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']))
    const secrets = changes.filter((entry) => isSecretPath(entry.path) && entry.status !== 'D')
    if (secrets.length) {
      throw new CommitWorktreeError(
        `改动里含疑似密钥 / 凭据文件（${secrets.map((entry) => entry.path).slice(0, 5).join('、')}），不会提交；请先移出 worktree。`,
        'secret_file_requires_explicit_path',
        422,
      )
    }
    const CONFLICT_MARKER = /^(?:<{7}|>{7}|\|{7})(?:\s|$)/m
    // 安全审查 S1：登记的冲突文件先收敛到 worktree 内（越界 / 空路径直接拒绝）；内容读不到时不再当作「没有标记」——
    // 之前 conflictedFiles 解析非 -z 的 status，中文 / 特殊字符文件名被 C 引号 + 八进制转义，按转义名读不到文件，
    // `.catch(() => '')` 就让带 <<<<<<< 的内容被 add -A 提交进父分支。现在只有「已登记删除」的路径（没有内容可提交）才跳过。
    const deleted = new Set(changes.filter((entry) => entry.status === 'D').map((entry) => entry.path))
    const withMarkers: string[] = []
    for (const file of normalizeWorktreePaths(cwd, conflict.files)) {
      // #43 S1-R1 读取侧：先 lstat（不跟随符号链接）——目录 / 符号链接 / FIFO 等非常规文件没有可检查的文本内容，按「仍有标记」拒绝（fail closed）；
      // 已登记删除（git rm）的路径没有内容可提交，放行。
      const info = await lstat(join(cwd, file)).then((value) => value, () => undefined)
      if (!info) {
        if (!deleted.has(file)) withMarkers.push(file)
        continue
      }
      if (!info.isFile()) {
        if (!deleted.has(file)) withMarkers.push(`${file}（非常规文件，未检查）`)
        continue
      }
      // 常规文件：用句柄取 size 并只读前 1 MiB + 1 字节；超过上限视为无法完整检查，同样拒绝（fail closed）。
      const handle = await open(join(cwd, file), 'r').then((value) => value, () => undefined)
      if (!handle) {
        if (!deleted.has(file)) withMarkers.push(file)
        continue
      }
      let text: string | undefined
      try {
        const size = (await handle.stat()).size
        if (size > CONFLICT_FILE_READ_LIMIT) {
          if (!deleted.has(file)) withMarkers.push(`${file}（超过 1 MiB，未检查）`)
          continue
        }
        const buffer = Buffer.alloc(Math.min(size, CONFLICT_FILE_READ_LIMIT) + 1)
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        text = bytesRead > CONFLICT_FILE_READ_LIMIT ? undefined : buffer.subarray(0, bytesRead).toString('utf8')
      } finally {
        await handle.close()
      }
      if (text === undefined) {
        if (!deleted.has(file)) withMarkers.push(`${file}（超过 1 MiB，未检查）`)
        continue
      }
      if (CONFLICT_MARKER.test(text)) withMarkers.push(file)
    }
    if (withMarkers.length) {
      throw new ServiceError(`这些冲突文件还留有冲突标记（或读不到内容），不能收尾：${withMarkers.join('、')}`, 422, 'conflict_markers_remaining')
    }
    await runGitIdentified(cwd, ['add', '-A'])
    // L4：与常规提交同一道守卫——add -A 把未忽略的嵌套 Git 仓库按 gitlink（160000）卷进来时拒绝并移出暂存区。
    const gitlinks = await addedGitlinks(cwd)
    if (gitlinks.length) {
      await runGit(cwd, ['reset', '-q', '--', ...gitlinks]).catch(() => undefined)
      throw nestedRepoGitlinkError(gitlinks)
    }
    const unmerged = await runGit(cwd, ['ls-files', '-u'])
    if (unmerged) throw new ServiceError('暂存后仍有未合并路径，不能收尾集成 merge。', 422, 'unmerged_paths_remaining')
    const staged = parseNameStatusZ(await runGit(cwd, ['diff', '--cached', '--name-status', '-z']))
    const parentBranch = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])) || worktree.branch
    // S5：收尾信息同样受 2000 字上限（与常规提交一致），超长截断而不是让任意长文本进入 git log。
    const commitMessage = (
      message.trim() || `Merge branch '${conflict.branch}' into ${parentBranch}（集成子任务 #${conflict.number}，解决冲突）`
    ).slice(0, 2000)
    await runGitIdentified(cwd, ['commit', '-q', '-m', commitMessage])
    const commit = (await runGit(cwd, ['rev-parse', 'HEAD'])).trim()
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      const at = this.now()
      current.integration = {
        ...(current.integration ?? { merged: [], skipped: [] }),
        status: 'integrated',
        merged: [...(current.integration?.merged ?? []), { ticketId: conflict.ticketId, number: conflict.number, branch: conflict.branch, commit, at, repositoryId }],
        conflict: undefined,
        deferredReason: undefined,
        head: commit,
        updatedAt: at,
      }
      current.updatedAt = at
      this.pushActivity(s, {
        ticketId,
        type: 'merge',
        actor: 'host',
        text: `集成冲突收尾：子任务 #${conflict.number} 分支 ${conflict.branch} 并入${repositoryLabel} ${parentBranch} ${commit.slice(0, 12)}（${staged.length} 个文件）`,
      })
    })
    // 继续集成剩余子分支，再重算自动推进。
    const rest = await this.integrateChildren(ticketId)
    if (rest.status !== 'integrated') {
      await this.pushIntegrationDecision(ticketId)
    } else {
      await this.advanceParentIfReady(ticketId, { source: 'conclude-merge' }).catch((error) =>
        console.warn(`[alflow-workbench] 收尾后自动推进失败：${error instanceof Error ? error.message : String(error)}`),
      )
    }
    return { commit, branch: parentBranch, files: staged.length, repositoryId, repositoryLabel }
  }

  /** 非 gate pass 自动流转后的兼容展示标记；真实派发由宿主持久工作项执行。 */
  async markAutoAdvanced(
    ticketId: string,
    input: { fromNodeId: string; toNodeId: string; at: number; deadlineAt: number },
  ): Promise<Ticket> {
    let ticket: Ticket | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.status !== input.toNodeId) return
      current.autoAdvance = { ...input }
      current.updatedAt = input.at
      ticket = current
    })
    if (!ticket) throw new ServiceError(`任务已不在节点 ${input.toNodeId}，不能标记自动推进。`, 409, 'auto_advance_target_changed')
    return ticket
  }

  /**
   * 用户请求重新派发：只把当前轮标成已取代，并由 server 层通知 main。
   * 使用什么执行模式由 main 根据当前上下文决定，这里不替 Agent 固定模式。
   */
  async redispatchNode(ticketId: string, nodeId: string, actor = 'user'): Promise<{ ticket: Ticket; activity: Activity }> {
    let ticket!: Ticket
    let activity!: Activity
    let interrupted: { sessionId: string; nodeId: string; round: number } | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能重新派发。', 422, 'ticket_archived')
      if (current.status !== nodeId) {
        throw new ServiceError(`任务当前在节点「${current.status}」，不是「${nodeId}」；请刷新后重试。`, 409, 'node_changed')
      }
      const ref = current.nodeSessions?.[nodeId]
      if (ref && !ref.supersededAt) {
        if (ref.sessionId && !ref.finishedAt) interrupted = { sessionId: ref.sessionId, nodeId, round: ref.round }
        markRoundSuperseded(ref, this.now())
        ref.summary = ref.summary
          ? `${ref.summary}\n\n[用户操作] 当前轮已被取代，等待 main 选择执行模式后重新派发。`
          : '用户要求重新派发；等待 main 选择执行模式'
      }
      current.waitReason = undefined
      current.updatedAt = this.now()
      ticket = current
      activity = this.pushActivity(state, {
        ticketId,
        type: 'mode',
        actor,
        text: `用户要求重新派发：节点「${nodeId}」当前轮已取代；由 main 根据上下文选择执行模式后重新派发`,
      })
    })
    if (interrupted) await this.interruptSupersededSessions([interrupted], ticketId)
    return { ticket, activity }
  }

  /**
   * 用户显式请求派发当前节点：只落「待派发」标记和活动，不在这里建子代理。
   * server 层会把这个动作转换成一条给 main 的结构化指令；相比让用户自己去会话里催，
   * 至少动作、节点、票号和上下文都是确定的。
   */
  async requestDispatch(ticketId: string, nodeId: string, actor = 'user'): Promise<{ ticket: Ticket; activity: Activity }> {
    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能派发。', 422, 'ticket_archived')
      if (current.status !== nodeId) {
        throw new ServiceError(`任务当前在节点「${current.status}」，不是「${nodeId}」；请刷新后重试。`, 409, 'node_changed')
      }
      const ref = current.nodeSessions?.[nodeId]
      if (ref && !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt) {
        throw new ServiceError(`节点「${nodeId}」已有子代理在跑，不能重复请求派发。`, 409, 'node_already_running')
      }
      current.waitReason = 'no_agent'
      current.updatedAt = this.now()
      ticket = current
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor,
        text: `用户请求派发节点「${nodeId}」：当前节点还没有子代理轮次`,
      })
      const visit = lastVisitStartedAt(state, current, nodeId)
      pushWorkObligation(state, {
        ticket: current,
        kind: 'dispatch',
        nodeId,
        dedupeKey: `dispatch:${current.id}:${nodeId}:${visit}`,
        reason: `用户请求派发节点「${nodeId}」`,
        ...(current.sessionId ? { orchestratorSessionId: current.sessionId } : {}),
        now: this.now(),
      })
    })
    return { ticket, activity }
  }

  /** 用户在交付状态里点「打包部署」：只做校验 + 记活动，真正的打包/安装由 main 会话执行。 */
  async requestDeploy(ticketId: string, targetId: string, actor = 'user'): Promise<{ ticket: Ticket; target: DeliveryTarget; activity: Activity }> {
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    if (ticket0.archived) throw new ServiceError('任务已归档，不能请求部署。', 422, 'ticket_archived')
    const project = state.projects.find((p) => p.id === ticket0.projectId)
    const config = project?.delivery
    let found: DeliveryTarget | undefined
    if (targetId.startsWith('device:')) {
      const device = (await this.listDevices()).find((d) => d.id === targetId.slice('device:'.length))
      if (!device) throw new ServiceError('设备不存在，请刷新后重试。', 404, 'device_not_found')
      found = config ? this.deviceDeliveryTarget(device, config) : undefined
      if (!found) throw new ServiceError('这台设备没有配置包名 / 产物，无法部署。', 422, 'device_target_invalid')
    } else {
      found = config?.targets.find((t) => t.id === targetId)
    }
    if (!found) throw new ServiceError('交付目标不存在，请刷新后重试。', 404, 'delivery_target_not_found')
    if (found.kind !== 'android' && found.kind !== 'ios') throw new ServiceError('只有 Android / iOS 目标支持一键打包部署。', 422, 'invalid_delivery_target')

    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能请求部署。', 422, 'ticket_archived')
      // 设备占用检查：同一 serial 正被别的任务租约持有（provisioning / active / releasing）时拒绝，
      // 避免两个任务同时往同一台设备装包。
      if (found.deviceSerial) {
        const holder = state.tickets.find(
          (t) => t.id !== ticketId && !!t.env && t.env.device?.serial === found!.deviceSerial && HOLDING_STATUSES.includes(t.env.status),
        )
        if (holder) {
          throw new ServiceError(`设备 ${found!.deviceSerial} 正被 #${holder.number} 占用，等它释放后再部署。`, 409, 'device_busy')
        }
      }
      ticket = current
      activity = this.pushActivity(state, {
        ticketId,
        type: 'deploy',
        actor,
        text: `用户请求打包部署到「${found.label || found.id}」`,
      })
    })
    return { ticket, target: found, activity }
  }

  /** 构建完成后记录 commit / 版本 / APK hash；verifyDelivery 用它判断安装包是否包含本任务。 */
  async recordBuild(
    ticketId: string,
    input: { artifactPath?: string; versionName?: string; versionCode?: string } = {},
    actor = 'main',
  ): Promise<{ manifest: BuildManifestEntry; path: string }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const worktree = ticket.worktree?.path
    if (!worktree) throw new ServiceError('任务还没有 worktree，先准备环境。', 422, 'worktree_missing')
    const artifactRel = input.artifactPath || project?.delivery?.build?.artifact
    if (!artifactRel) throw new ServiceError('没有构建产物路径（build.artifact）。', 422, 'build_artifact_missing')
    const artifactAbs = join(worktree, artifactRel)
    const st = await stat(artifactAbs).catch(() => undefined)
    if (!st?.isFile()) throw new ServiceError(`构建产物不存在：${artifactRel}`, 422, 'build_artifact_missing')
    const commit = await runGit(worktree, ['rev-parse', 'HEAD']).catch(() => '')
    const sha = await sha256File(artifactAbs)
    if (!sha) throw new ServiceError(`读取构建产物失败：${artifactRel}`, 422, 'build_artifact_missing')
    const manifestRel = project?.delivery?.build?.manifestPath ?? DEFAULT_BUILD_MANIFEST
    const entries = await readBuildManifest(worktree, manifestRel)
    const entry: BuildManifestEntry = {
      ...(commit ? { commit } : {}),
      ...(input.versionName ? { versionName: input.versionName } : {}),
      ...(input.versionCode !== undefined ? { versionCode: input.versionCode } : {}),
      apkSha256: sha,
      artifact: artifactRel,
      builtAt: new Date(this.now()).toISOString(),
    }
    const next = [...entries.filter((e) => e.apkSha256 !== sha), entry].slice(-20)
    const manifestAbs = join(worktree, manifestRel)
    await mkdir(dirname(manifestAbs), { recursive: true })
    await writeFile(manifestAbs, JSON.stringify(next, null, 2), 'utf8')
    await this.store.update((state2) => {
      this.pushActivity(state2, {
        ticketId,
        type: 'deploy',
        actor,
        text: `记录构建产物：${artifactRel} · commit ${commit ? commit.slice(0, 12) : '未知'} · sha256 ${sha.slice(0, 12)}`,
      })
    })
    return { manifest: entry, path: manifestRel }
  }

  /** 设备表里的 MuMu / AVD / 真机 / iOS 自动生成交付目标；和手配目标分开，避免用户逐台配。 */
  private deviceDeliveryTarget(device: DeviceRecord, config: NonNullable<Project['delivery']>): DeliveryTarget | undefined {
    const artifact = config.build?.artifact
    if (device.kind === 'mumu' || device.kind === 'avd' || device.kind === 'real') {
      const serial =
        device.serial ??
        (device.kind === 'avd'
          ? `emulator-${device.adbPort ?? 5554}`
          : device.instanceIndex !== undefined
            ? `127.0.0.1:${16384 + 32 * device.instanceIndex}`
            : undefined)
      const androidPackage = device.packageName ?? config.targets.find((target) => target.kind === 'android')?.packageName
      if (!serial || !androidPackage) return undefined
      const adb = defaultAdbPath()
      return {
        id: `device:${device.id}`,
        kind: 'android',
        label: device.label || `Android ${serial}`,
        deviceSerial: serial,
        packageName: androidPackage,
        installCommand: `${adb} -s ${serial} install -r ${device.apk ?? artifact ?? 'app.apk'}`,
        versionCommand: `${adb} -s ${serial} shell dumpsys package ${androidPackage} | grep versionName`,
      }
    }
    if (device.kind === 'ios-simulator') {
      const bundleId = device.bundleId ?? config.targets.find((target) => target.kind === 'ios')?.packageName
      if (!device.udid || !bundleId) return undefined
      return {
        id: `device:${device.id}`,
        kind: 'ios',
        label: device.label || `iOS ${device.udid}`,
        deviceSerial: device.udid,
        packageName: bundleId,
        installCommand: `xcrun simctl install ${device.udid} ${device.appPath ?? artifact ?? 'App.app'}`,
        versionCommand: `xcrun simctl listapps ${device.udid} | grep -A 2 ${bundleId}`,
      }
    }
    return undefined
  }

  /**
   * 手动标记/清除「等待用户反馈」。
   * 工作台状态只认结构化信号；main 在聊天里说“需要用户反馈”不会自动变成状态，
   * 这个入口给用户一个明确的修正动作，也让 main 可以通过工具调用它。
   */
  async setWaitReason(
    ticketId: string,
    reason: 'waiting_human' | 'waiting_env' | null,
    note: string,
    actor = 'user',
    options: { dedupeExisting?: boolean } = {},
  ): Promise<{ ticket: Ticket; activity: Activity }> {
    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能修改等待状态。', 422, 'ticket_archived')
      const text = note.trim() || (reason ? `标记为等待：${reason === 'waiting_human' ? '用户反馈' : '测试环境'}` : '清除等待标记')
      const nextExecutionState = reason
        ? reason === 'waiting_human'
          ? 'waiting_human'
          : 'idle'
        : Object.values(current.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
          ? 'running'
          : 'idle'
      const previous = [...(state.activities ?? [])].reverse().find((item) => (
        item.ticketId === ticketId
        && item.type === 'comment'
        && item.actor === actor
        && item.text === text
      ))
      const currentReason = current.waitReason ?? null
      if (currentReason === reason && current.executionState === nextExecutionState && previous) {
        ticket = current
        activity = previous
        return
      }
      // 工作项对账可能先清掉 waitReason 再由 worker 恢复同一个阻塞条件。
      // 调用方可要求复用已有同文案活动，避免每 4 秒生成一个新 UUID、反复同步。
      if (options.dedupeExisting && previous) {
        if (reason) current.waitReason = reason
        else delete current.waitReason
        current.executionState = nextExecutionState
        current.updatedAt = this.now()
        ticket = current
        activity = previous
        return
      }
      if (reason) current.waitReason = reason
      else delete current.waitReason
      current.executionState = nextExecutionState
      current.updatedAt = this.now()
      ticket = current
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor,
        text,
      })
    })
    return { ticket, activity }
  }

  /**
   * 拖拽撤销：把最近一次 transition 在 5 秒内撤回到 from。
   * 这是唯一允许绕过边校验的路径，只回退到刚才的位置，并记一条 transition 活动。
   */
  async undoTransition(ticketId: string, withinMs = 5000): Promise<{ ticket: Ticket; activity: Activity }> {
    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const last = [...state.activities].reverse().find((a) => a.ticketId === ticketId && a.type === 'transition' && a.from)
      if (!last || this.now() - last.at > withinMs) throw new ServiceError('已经超过可撤销时间。', 422, 'undo_expired')
      if (current.status !== last.to) throw new ServiceError('任务状态已变化，不能撤销。', 409, 'version_conflict')
      const target = last.from!
      const isNode = findStep(current.workflowSteps, target) !== null
      if (!isNode && !isSystemState(target)) throw new ServiceError(`撤销目标不存在：${target}`, 422, 'unknown_target')
      current.status = target
      ensureReleaseApprovalIntent(current, state.workflows)
      current.version += 1
      current.updatedAt = this.now()
      if (target === 'blocked' && !current.blockedFrom) current.blockedFrom = last.to
      const role = resolveAssignee(current, target)
      if (role) current.assigneeRole = role
      else delete current.assigneeRole
      activity = this.pushActivity(state, {
        ticketId,
        type: 'transition',
        from: last.to,
        to: target,
        actor: 'user',
        text: `撤销：${last.to} → ${target}`,
      })
      ticket = current
    })
    return { ticket, activity }
  }

  legalTargets(ticketId: string): Promise<string[]> {
    return this.store.snapshot().then(({ state }) => legalTargets(this.getTicket(state, ticketId)))
  }

  async comment(
    ticketId: string,
    text: string,
    actor = 'user',
    sessionId?: string,
    attribution: { actorSessionId?: string; originLabel?: string } = {},
  ): Promise<Activity> {
    // #24 FR-8：先按 4000 − 后缀长度 截正文，再拼来源后缀，保证总长 ≤ 4000 且后缀完整。
    const suffix = originSuffix(attribution.originLabel)
    const rawBody = String(text ?? '').trim()
    const body = `${rawBody.slice(0, Math.max(0, 4000 - suffix.length))}${suffix}`
    if (!body) throw new ServiceError('评论不能为空。')
    // 审查 F2：归档 / 已取代轮次的会话不能再往活动流里写评论。
    await this.assertActorRoundActive(sessionId)
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      this.touchEnv(current)
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor,
        text: body,
        ...(attribution.actorSessionId ? { actorSessionId: attribution.actorSessionId } : {}),
      })
      // Agent 已经主动写了评论，host 的 turn/end 兜底不再重复抓同一段对话。
      if (actor === 'main' && sessionId && current.pendingMainReply?.sessionId === sessionId) {
        delete current.pendingMainReply
      }
    })
    return activity
  }

  /** M28：向用户提问并标记「等待人类决策」，同时写收件箱提醒。 */
  async askUser(
    ticketId: string,
    question: string,
    actor = 'main',
    actorSessionId?: string,
  ): Promise<{ activity: Activity; inbox: InboxEvent }> {
    const body = String(question ?? '').trim().slice(0, 4000)
    if (!body) throw new ServiceError('问题不能为空。')
    // #9 D2：被取代 / 归档轮次的会话不能把票打成 waiting_human（会卡住派发）。工具层已先按归属拒绝，
    // 这里是服务层的第二道防线（与 comment / commitWorktree / recordResult 同一口径）。
    await this.assertActorRoundActive(actorSessionId)
    let activity!: Activity
    let inbox!: InboxEvent
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      activity = this.pushActivity(state, { ticketId, type: 'comment', actor, text: `❓ ${body}` })
      current.waitReason = 'waiting_human'
      current.openQuestions ??= []
      const question = {
        id: randomUUID(),
        question: body,
        nodeId: current.status,
        blocking: true,
      }
      current.openQuestions.push(question)
      current.updatedAt = this.now()
      // #130：每个真实问题一个 user.question fact（factKey 含 questionId）；旧未读问题提醒被新问题取代时撤下。
      for (const e of state.inbox ?? []) {
        if (e.ticketId === ticketId && e.messageType === 'user.question' && isUserPendingMessage(e) && e.factKey !== QUESTION_FACT(ticketId, question.id)) {
          closeCanonicalMessage(e, 'question_superseded', this.now())
        }
      }
      // #141：收件箱行只显示 title/whatUserMustDo/action.label，必须直接承载真实问题摘要与明确动作。
      const copy = questionHostCopy(current.number, body)
      inbox = appendMessageToState(state, {
        messageType: 'user.question',
        factKey: QUESTION_FACT(ticketId, question.id),
        ticketId,
        ticketNumber: current.number,
        projectId: current.projectId,
        nodeId: current.status,
        title: copy.title,
        detail: copy.detail,
        whatUserMustDo: copy.whatUserMustDo,
        actor: 'host',
        producer: 'askUser',
      }, this.now())
    })
    return { activity, inbox }
  }

  /**
   * M30：给用户写一条收件箱留言（agent_message）。
   * 非阻塞：**不改** status / version / waitReason / updatedAt（免得「无活动」看起来像有进展），也不 touchEnv。
   * 去重 = 精确内容幂等（同票 + 同 kind + 同 title + 同正文的未读留言复用）；上限 = 每票 5 条未读。
   * actor / nodeId 按调用会话自动解析，不接受外部传入，避免冒充 main 或别的节点。
   */
  async notifyUser(
    ticketId: string,
    input: { title?: unknown; message?: unknown; kind?: unknown; whatUserMustDo?: unknown; action?: unknown },
    sessionId?: string,
  ): Promise<{ inbox: InboxEvent; activity?: Activity; deduped: boolean; merged: boolean; unreadCount: number; note?: string }> {
    // P1-5：被取代轮次的会话不能再给用户留言。
    await this.assertSessionNotSuperseded(sessionId)
    // 校验顺序固定：kind → title → message → 任务存在 → 归档 → 字段 → 上限。
    const kind = String(input.kind ?? '').trim()
    if (!(AGENT_MESSAGE_KINDS as readonly string[]).includes(kind)) {
      throw new ServiceError('kind 只能是 review / feedback / info。', 422, 'invalid_kind')
    }
    const title = String(input.title ?? '').trim()
    const titleChars = [...title].length
    if (!title) throw new ServiceError('title 不能为空；用一句话说明请用户看什么。', 422, 'empty_title')
    if (titleChars > 40) throw new ServiceError(`title 最多 40 字（当前 ${titleChars} 字）。`, 422, 'title_too_long')
    const message = String(input.message ?? '').trim()
    const messageChars = [...message].length
    if (!message) throw new ServiceError('message 不能为空；说明要用户做什么。', 422, 'empty_message')
    if (messageChars > 1000) {
      throw new ServiceError(`message 最多 1000 字（当前 ${messageChars} 字）；更长的内容写进任务描述或产出文件。`, 422, 'message_too_long')
    }

    let inbox!: InboxEvent
    let activity: Activity | undefined
    let deduped = false
    let merged = false
    let unreadCount = 0
    let note: string | undefined
    // #130 审查 F6：用户验收 gate 的可操作性以实时 HEAD 为准（新 commit → 预览/测试过期），
    // 在进入 store.update 前算出结果，供 reconcile 与本次留言合并/落日志共用。
    let liveAcceptance: AcceptanceGateStatus | undefined
    {
      const { state } = await this.store.snapshot()
      const ticket = state.tickets.find((item) => item.id === ticketId)
      const step = ticket?.workflowSteps.find((s) => s.id === ticket.status)
      if (ticket && step && step.approvalBy === 'user' && step.approvalKind !== 'release'
        && !isFinalStatus(ticket.status) && ticket.worktree?.path) {
        const heads = await this.repositoryHeads(ticket)
        if (heads) {
          liveAcceptance = acceptanceGateStatus(ticket, step, {
            heads,
            project: state.projects.find((p) => p.id === ticket.projectId),
            children: unarchivedChildren(state.tickets, ticket.id),
            activities: state.activities,
          })
        }
      }
    }
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能给用户留言。', 422, 'ticket_archived')
      if (state.projects.find((p) => p.id === current.projectId)?.archived) {
        throw new ServiceError('项目已归档，不能给用户留言。', 422, 'project_archived')
      }
      const { actor, nodeId } = this.resolveInboxActor(state, current, sessionId)
      state.inbox ??= []
      const now = this.now()
      // #130：kind=info 只留痕（log.progress），不进用户收件箱、不占未读额度。
      if (kind === 'info') {
        inbox = this.pushInbox(state, {
          type: 'agent_message',
          ticketId,
          ticketNumber: current.number,
          projectId: current.projectId,
          title,
          detail: message,
          kind: 'info',
          actor,
          ...(nodeId ? { nodeId } : {}),
        })
        activity = this.pushActivity(state, { ticketId, type: 'comment', actor, text: `📨 进度记录：${title}` })
        return
      }
      // review / feedback：main 才可直接给用户；节点子代理只进 main 队列（main.child_question）。
      if (typeof input.whatUserMustDo !== 'string' || !input.whatUserMustDo.trim()) {
        throw new ServiceError('whatUserMustDo 必填：用一句话说明需要用户做什么（≤200 字）。', 422, 'what_user_must_do_required')
      }
      if (!input.action || typeof input.action !== 'object' || Array.isArray(input.action)) {
        throw new ServiceError('action 必填：{ label, target }，label 取界面白名单（回复/查看交付物/去确认/去验收/去审批…），review 允许 回复|查看交付物，feedback 允许 去确认。', 422, 'action_required')
      }
      const userMessages = state.inbox.filter((e) => e.ticketId === ticketId && (e.messageType === 'user.review' || e.messageType === 'user.confirm') && e.recipient === 'user' && (e.status ?? 'pending') === 'pending')
      if (actor !== 'main') {
        inbox = this.pushInbox(state, {
          type: 'agent_message',
          ticketId,
          ticketNumber: current.number,
          projectId: current.projectId,
          title,
          detail: `${title}\n\n${message}`,
          kind: kind as AgentMessageKind,
          actor,
          ...(nodeId ? { nodeId } : {}),
        })
        activity = this.pushActivity(state, { ticketId, type: 'comment', actor, text: `📨 节点子代理请求 main 转达用户（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}` })
        return
      }
      // #130 审查 F1：main 在用户验收 / 发布审批 gate 上发 review/feedback → 并入 host 权威事实
      // （同一 fact 一条，whatUserMustDo/action 以 host 为准，main 文案合并进 detail），不再另起 user.review/confirm。
      const gateStep = current.workflowSteps.find((s) => s.id === current.status)
      if (gateStep?.approvalBy === 'user' && !isFinalStatus(current.status)) {
        this.reconcileInState(state, liveAcceptance ? { acceptance: { [ticketId]: liveAcceptance } } : {})
        const gateType = gateStep.approvalKind === 'release' ? 'user.release_approval' : 'user.acceptance'
        const plan = current.release?.plan
        const gateFact = gateType === 'user.acceptance' ? ACCEPTANCE_FACT(ticketId) : RELEASE_APPROVAL_FACT(ticketId, plan?.id ?? '')
        const acceptanceNow = gateType === 'user.acceptance'
          ? (liveAcceptance ?? acceptanceGateStatus(current, gateStep, {
              project: state.projects.find((p) => p.id === current.projectId),
              activities: state.activities,
              children: unarchivedChildren(state.tickets, current.id),
            }))
          : undefined
        const actionable = acceptanceNow ? acceptanceNow.actionable : releaseApprovalGateActionable(current)
        const host = state.inbox.find((e) => e.messageType === gateType && e.factKey === gateFact
          && (e.projectId ?? e.ticketId ?? 'global') === (current.projectId ?? ticketId))
        // #130 审查 F4：只有 gate 当前可操作、且 host 权威事实真实存在（reconcile 后仍 pending）才写用户待办；
        // 否则（验收环境未 active / 发布审批无 plan 或已审批）绝不创建、重开或合并成 user pending：
        // 改为留一条日志痕迹并返回原因；过期旧 pending 事实已由上面的 reconcile 按条件关闭。
        if (!actionable || !host || (host.status ?? 'pending') !== 'pending' || host.recipient !== 'user') {
          const reason = gateType === 'user.acceptance'
            ? (acceptanceNow?.reason === 'preview_not_current'
              ? '验收预览与当前代码不一致（有新提交或预览未就绪）'
              : acceptanceNow?.reason === 'functional_test_not_current'
                ? '功能测试未对应当前 commit（有新提交）'
                : ((gateStep.requiresPreview === true || gateStep.requiresEnv === true) && current.env?.status !== 'active'
                  ? `验收环境未就绪（当前 ${current.env?.status ?? '未申请'}）`
                  : '用户验收 gate 当前不可操作'))
            : (!plan
              ? '当前没有待审批的 ReleasePlan'
              : '当前 ReleasePlan 已审批或不可操作')
          const logDetail = `main 的 ${kind} 留言未送达用户（${reason}）：${title}\n\n${message}`
          inbox = appendMessageToState(state, {
            messageType: 'log.progress',
            factKey: `log:gate-not-actionable:${ticketId}:${current.status}:${gateType}`,
            ticketId,
            ticketNumber: current.number,
            projectId: current.projectId,
            nodeId: nodeId ?? current.status,
            title: [...`未通知用户：${reason}`].slice(0, 80).join(''),
            detail: [...logDetail].slice(0, 2000).join(''),
            actor: 'main',
            producer: 'notifyUser:gate_not_actionable',
          }, now)
          note = `未通知用户：${reason}。当前 gate 不可操作，不生成用户待办；留言已记入日志供追踪。请先让 gate 就绪，或改用 kind=info 留痕。`
          unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
            && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
            && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
          return
        }
        const hostCopy = gateType === 'user.acceptance'
          ? acceptanceHostCopy(current)
          : releaseApprovalHostCopy(current, plan?.id ?? '', plan?.commit ?? '')
        const beforeRevision = host?.revision
        inbox = this.pushInbox(state, {
          type: 'agent_message',
          ticketId,
          ticketNumber: current.number,
          projectId: current.projectId,
          title: hostCopy.title,
          // #130 审查 F5：合并结果按码点收敛到 user detail 上限内，保 host 权威文案 + title，只截断 main 文案。
          detail: mergeGateDetail(hostCopy.detail, title, message),
          kind: kind as AgentMessageKind,
          actor: 'main',
          nodeId: nodeId ?? current.status,
        } as Omit<InboxEvent, 'id' | 'createdAt' | 'read'>)
        if (host.revision === beforeRevision) deduped = true
        else merged = true
        if (!deduped) {
          activity = this.pushActivity(state, {
            ticketId,
            type: 'comment',
            actor: 'main',
            text: `📨 给用户留言（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}`,
          })
        }
        unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
          && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
          && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
        return
      }
      // 幂等识别按 canonical factKey（含已关闭项）：上下文已关闭时不 reopen，同内容重复留言应返回 deduped 而非再记一次活动。
      const existingType = kind === 'review' ? 'user.review' : 'user.confirm'
      const existingFact = `ticket:${ticketId}:${kind === 'review' ? 'review' : 'confirm'}:${nodeId ?? current.status}`
      const existing = state.inbox.find((e) => e.ticketId === ticketId && e.messageType === existingType && e.factKey === existingFact)
      const unread = userMessages.filter((e) => e.read !== true)
      if (!existing && unread.length >= AGENT_MESSAGE_UNREAD_MAX) {
        throw new ServiceError(
          `这张任务已有 ${AGENT_MESSAGE_UNREAD_MAX} 条未读留言；等用户处理，或把新信息合并进同一节点/同一类型的留言。`,
          429,
          'inbox_quota_exceeded',
        )
      }
      const beforeRevision = existing?.revision
      inbox = this.pushInbox(state, {
        type: 'agent_message',
        ticketId,
        ticketNumber: current.number,
        projectId: current.projectId,
        title,
        detail: message,
        kind: kind as AgentMessageKind,
        actor: 'main',
        nodeId: nodeId ?? current.status,
        whatUserMustDo: input.whatUserMustDo,
        action: input.action,
      } as Omit<InboxEvent, 'id' | 'createdAt' | 'read'> & { whatUserMustDo?: unknown; action?: unknown })
      if (existing && existing.revision === beforeRevision) {
        deduped = true
      } else if (existing) {
        merged = true
      }
      // 只写一条 comment 活动：让活动流里也能看到「给用户留了什么话」，不新增活动类型。
      // 同内容重复写入是幂等的：不重复记活动（保持旧去重语义，不产生同步噪声）。
      if (!deduped) {
        activity = this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor: 'main',
          text: `📨 给用户留言（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}`,
        })
      }
      // #130：按事实合并/重开后的实际未读条数返回，避免「已有未读被合并」时重复 +1。
      unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
        && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
        && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
    })
    return { inbox, activity, deduped, merged, unreadCount, ...(note ? { note } : {}) }
  }
  /**
   * 由调用方显式设置任务的执行模式（任务运行期间把所选模式应用到会话）。
   * 换模式会清掉「已应用」记录：还在跑的会话要按新模式重新应用一次。
   */
  async setTicketMode(ticketId: string, mode: ExecMode, actor = 'user', objective?: string): Promise<Ticket> {
    if (!['default', 'plan', 'goal'].includes(mode)) throw new ServiceError('执行模式只能是 default / plan / goal。', 422, 'invalid_mode')
    if (mode !== 'goal' && String(objective ?? '').trim()) {
      throw new ServiceError('goalObjective 只能和 execMode=goal 一起使用。', 422, 'goal_objective_requires_goal')
    }
    const nextObjective = mode === 'goal' ? String(objective ?? '').trim().slice(0, 2_000) : ''
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (mode === 'goal' && !nextObjective) {
        throw new ServiceError('goal 模式必须由 main 明确填写目标。', 422, 'goal_objective_required')
      }
      if ((current.execMode ?? 'default') === mode && (current.execObjective ?? '') === nextObjective) {
        ticket = current
        return
      }
      if (mode === 'default') delete current.execMode
      else current.execMode = mode
      if (nextObjective) current.execObjective = nextObjective
      else delete current.execObjective
      delete current.modeApplied
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'mode',
        actor,
        text: `执行模式：${MODE_LABEL[mode]}${nextObjective ? `；目标：${nextObjective}` : ''}`,
      })
      ticket = current
    })
    return ticket
  }

  /**
   * 记一条回复投递（任务详情里的「回复任务」）。
   * 只记正文与投递方式，不记平台内部 id；投递失败由调用方报错，不写活动。
   */
  async recordReply(
    ticketId: string,
    input: {
      text: string
      sessionId: string
      target: 'ticket' | 'node'
      nodeId?: string
      round?: number
      method: 'steer' | 'queue'
      /** 被回复的 agent 留言 id（有就顺手标已读）。 */
      replyTo?: string
      /** 跨设备回复命令 id；存在时同一条命令只记一次活动。 */
      commandId?: string
      /** 原发送设备；跨设备回复时保留来源。 */
      actorDeviceId?: string
      actorDeviceName?: string
    },
    actor = 'user',
  ): Promise<Activity> {
    const body = String(input.text ?? '').trim().slice(0, 4000)
    if (!body) throw new ServiceError('回复不能为空。', 422, 'empty_reply')
    if (!input.sessionId) throw new ServiceError('回复需要一个目标会话。', 422, 'no_target_session')
    const where =
      input.target === 'node'
        ? `子代理（节点「${input.nodeId ?? '?'}」${input.round ? ` 第 ${input.round} 轮` : ''}）`
        : 'main（任务会话）'
    const how = input.method === 'steer' ? '插到当前这一步' : '作为下一轮'
    let activity!: Activity
    await this.store.update((state) => {
      if (input.commandId) {
        const existing = state.activities.find(
          (item) => item.ticketId === ticketId && item.replyCommandId === input.commandId,
        )
        if (existing) {
          activity = existing
          return
        }
      }
      const current = this.getTicket(state, ticketId)
      this.touchEnv(current)
      current.waitReason = undefined
      current.updatedAt = this.now()
      activity = this.pushActivity(state, {
        ticketId,
        type: 'reply',
        actor,
        actorDeviceId: input.actorDeviceId,
        actorDeviceName: input.actorDeviceName,
        text: `回复 → ${where}（${how}）：${body}`,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.round ? { round: input.round } : {}),
        ...(input.commandId ? { replyCommandId: input.commandId } : {}),
        deliveryMethod: input.method,
      })
      // 只有投给 main 的回复才需要「等 main 的下一句话」；直投子代理时
      // 子代理的 turn/end 由它自己的轮次记录，不能挂到 pendingMainReply 上。
      if (input.target === 'ticket') {
        current.pendingMainReply = {
          sessionId: input.sessionId,
          askedAt: this.now(),
          ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        }
      }
      if (input.replyTo) {
        const ev = state.inbox?.find((e) => e.id === input.replyTo)
        if (ev) ev.read = true
      }
    })
    return activity
  }

  /** main 对用户回复的回话：由 host 监听 turn/end 后写入， actor 固定 main。 */
  async recordMainReply(ticketId: string, input: { sessionId: string; text: string; nodeId?: string }): Promise<Activity | undefined> {
    const body = String(input.text ?? '').trim().slice(0, 4000)
    if (!body) return undefined
    let activity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      // 只认当前这次等待；用户又回复 / 换了会话后，旧的回话不再写。
      if (current.pendingMainReply?.sessionId !== input.sessionId) return
      const nodeId = input.nodeId ?? current.pendingMainReply.nodeId
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: 'main',
        text: `💬 main 回复：${body}`,
        ...(nodeId ? { nodeId } : {}),
      })
      delete current.pendingMainReply
      current.updatedAt = this.now()
    })
    return activity
  }

  /**
   * 用户在 Agent 会话里回复：由 agent 判断针对哪张票后回写（系统不按 session 猜）。
   * 清等待态、把 openQuestions 标为已回复、相关未读留言标已读，并记 userRepliedAt
   * 让 stop-status 不再用旧的 questions 判「待用户回复」。
   */
  async recordUserReply(
    ticketId: string,
    input: { text: string; nodeId?: string; round?: number; questionId?: string; actor?: string },
  ): Promise<Ticket> {
    const body = String(input.text ?? '').trim().slice(0, 4000)
    if (!body) throw new ServiceError('回复不能为空。', 422, 'empty_reply')
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      // 用户回复天然跨设备（用户在哪台设备说话都算）；只清等待态 / 已读 / 已回复标记，不推进节点。
      const nodeId = input.nodeId ?? current.status
      const ref = current.nodeSessions?.[nodeId]
      const waiting =
        current.waitReason === 'waiting_human' ||
        (current.openQuestions ?? []).some((q) => !q.resolvedAt && !q.repliedAt) ||
        (state.inbox ?? []).some(
          (e) =>
            e.ticketId === ticketId &&
            isUserPendingMessage(e) &&
            (e.messageType === 'user.question' || e.messageType === 'user.review' || e.messageType === 'user.confirm'),
        )
      if (!waiting) {
        throw new ServiceError(
          '这张票当前不在等待用户回复；如果用户是在提新需求，请走 rework 或新票，不要用本工具。',
          422,
          'ticket_not_waiting',
        )
      }
      current.waitReason = undefined
      current.openQuestions ??= []
      for (const q of current.openQuestions) {
        if (q.resolvedAt || q.repliedAt) continue
        if (input.questionId && q.id !== input.questionId) continue
        if (!input.questionId && q.nodeId && q.nodeId !== nodeId) continue
        q.repliedAt = this.now()
        q.answer = body
      }
      // #130：用户回复按条件关闭事实（question.answered / user.replied），不替代用户改 read。
      for (const e of state.inbox ?? []) {
        if (e.ticketId !== ticketId || !isUserPendingMessage(e)) continue
        if (e.messageType === 'user.question') {
          if (e.nodeId && e.nodeId !== nodeId) continue
          closeCanonicalMessage(e, 'question_answered', this.now())
        } else if ((e.messageType === 'user.review' || e.messageType === 'user.confirm') && (!e.nodeId || e.nodeId === nodeId)) {
          closeCanonicalMessage(e, 'user_replied', this.now())
        }
      }
      if (ref) ref.userRepliedAt = this.now()
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'reply',
        // #9 SEC-2：调用方带真实身份（user-via:main / user-via:<agentName>）时照记，保留审计可分辨性；
        // 直接调服务层（详情页 / 历史数据）没有 actor 时仍记 user。
        actor: input.actor?.trim().slice(0, 200) || 'user',
        text: `回复 → Agent 会话（${nodeId}${input.round ? ` 第 ${input.round} 轮` : ''}）：${body}`,
        ...(nodeId ? { nodeId } : {}),
        ...(input.round ? { round: input.round } : {}),
      })
      ticket = current
    })
    return ticket
  }

  /**
   * Agent 主动写一条任务活动（给用户看的回复 / 进展 / 决策 / 风险 / 备注）。
   * 和 recordMainReply 的兜底抓取互补：Agent 已经用本工具写了回复，就清掉 pendingMainReply，
   * 避免 host 在 turn/end 又把同一段对话抓一遍。
   */
  async recordAgentActivity(
    ticketId: string,
    input: { kind?: unknown; title?: unknown; body?: unknown; nodeId?: string; round?: number },
    sessionId?: string,
  ): Promise<Activity> {
    const kind = String(input.kind ?? 'note').trim() as AgentActivityKind
    if (!AGENT_ACTIVITY_KINDS.includes(kind)) {
      throw new ServiceError(`kind 只能是 ${AGENT_ACTIVITY_KINDS.join(' / ')}。`, 422, 'invalid_kind')
    }
    const title = String(input.title ?? '').trim()
    if (!title) throw new ServiceError('title 不能为空；用一句话说明这条活动。', 422, 'empty_title')
    const titleChars = [...title].length
    if (titleChars > 40) throw new ServiceError(`title 最多 40 字（当前 ${titleChars} 字）。`, 422, 'title_too_long')
    const body = String(input.body ?? '').trim()
    if (!body) throw new ServiceError('body 不能为空；写清楚要给用户看的内容。', 422, 'empty_body')
    const bodyChars = [...body].length
    if (bodyChars > 2000) {
      throw new ServiceError(`body 最多 2000 字（当前 ${bodyChars} 字）；更长的内容写进产出文件后给链接。`, 422, 'body_too_long')
    }

    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能写活动。', 422, 'ticket_archived')
      const resolved = this.resolveInboxActor(state, current, sessionId)
      const nodeId = resolved.nodeId ?? input.nodeId
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: resolved.actor,
        text: `**${AGENT_ACTIVITY_KIND_LABEL[kind]} · ${title}**\n\n${body}`,
        ...(nodeId ? { nodeId } : {}),
        ...(input.round ? { round: input.round } : {}),
      })
      // Agent 已经主动写了活动，host 的 turn/end 兜底不再重复抓同一段对话。
      if (current.pendingMainReply?.sessionId === sessionId) {
        delete current.pendingMainReply
      }
      current.updatedAt = this.now()
    })
    return activity
  }

  /** 记某个会话上应用执行模式的结果（同一会话只留一条，重试覆盖）。 */
  async recordModeApplied(ticketId: string, sessionId: string, app: ModeApplication, actor = 'host'): Promise<Ticket> {
    if (!sessionId) throw new ServiceError('需要一个会话 id。', 422, 'no_target_session')
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      current.modeApplied = { ...(current.modeApplied ?? {}), [sessionId]: app }
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'mode',
        actor,
        text: app.ok
          ? `${MODE_LABEL[app.mode]}已应用到会话 ${shortSessionId(sessionId)}（${app.result}）`
          : `${MODE_LABEL[app.mode]}应用到会话 ${shortSessionId(sessionId)} 失败：${app.error ?? '未知原因'}`,
      })
      ticket = current
    })
    return ticket
  }

  /**
   * 记录编排会话 id（M4 用：dispatch 时调用）。
   *
   * R3-2：绑票必须校验「项目归属」与「原绑定」，冲突拒绝（不写任何东西）：
   * - 会话已经是别的项目的 main / 绑在别的项目的票上 → claim_ticket_project_mismatch；
   * - 票已经绑给了另一个编排会话 → ticket_already_bound（项目 main 例外：它是本项目的协调者）；
   * - 同一会话已经绑定了同项目的另一张票（项目 main 可持有多张票）→ session_already_bound。
   * 只有宿主（面板 session.bind 命令，用户显式改绑）传 hostAuthorized 才能越过原绑定冲突；
   * 项目归属校验对宿主也生效。这样别的项目的编排会话不能靠 claim 任意一张票混进本项目的
   * 「绑定了该项目某张票」归属分支。
   * #55 R3-3：绑定前先按旧候选判定「无主」，无主票随绑定一起继承（关闭 no-main 决策、重排退避中的派发项）。
   */
  async bindSession(
    ticketId: string,
    sessionId: string,
    options: { hostAuthorized?: boolean; now?: number; localDeviceId?: string } = {},
  ): Promise<Ticket & { inheritance: InheritanceResult }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    // #23 R3-2：先做归属 / 原绑定校验（拒绝时不写任何东西）。必须早于 #55 的继承，
    // 否则被拒的绑定会先把无主票继承走。
    const { state: before } = await this.store.snapshot()
    // #77 R1-4：项目自动化会话不能绑定为票的编排会话——必须在继承之前拒绝，否则继承会先把 sessionId 写过去。
    if (automationSessionFor(before, sessionId)) {
      throw new ServiceError('这是项目自动化会话，不能登记为项目 main / 绑定到任务。', 422, 'automation_session')
    }
    if (this.getTicket(before, ticketId).sessionId !== sessionId) {
      this.assertSessionBindable(before, this.getTicket(before, ticketId), sessionId, options)
    }
    // #55 R3-3：先继承再绑定：候选可达 / 尚未标孤儿 的票返回 inherited=[]，只绑定、不改派发项（AC-16）。
    const inheritance = await this.inheritOrchestration({
      ticketId,
      sessionId,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    })
    let ticket!: Ticket
    await this.store.update((state) => {
      // #77 R1-4：项目自动化会话不能绑定为票的编排会话（与 #69 同码同文案；合入后只保留一份）。
      if (automationSessionFor(state, sessionId)) {
        throw new ServiceError('这是项目自动化会话，不能登记为项目 main / 绑定到任务。', 422, 'automation_session')
      }
      const current = this.getTicket(state, ticketId)
      if (current.sessionId === sessionId) {
        ticket = current
        return
      }
      this.assertSessionBindable(state, current, sessionId, options)
      const previous = current.sessionId
      current.sessionId = sessionId
      current.updatedAt = this.now()
      // #77 R2-3：只有宿主授权（工作台面板）替换已有绑定时留痕；自助 claim_ticket 的正常绑定不写。
      if (options.hostAuthorized && previous) {
        this.pushActivity(state, {
          ticketId: current.id,
          type: 'main',
          actor: 'user',
          text: `宿主改绑：票 #${current.number} 的编排会话由 ${shortSessionId(previous)} 变更为 ${shortSessionId(sessionId)}（来源：工作台面板）`,
        })
      }
      ticket = current
    })
    return { ...ticket, inheritance }
  }

  /** #70：main 租约默认 TTL（24h）。 */
  static readonly MAIN_LEASE_TTL_MS = 24 * 60 * 60 * 1000
  /** 心跳写盘节流：同一个租约 60 秒内最多续期一次，避免每次工具调用都改项目文档。 */
  static readonly MAIN_LEASE_HEARTBEAT_THROTTLE_MS = 60 * 1000

  /** #70：把租约展开成对外视图（含剩余 TTL / 是否过期）。 */
  describeMainLease(project: Project, now = this.now()): (MainLease & { expiresAt: number; remainingMs: number; expired: boolean }) | undefined {
    const lease = project.mainLease
    if (!lease) return undefined
    const expiresAt = lease.heartbeatAt + lease.ttlMs
    return { ...lease, expiresAt, remainingMs: Math.max(0, expiresAt - now), expired: now >= expiresAt }
  }

  private leaseIsActive(lease: MainLease | undefined, now: number): boolean {
    return !!lease && now - lease.heartbeatAt < lease.ttlMs
  }

  /**
   * #114：会话是不是某项目的 main 身份（含同一对话恢复后的旧会话 id）。
   * mainSessionId / mainLease.sessionId 是当前规范身份；mainSessionAliases 只登记同一对话的旧 id。
   * #114 审查 P2-3：有租约时按租约到期判定（与 guard 的 orchestratorSessionIds / createLiveMainSessionSet 同口径），
   * 过期租约的持有者与别名都不再算 main；没有租约的旧数据回落 mainSessionId。
   */
  private isProjectMain(project: Project | undefined, sessionId: string | undefined, now = this.now()): boolean {
    if (!project || !sessionId) return false
    const lease = project.mainLease
    if (lease) {
      if (!this.leaseIsActive(lease, now)) return false
      if (lease.sessionId === sessionId) return true
      return (project.mainSessionAliases ?? []).includes(sessionId)
    }
    if (project.mainSessionId === sessionId) return true
    return (project.mainSessionAliases ?? []).includes(sessionId)
  }

  private assertNotSubagentSession(state: Store, sessionId: string): void {
    // 子代理会话（「打开会话」后主视图切到它）不能登记成项目 main：它是某个节点的一轮，不是编排会话。
    const isChild = state.tickets.some((t) =>
      [...Object.values(t.nodeSessions ?? {}), ...(t.nodeHistory ?? [])].some((r) => r.sessionId === sessionId),
    )
    if (isChild) throw new ServiceError('这是节点子代理的会话，不能登记为项目 main。', 422, 'subagent_session')
  }

  /**
   * #70 A：带 TTL 的 main 租约（与 #23 的宿主授权并存：本方法先校验 #23 的资格，再仲裁租约）。
   * - 资格：已是该项目 main（mainSessionId 指向本会话，或本会话持有租约），或宿主显式授权（hostAuthorized）→ 可以 claim；
   *   否则 403 main_session_unauthorized（#23 M-S1）。
   * - 租约：无租约 / 已过期 / 持有者就是本会话 → 发放或续期；有效期内其他会话 → 409 main_lease_held（附 lease）；
   *   force=true → 接管并写项目活动 main_lease_takeover + 通知旧持有会话（force 只对已过资格校验的调用方生效）。
   * #55 R3-3：claim 成功后（含重复登记幂等）自动继承项目内无主票；失败路径不触发继承（跨设备守门用 localDeviceId）。
   */
  async claimMain(
    projectId: string,
    sessionId: string,
    options: {
      force?: boolean
      hostAuthorized?: boolean
      deviceId?: string
      deviceName?: string
      ttlMs?: number
      localDeviceId?: string
      /** #114：本次调用方解析到的同一对话候选 id（header / 包装层残留的旧 id / rewind 父 id）。 */
      aliases?: string[]
      /** #86 S8：force 接管理由（≤500 字）。 */
      reason?: string
    } = {},
  ): Promise<{ project: Project; lease: MainLease; tookOver: boolean; renewed: boolean; inheritance: InheritanceResult }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    const now = this.now()
    const deviceId = options.deviceId ?? (await this.resolveLocalDeviceId()) ?? 'local'
    // #86 S11：设备名进活动 / 收件箱前折叠控制字符（换行 / bidi）并截断 ≤40 字。
    const deviceName = crossDeviceDeviceName(options.deviceName ?? (await this.resolveDeviceName(deviceId))) || undefined
    // #86 S8：force 接管理由（≤500 字，折叠控制字符）；只有真正接管（有效租约属于他人）时才写进租约。
    let forceReason = crossDeviceText(typeof options.reason === 'string' ? options.reason.trim() : '', 500)
    let out!: { project: Project; lease: MainLease; tookOver: boolean; renewed: boolean }
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      // #114：调用方若报的是已登记的旧会话 id，收敛回当前规范 mainSessionId，不把 main 迁回旧 id。
      if (sessionId !== current.mainSessionId && (current.mainSessionAliases ?? []).includes(sessionId) && current.mainSessionId) {
        sessionId = current.mainSessionId
      }
      const aliasIds = Array.from(new Set(
        (options.aliases ?? []).filter((id): id is string => !!id && id !== sessionId),
      ))
      this.assertNotSubagentSession(state, sessionId)
      // #77 R1-4（合入 main 后保留）：项目自动化会话不能登记为 main（与 #69 同码同文案）。
      if (automationSessionFor(state, sessionId)) {
        throw new ServiceError('这是项目自动化会话，不能登记为项目 main / 绑定到任务。', 422, 'automation_session')
      }
      const lease = current.mainLease
      const active = this.leaseIsActive(lease, now)
      // #114：同一对话经宿主恢复 / rewind 后可能换 header.id。候选 id 与当前 main 身份有交集
      // 就不是换 main，而是同一对话的身份对齐；不能按「另一个会话抢 main」处理。
      const mainIdentityIds = [
        current.mainSessionId,
        lease?.sessionId,
        ...(current.mainSessionAliases ?? []),
      ].filter((id): id is string => !!id)
      const sameConversation = aliasIds.some((id) => mainIdentityIds.includes(id))
      // #23 M-S1（已合入 main，本票不改）：谁能当 main 仍由宿主显式登记 —— 只有已是该项目 main 的会话
      // （mainSessionId 指向它，或它正持有租约）能确认/续租；宿主通道（hostAuthorized）可登记新 main。
      // 非 main 会话一律 main_session_unauthorized，避免 alflow_claim_main 自封 main 的提权路径回归。
      const registeredMain = current.mainSessionId === sessionId || lease?.sessionId === sessionId || sameConversation
      if (!options.hostAuthorized && !registeredMain) {
        throw new ServiceError(
          '当前会话不是该项目的 main 会话；项目 main 只能由宿主（工作台面板）显式登记（换 main 同理），本工具只有已是 main 的会话可以确认/续租租约。',
          403,
          'main_session_unauthorized',
        )
      }
      // #86 Q-1：有效租约的持有者判定含设备维度（同会话换设备也算另一持有者）。
      const holderDiffers = active && (lease!.sessionId !== sessionId || lease!.deviceId !== deviceId)
      // #114：同一对话恢复 / rewind 换 id 不是换 main；同设备按续期 / 身份对齐处理（换设备仍需 force + reason）。
      const sameConversationSameDevice = sameConversation && lease!.deviceId === deviceId
      if (holderDiffers && !options.force && !sameConversationSameDevice) {
        const view = this.describeMainLease(current, now)!
        throw new ServiceError(
          `项目 main 租约由 ${crossDeviceDeviceName(lease!.deviceName) || lease!.deviceId}（会话 ${shortSessionId(lease!.sessionId)}）持有，` +
            `剩余 ${Math.ceil(view.remainingMs / 1000)} 秒；租约过期或 force=true 才能接管。`,
          409,
          'main_lease_held',
          { lease: view },
        )
      }
      const tookOver = holderDiffers && options.force === true && !sameConversationSameDevice
      const expiredTakeover = !active && !!lease && (lease.sessionId !== sessionId || lease.deviceId !== deviceId) && !sameConversation
      const renewed = active && (!holderDiffers || sameConversationSameDevice)
      // #86 S8：force 接管必须带非空理由（≤500）；缺失 → 422 claim_reason_required，不写活动 / 不换租约。
      if (tookOver && !forceReason) {
        // 宿主通道（面板 session.claimMain / setMainSession(hostAuthorized)）未带理由时写入固定可审计理由（D5 / S8）。
        if (options.hostAuthorized) forceReason = 'host 面板显式换 main'
        else throw new ServiceError('强制接管 main 租约必须提供接管理由（reason，≤500 字）。', 422, 'claim_reason_required')
      }
      const requestedTtl = options.ttlMs ?? lease?.ttlMs ?? WorkbenchService.MAIN_LEASE_TTL_MS
      const next: MainLease = {
        sessionId,
        deviceId,
        ...(deviceName ? { deviceName } : {}),
        // #70 N6：force 接管 = 新的持有者，acquiredAt 刷新为接管时刻；只有同一会话续期才保留原值。
        acquiredAt: renewed ? lease!.acquiredAt : now,
        heartbeatAt: now,
        // #86 S10：与同步服务端同口径夹取 ttlMs ∈ [60s, 7d]。
        ttlMs: Math.min(Math.max(requestedTtl, 60_000), 7 * 24 * 60 * 60_000),
        // #86 S8：只有真正 force 接管才写入理由；同主续期保留既有 forceReason（审计留痕）。
        ...(tookOver ? { forceReason } : (renewed && lease?.forceReason ? { forceReason: lease.forceReason } : {})),
      }
      if (tookOver || expiredTakeover) {
        const prev = lease!
        const prevName = crossDeviceDeviceName(prev.deviceName) || prev.deviceId
        this.pushActivity(state, {
          projectId,
          type: 'main_lease_takeover',
          actor: 'main',
          actorDeviceId: deviceId,
          ...(deviceName ? { actorDeviceName: deviceName } : {}),
          actorSessionId: sessionId,
          text: tookOver
            ? `main 租约强制接管：${prevName}（会话 ${shortSessionId(prev.sessionId)}）→ ${deviceName ?? deviceId}（会话 ${shortSessionId(sessionId)}）；` +
              `reason=force:${withUntrustedNote(forceReason)}`
            : `main 租约过期接管：${prevName}（会话 ${shortSessionId(prev.sessionId)}）→ ${deviceName ?? deviceId}（会话 ${shortSessionId(sessionId)}）；reason=expired`,
        })
        if (tookOver) {
          this.pushInbox(state, {
            type: 'agent_message',
            projectId,
            actor: 'host',
            kind: 'info',
            title: `main 租约已被 ${deviceName ?? deviceId.slice(0, 8)} 接管`.slice(0, 40),
            detail:
              `项目 main 租约已被 ${deviceName ?? deviceId}（会话 ${shortSessionId(sessionId)}）force 接管；` +
              `原持有设备 ${prevName}（会话 ${shortSessionId(prev.sessionId)}）；` +
              `理由：${withUntrustedNote(forceReason)}。如需继续指挥请重新 claim。`,
          })
        }
      }
      current.mainLease = next
      // #77 R2-1 / R2-2（合入 main 后保留）：main 实际变更写项目级 main 活动；替换已有 main 发 main_changed 收件箱。
      const previousMain = current.mainSessionId
      const previousLeaseSession = lease?.sessionId
      if (sameConversation) {
        // #114：同一对话的新旧 id 对齐。迁移旧 id 上的票归属，保留旧 id 为别名（claim_main 幂等），
        // 不写 main_changed 收件箱、不冒充换了 main。
        const oldIds = new Set<string>([
          ...(current.mainSessionAliases ?? []),
          ...mainIdentityIds,
          ...aliasIds,
        ])
        oldIds.delete(sessionId)
        for (const ticket of state.tickets) {
          if (ticket.projectId !== projectId) continue
          if (ticket.sessionId && oldIds.has(ticket.sessionId)) ticket.sessionId = sessionId
          if (ticket.creatorSessionId && oldIds.has(ticket.creatorSessionId)) ticket.creatorSessionId = sessionId
        }
        const merged = Array.from(oldIds).filter((id) => id !== sessionId).slice(-16)
        if (merged.length) current.mainSessionAliases = merged
        else delete current.mainSessionAliases
        const alignedFrom = previousMain && previousMain !== sessionId
          ? previousMain
          : previousLeaseSession && previousLeaseSession !== sessionId
            ? previousLeaseSession
            : undefined
        if (alignedFrom) {
          this.pushActivity(state, {
            projectId,
            type: 'main',
            actor: 'user',
            text: `main 会话 id 已对齐（同一对话恢复）：${shortSessionId(alignedFrom)} → ${shortSessionId(sessionId)}`,
          })
        }
      } else if (previousMain !== sessionId) {
        this.recordMainSessionChange(state, current, previousMain, sessionId)
        // 换 main = 换对话：旧对话的别名清掉，只保留本次解析到的同对话候选 id。
        const nextAliases = aliasIds.slice(-16)
        if (nextAliases.length) current.mainSessionAliases = nextAliases
        else delete current.mainSessionAliases
      } else if (aliasIds.length) {
        // 同一 main 的幂等确认：保留已有别名并合并本次候选 id。
        current.mainSessionAliases = Array.from(new Set([...(current.mainSessionAliases ?? []), ...aliasIds]))
          .filter((id) => id !== sessionId)
          .slice(-16)
      }
      // mainSessionId 保留为派生只读镜像（旧代码 / 旧数据仍读它）。
      current.mainSessionId = sessionId
      out = { project: current, lease: next, tookOver, renewed }
    })
    // #55 R3-3：claim 成功后自动继承项目内无主票（失败路径不触发）；跨设备守门用 localDeviceId。
    const inheritance = await this.inheritOrchestration({
      projectId,
      sessionId,
      ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    })
    return { ...out, inheritance }
  }


  /**
   * #55 R3-3：claim 成功后的继承。projectId = 项目内全部非终态票；ticketId = 单票。
   * 只处理「无主」票：已标 orchestratorOrphaned（执行设备 worker 在阈值后落盘），或候选为空。
   * 审查 r1 P1：不再用「探测一次 unreachable」直接当作无主——resolveAgent 一次抖动 / 宿主没暴露 sessionController
   * 会把别的设备（或本机别的会话）正管着的票整批抢走。阈值判定统一由执行设备的 worker（orchestratorOrphanAfterMs）负责。
   * 跨设备守门：executionDeviceId 已设置且 ≠ localDeviceId 的票一律不碰（不探测、不清标记、不改写）。
   * 审查 SR-M1：localDeviceId 缺省（例如面板命令没传）时，executionDeviceId 已设置的票同样跳过——
   * 宁可少继承（等执行设备 worker / 下次带 id 的 claim），也不能让别的设备静默抢走。
   */
  async inheritOrchestration(input: {
    projectId?: string
    ticketId?: string
    sessionId: string
    localDeviceId?: string
    now?: number
  }): Promise<InheritanceResult> {
    const now = input.now ?? this.now()
    const { state: before } = await this.store.snapshot()
    const targets = before.tickets.filter((ticket) =>
      !ticket.archived
      && !isFinalStatus(ticket.status)
      && (input.ticketId ? ticket.id === input.ticketId : ticket.projectId === input.projectId)
      && !(ticket.executionDeviceId && ticket.executionDeviceId !== input.localDeviceId))
    const { result } = await this.store.update(
      (state) => this.inheritOrchestrationInState(state, {
        ticketIds: targets.map((ticket) => ticket.id),
        sessionId: input.sessionId,
        now,
        ...(input.localDeviceId ? { localDeviceId: input.localDeviceId } : {}),
      }),
      { shouldCommit: (result) => (result as InheritanceResult).inherited.length > 0 },
    )
    return result
  }

  /** 继承的单次 store 事务：改 sessionId、清孤儿标记、关闭 no-main 决策、重排 dispatch / recover、留痕、重算聚合收件箱。 */
  private inheritOrchestrationInState(
    state: Store,
    input: { ticketIds: string[]; sessionId: string; now: number; localDeviceId?: string },
  ): InheritanceResult {
    const inherited: InheritedTicket[] = []
    const pendingDecisions: PendingDecision[] = []
    const projects = new Set<string>()
    state.obligations ??= []
    const implicitInherit = implicitInheritEnabled(state.settings)
    for (const ticketId of input.ticketIds) {
      const ticket = state.tickets.find((candidate) => candidate.id === ticketId)
      if (!ticket || ticket.archived || isFinalStatus(ticket.status)) continue
      if (ticket.executionDeviceId && ticket.executionDeviceId !== input.localDeviceId) continue
      const candidate = orchestratorCandidate(ticket, state.projects.find((p) => p.id === ticket.projectId), { implicitInherit })
      const marked = !!ticket.orchestratorOrphaned
      const orphan = marked || !candidate
      // 候选就是当前会话且没有孤儿标记：隐式继承已经生效，不算显式继承。
      if (!orphan || (candidate === input.sessionId && !marked)) continue
      const previous = ticket.sessionId
      ticket.sessionId = input.sessionId
      delete ticket.orchestratorOrphaned
      ticket.updatedAt = input.now
      const requeued: string[] = []
      for (let index = 0; index < state.obligations.length; index++) {
        const item = state.obligations[index]!
        if (item.ticketId !== ticket.id || item.nodeId !== ticket.status) continue
        if (item.state === 'done' || item.state === 'failed') continue
        if (isNoMainDecision(item)) {
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[index] = {
            ...rest,
            state: 'done',
            closedReason: 'inherited',
            completedAt: input.now,
            updatedAt: input.now,
          }
          continue
        }
        if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
        // P1-8：autoDispatch=false 的票只改 sessionId，不重排派发。
        if (ticket.autoDispatch === false) continue
        if (item.state !== 'pending') continue
        const { lastError: _lastError, leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
        state.obligations[index] = {
          ...rest,
          state: 'pending',
          attempts: 0,
          availableAt: input.now,
          orchestratorSessionId: input.sessionId,
          updatedAt: input.now,
        }
        requeued.push(item.id)
      }
      // failed 的 dispatch / recover 也要重排（退避耗尽后停在 failed 的项），单独再扫一遍。
      if (ticket.autoDispatch !== false) {
        for (let index = 0; index < state.obligations.length; index++) {
          const item = state.obligations[index]!
          if (item.ticketId !== ticket.id || item.nodeId !== ticket.status) continue
          if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
          if (item.state !== 'failed') continue
          const { lastError: _lastError, leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[index] = {
            ...rest,
            state: 'pending',
            attempts: 0,
            availableAt: input.now,
            orchestratorSessionId: input.sessionId,
            updatedAt: input.now,
          }
          requeued.push(item.id)
        }
      }
      // 其余 orchestration 决策保留，但列进返回，供新 main 当场决定；user 决策不纳入继承摘要。
      for (const item of state.obligations) {
        if (item.ticketId !== ticket.id || item.nodeId !== ticket.status) continue
        if (item.kind !== 'decision' || item.state === 'done' || item.state === 'failed') continue
        if (isNoMainDecision(item) || item.decisionKind !== 'orchestration') continue
        pendingDecisions.push({
          ticketId: ticket.id,
          number: ticket.number,
          nodeId: item.nodeId,
          reason: item.reason,
          decisionKind: 'orchestration',
          suggestedAction: /替代证据/u.test(item.reason)
            ? 'alflow_move_ticket(overrideReason) 放行，或 alflow_set_project_evidence_policy(accept) 后由宿主自动推进。'
            : 'alflow_move_ticket / alflow_dispatch(force=true) / 修复后由宿主自动继续。',
        })
      }
      this.pushActivity(state, {
        ticketId: ticket.id,
        type: 'comment',
        from: ticket.status,
        actor: 'host',
        text: `编排会话继承：#${ticket.number}「${ticket.title}」由会话 ${input.sessionId.slice(0, 8)} 接管（原：${previous ? previous.slice(0, 8) : '无'}）`,
      })
      inherited.push({ ticketId: ticket.id, number: ticket.number, nodeId: ticket.status, requeued })
      projects.add(ticket.projectId)
    }
    for (const projectId of projects) syncOrchestratorOrphanInbox(state, projectId, input.now)
    // claim_ticket 单票继承时，同项目其它孤儿票的聚合计数也要重算。
    if (input.ticketIds.length === 1) {
      const ticket = state.tickets.find((candidate) => candidate.id === input.ticketIds[0])
      if (ticket) syncOrchestratorOrphanInbox(state, ticket.projectId, input.now)
    }
    return { inherited, pendingDecisions }
  }

  /**
   * #55 R3-2 / R3-4：worker 每周期把探测结果落成孤儿标记，并重算项目级聚合收件箱。
   * orphan=true 且已标同样 reason 时只更新 probedAt，不重复写活动。
   */
  async applyOrchestratorOrphanMarks(input: {
    now?: number
    /** #55 审查 r1：即使没有 mark，也要重算聚合收件箱的项目（孤儿票已进终态 / 归档时清残留事件）。 */
    projectIds?: string[]
    marks: Array<{
      ticketId: string
      orphan: boolean
      reason?: 'no_session' | 'session_gone'
      sessionId?: string
      probedAt?: number
    }>
  }): Promise<{ marked: number; cleared: number }> {
    const now = input.now ?? this.now()
    let marked = 0
    let cleared = 0
    await this.store.update((state) => {
      const projects = new Set<string>()
      for (const mark of input.marks) {
        const ticket = state.tickets.find((candidate) => candidate.id === mark.ticketId)
        if (!ticket) continue
        const closed = ticket.archived || isFinalStatus(ticket.status)
        if (mark.orphan) {
          if (closed) continue
          projects.add(ticket.projectId)
          const reason = mark.reason ?? 'session_gone'
          const current = ticket.orchestratorOrphaned
          if (current?.reason === reason) {
            current.probedAt = mark.probedAt ?? now
            continue
          }
          ticket.orchestratorOrphaned = {
            since: now,
            reason,
            ...(mark.sessionId ? { sessionId: mark.sessionId } : {}),
            probedAt: mark.probedAt ?? now,
          }
          ticket.updatedAt = now
          marked++
          this.pushActivity(state, {
            ticketId: ticket.id,
            type: 'comment',
            from: ticket.status,
            actor: 'host',
            text: `编排会话不可达：#${ticket.number}「${ticket.title}」标记为无主（原因：${reason === 'no_session' ? '没有编排会话' : `会话 ${mark.sessionId?.slice(0, 8) ?? '未知'} 已失联`}）；任意会话 alflow_claim_main 即可接管。`,
          })
        } else if (ticket.orchestratorOrphaned) {
          // 终态 / 归档 / 不再需要编排会话的票也可以清标记：否则聚合计数会一直偏大。
          delete ticket.orchestratorOrphaned
          ticket.updatedAt = now
          cleared++
          projects.add(ticket.projectId)
          this.pushActivity(state, {
            ticketId: ticket.id,
            type: 'comment',
            from: ticket.status,
            actor: 'host',
            text: `编排会话恢复可达：#${ticket.number}「${ticket.title}」的无主标记已清除。`,
          })
        }
      }
      for (const projectId of input.projectIds ?? []) projects.add(projectId)
      let inboxChanged = false
      for (const projectId of projects) {
        if (syncOrchestratorOrphanInbox(state, projectId, now)) inboxChanged = true
      }
      return { marked, cleared, inboxChanged }
    }, { shouldCommit: (result) => {
      const value = result as { marked: number; cleared: number; inboxChanged: boolean }
      return value.marked + value.cleared > 0 || value.inboxChanged
    } })
    return { marked, cleared }
  }

  /** #55 R2-3 / R1-2：宿主把「需要编排会话处理」的事项落成 decision 工作项（decisionKind='orchestration'）。 */
  async requestOrchestrationDecision(input: {
    ticketId: string
    nodeId: string
    dedupeKey: string
    reason: string
    now?: number
  }): Promise<boolean> {
    let created = false
    await this.store.update((state) => {
      const ticket = this.getTicket(state, input.ticketId)
      created = pushWorkObligation(state, {
        ticket,
        kind: 'decision',
        nodeId: input.nodeId,
        dedupeKey: input.dedupeKey,
        reason: input.reason,
        decisionKind: 'orchestration',
        now: input.now ?? this.now(),
      })
      return { created }
    }, { shouldCommit: (result) => (result as { created: boolean }).created })
    return created
  }

  /**
   * #55 R2-1：项目级替代证据策略（main 专属）。
   * 策略变化后，卡在「替代证据未声明策略」上的票放回队列：关闭 alternative-evidence 决策、复活 waiting_user 的 advance 项。
   * 安全审查 SR-B1：工具层传 actorSessionId 时在事务内按 callerOriginInState 再判一次项目归属（M-S2），活动记来源。
   */
  async setProjectEvidencePolicy(
    projectId: string,
    alternativeEvidence: AlternativeEvidencePolicy,
    options: { actor?: string; actorSessionId?: string } = {},
  ): Promise<{ project: Project; released: number }> {
    if (alternativeEvidence !== 'ask' && alternativeEvidence !== 'accept') {
      throw new ServiceError('alternativeEvidence 只能是 ask / accept。', 422, 'invalid_evidence_policy')
    }
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    let project!: Project
    let released = 0
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const origin = options.actorSessionId
        ? this.callerOriginInState(state, projectId, options.actorSessionId, 'workflow')
        : undefined
      const previous = current.evidencePolicy?.alternativeEvidence
      current.evidencePolicy = { alternativeEvidence }
      project = current
      const now = this.now()
      this.pushActivity(state, {
        projectId,
        type: 'workflow',
        actor: options.actor ?? 'main',
        text: `替代证据策略：${previous ?? '未声明（ask）'} → ${alternativeEvidence}${originSuffix(origin)}`,
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
      })
      state.obligations ??= []
      for (const ticket of state.tickets) {
        if (ticket.projectId !== projectId || ticket.archived || isFinalStatus(ticket.status)) continue
        if (ticket.functionalTest?.evidenceKind !== 'alternative') continue
        let touched = false
        for (let index = 0; index < state.obligations.length; index++) {
          const item = state.obligations[index]!
          if (item.ticketId !== ticket.id || item.nodeId !== ticket.status) continue
          if (item.state === 'done' || item.state === 'failed') continue
          if (isAlternativeEvidenceDecision(item)) {
            const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
            state.obligations[index] = { ...rest, state: 'done', closedReason: 'policy-changed', completedAt: now, updatedAt: now }
            touched = true
          } else if (item.kind === 'advance' && item.state === 'waiting_user') {
            const { lastError: _lastError, leasedBy: _leasedBy, leaseUntil: _leaseUntil, holdReason: _holdReason, ...rest } = item
            state.obligations[index] = { ...rest, state: 'pending', attempts: 0, availableAt: now, updatedAt: now }
            touched = true
          }
        }
        if (!touched) continue
        released++
        for (const event of state.inbox ?? []) {
          if (event.ticketId !== ticket.id || event.read || event.type !== 'user_action_required') continue
          if (event.nodeId && event.nodeId !== ticket.status) continue
          if (!/替代证据/u.test(event.detail ?? '')) continue
          event.read = true
        }
        const blockingQuestion = ticket.openQuestions?.some((question) => !question.resolvedAt && !question.repliedAt)
        if (ticket.waitReason === 'waiting_human' && !blockingQuestion) {
          delete ticket.waitReason
          ticket.updatedAt = now
        }
      }
      return { released }
    })
    return { project, released }
  }

  /**
   * #114：宿主会话恢复 / rewind 后，仅对「同一段对话」把 main 身份从旧 id 对齐到新 id。
   * 候选 id 必须与当前 main 身份（mainSessionId / mainLease.sessionId / mainSessionAliases）有交集，
   * 否则 no-op —— 绝不把另一个会话换成 main。对齐时迁移本项目的票绑定与租约持有者 id，旧 id 留作别名。
   */
  async reconcileMainIdentity(
    projectId: string,
    sessionId: string,
    aliases: string[] = [],
  ): Promise<{ project: Project; changed: boolean }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    const ids = Array.from(new Set([sessionId, ...aliases].filter((id): id is string => !!id)))
    const snapshot = await this.store.snapshot()
    const before = snapshot.state.projects.find((p) => p.id === projectId)
    if (!before) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const known = new Set([
      ...(before.mainSessionId ? [before.mainSessionId] : []),
      ...(before.mainLease?.sessionId ? [before.mainLease.sessionId] : []),
      ...(before.mainSessionAliases ?? []),
    ])
    if (!ids.some((id) => known.has(id))) return { project: before, changed: false }
    const beforeAliases = Array.from(new Set([...(before.mainSessionAliases ?? []), ...ids]))
      .filter((id) => id !== sessionId)
    const beforeTicketMigration = snapshot.state.tickets.some((ticket) =>
      ticket.projectId === projectId
      && ((!!ticket.sessionId && ticket.sessionId !== sessionId && known.has(ticket.sessionId))
        || (!!ticket.creatorSessionId && ticket.creatorSessionId !== sessionId && known.has(ticket.creatorSessionId))),
    )
    const sameAliases = (a: string[] | undefined, b: string[]) =>
      JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...b].sort())
    if (
      before.mainSessionId === sessionId
      && (!before.mainLease || before.mainLease.sessionId === sessionId)
      && !beforeTicketMigration
      && sameAliases(before.mainSessionAliases, beforeAliases.slice(-16))
    ) {
      return { project: before, changed: false }
    }
    let out!: { project: Project; changed: boolean }
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const knownNow = new Set([
        ...(current.mainSessionId ? [current.mainSessionId] : []),
        ...(current.mainLease?.sessionId ? [current.mainLease.sessionId] : []),
        ...(current.mainSessionAliases ?? []),
      ])
      if (!ids.some((id) => knownNow.has(id))) {
        out = { project: current, changed: false }
        return
      }
      const oldMainRaw = current.mainSessionId ?? current.mainLease?.sessionId
      const oldMain = oldMainRaw && oldMainRaw !== sessionId ? oldMainRaw : undefined
      const oldIds = new Set<string>([
        ...(current.mainSessionAliases ?? []),
        ...knownNow,
      ])
      oldIds.delete(sessionId)
      let migrated = false
      for (const ticket of state.tickets) {
        if (ticket.projectId !== projectId) continue
        if (ticket.sessionId && oldIds.has(ticket.sessionId)) {
          ticket.sessionId = sessionId
          migrated = true
        }
        if (ticket.creatorSessionId && oldIds.has(ticket.creatorSessionId)) {
          ticket.creatorSessionId = sessionId
          migrated = true
        }
      }
      const merged = Array.from(new Set([...oldIds, ...ids])).filter((id) => id !== sessionId).slice(-16)
      const mainChanged = current.mainSessionId !== sessionId
        || (!!current.mainLease && current.mainLease.sessionId !== sessionId)
        || !sameAliases(current.mainSessionAliases, merged)
      if (!mainChanged && !migrated) {
        out = { project: current, changed: false }
        return
      }
      current.mainSessionId = sessionId
      if (current.mainLease) current.mainLease = { ...current.mainLease, sessionId }
      if (merged.length) current.mainSessionAliases = merged
      else delete current.mainSessionAliases
      if (oldMain) {
        this.pushActivity(state, {
          projectId,
          type: 'main',
          actor: 'user',
          text: `main 会话 id 已对齐（同一对话恢复）：${shortSessionId(oldMain)} → ${shortSessionId(sessionId)}`,
        })
      }
      out = { project: current, changed: true }
    })
    return out
  }

  /**
   * R3-2 / B2：绑票校验（bindSession 与面板 ticket.bindCreator 共用同一套）。
   * - 已记录在 nodeSessions / nodeHistory 的节点子代理会话 → subagent_session
   * - 会话已属于别的项目（项目 main 或绑了别的项目的票，**含归档**）→ claim_ticket_project_mismatch
   * - 非宿主显式授权、非本项目 main：票已绑别的会话 → ticket_already_bound；同项目已绑另一张票 → session_already_bound
   */
  private assertSessionBindable(
    state: Store,
    current: Ticket,
    sessionId: string,
    options: { hostAuthorized?: boolean } = {},
  ): void {
    // 已记录在 nodeSessions / nodeHistory 的节点子代理会话不是编排会话。
    const isChild = state.tickets.some((t) =>
      [...Object.values(t.nodeSessions ?? {}), ...(t.nodeHistory ?? [])].some((r) => r.sessionId === sessionId),
    )
    if (isChild) throw new ServiceError('这是节点子代理的会话，不能绑定为编排会话。', 422, 'subagent_session')

    const project = state.projects.find((p) => p.id === current.projectId)
    // B2（安全审查 r1）：占用判定不排除归档项目 / 归档票——只在归档项目里当过 main 或绑过票的会话
    // 仍算有「原归属」，不能再到别的项目 claim 未绑定票（否则可借归档项目绕过跨项目归属校验）。
    const mainOfOther = state.projects.find((p) => p.id !== current.projectId && this.isProjectMain(p, sessionId))
    const boundElsewhere = state.tickets.find(
      (t) => t.id !== current.id && t.projectId !== current.projectId && t.sessionId === sessionId,
    )
    if (mainOfOther || boundElsewhere) {
      throw new ServiceError(
        '当前会话已经属于另一个项目（项目 main 或绑定了该项目的票），不能跨项目绑定本项目的票。',
        403,
        'claim_ticket_project_mismatch',
      )
    }
    const isProjectMain = this.isProjectMain(project, sessionId)
    if (!options.hostAuthorized && !isProjectMain) {
      // 原绑定冲突：票已经绑给了另一个编排会话 → 不能自助抢占。
      if (current.sessionId) {
        throw new ServiceError(
          '这张票已经绑定了另一个编排会话，不能自助改绑；由用户在工作台面板显式改绑。',
          409,
          'ticket_already_bound',
        )
      }
      // 一个会话一个任务：非项目 main 的会话已经绑了同项目的另一张票。
      // 低-1（代码审查 r4）：同项目占用同样不排除归档票——与跨项目判定（上面 boundElsewhere）口径一致。
      const boundSameProject = state.tickets.find(
        (t) => t.id !== current.id && t.projectId === current.projectId && t.sessionId === sessionId,
      )
      if (boundSameProject) {
        throw new ServiceError(
          `当前会话已经绑定了 #${boundSameProject.number}，一个会话只对应一张任务。`,
          409,
          'session_already_bound',
        )
      }
    }
  }

  /**
   * 把某个会话登记为项目的 main 会话（项目协调者）。
   *
   * M-S1（#23，已合入 main）：默认只接受「当前已经是这个项目的 main 会话」（幂等）；把新会话登记为 main
   * 必须由宿主显式授权（options.hostAuthorized = true，仅面板 session.claimMain / 宿主命令）。
   * 这样 store 里没有记录的派发中子代理 / 嵌套子代理无法用 alflow_claim_main 自封 main。
   *
   * #70 A：登记成功同时写 main 租约（mainSessionId 仍是旧代码 / 旧数据的读取入口）。宿主显式换 main
   * （hostAuthorized 且不是当前 main）语义 = 显式接管：走 force，写 main_lease_takeover 活动并通知旧持有者。
   */
  async setMainSession(
    projectId: string,
    sessionId: string,
    options: { hostAuthorized?: boolean; deviceId?: string; deviceName?: string; localDeviceId?: string; reason?: string } = {},
  ): Promise<Project & { inheritance: InheritanceResult }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    const { state } = await this.store.snapshot()
    const current = state.projects.find((p) => p.id === projectId)
    if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    this.assertNotSubagentSession(state, sessionId)
    const alreadyMain = this.isProjectMain(current, sessionId)
    if (!alreadyMain && !options.hostAuthorized) {
      throw new ServiceError(
        '当前会话不是该项目的 main 会话；项目 main 只能由宿主（工作台面板）显式登记。',
        403,
        'main_session_unauthorized',
      )
    }
    const claimed = await this.claimMain(projectId, sessionId, {
      hostAuthorized: true,
      // 宿主显式换 main = 显式接管；已经是 main 的幂等确认默认不 force（租约若被他人持有 → main_lease_held）。
      // #86 S8：宿主面板换 main 必须写入可审计理由；面板未带时用固定理由。
      ...(!alreadyMain && options.hostAuthorized
        ? { force: true, reason: (typeof options.reason === 'string' && options.reason.trim()) || 'host 面板显式换 main' }
        : {}),
      ...(options.deviceId ? { deviceId: options.deviceId } : {}),
      ...(options.deviceName ? { deviceName: options.deviceName } : {}),
      ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    })
    return { ...claimed.project, inheritance: claimed.inheritance }
  }

  /** #70 A：租约持有者主动让出。非持有者 → main_lease_not_holder。 */
  async releaseMain(projectId: string, sessionId: string): Promise<{ project: Project; released: boolean }> {
    let out!: { project: Project; released: boolean }
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const lease = current.mainLease
      if (!lease || lease.sessionId !== sessionId) {
        throw new ServiceError('当前会话不是该项目 main 租约持有者，不能释放。', 409, 'main_lease_not_holder')
      }
      this.pushActivity(state, {
        projectId,
        type: 'main_lease_release',
        actor: 'main',
        actorDeviceId: lease.deviceId,
        ...(lease.deviceName ? { actorDeviceName: lease.deviceName } : {}),
        actorSessionId: sessionId,
        text: `main 租约主动让出：${lease.deviceName ?? lease.deviceId}（会话 ${shortSessionId(sessionId)}）`,
      })
      delete current.mainLease
      if (current.mainSessionId === sessionId) delete current.mainSessionId
      delete current.mainSessionAliases
      out = { project: current, released: true }
    })
    return out
  }

  /**
   * #70 A：心跳续租。仅当本会话仍是有效租约持有者、且距上次心跳超过节流窗口时写盘。
   * 宿主在 alflow 工具调用 / list_projects 时调用（无需定时器）。
   */
  async touchMainLease(sessionId: string): Promise<boolean> {
    if (!sessionId) return false
    const now = this.now()
    const { state } = await this.store.snapshot()
    const due = state.projects.some((project) => {
      const lease = project.mainLease
      if (!lease || lease.sessionId !== sessionId) return false
      if (now - lease.heartbeatAt >= lease.ttlMs) return false
      return now - lease.heartbeatAt >= WorkbenchService.MAIN_LEASE_HEARTBEAT_THROTTLE_MS
    })
    if (!due) return false
    await this.store.update((next) => {
      for (const project of next.projects) {
        const lease = project.mainLease
        if (!lease || lease.sessionId !== sessionId) continue
        if (now - lease.heartbeatAt >= lease.ttlMs) continue
        lease.heartbeatAt = now
      }
    })
    return true
  }

  /** 编辑任务基本信息（不走状态机）。 */
  async updateTicket(
    ticketId: string,
    patch: { title?: string; description?: string; priority?: Ticket['priority']; labels?: string[]; assigneeRole?: string },
  ): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      this.touchEnv(current)
      if (patch.title !== undefined) {
        const title = patch.title.trim().slice(0, 500)
        if (!title) throw new ServiceError('标题不能为空。')
        current.title = title
      }
      if (patch.description !== undefined) current.description = patch.description.slice(0, 20_000)
      if (patch.priority !== undefined) current.priority = patch.priority
      if (patch.labels !== undefined) current.labels = patch.labels.map((l) => l.trim().slice(0, 60)).filter(Boolean).slice(0, 20)
      if (patch.assigneeRole !== undefined) current.assigneeRole = patch.assigneeRole || undefined
      current.updatedAt = this.now()
      ticket = current
    })
    return ticket
  }

  /**
   * main 主动维护任务级上下文（内部数据，不向用户展示）。
   * 不做自动语义抽取：brief / decision / feedback / openQuestion 都由 main 判断后写入。
   */
  async updateTaskContext(
    ticketId: string,
    input: {
      brief?: { rawRequest?: string; goal?: string; constraints?: string[]; definitionOfDone?: string }
      decision?: { decision: string; rationale?: string; rejectedAlternatives?: string[] }
      feedback?: { text: string; nodeId?: string }
      openQuestion?: { question: string; nodeId?: string; blocking?: boolean }
      resolveQuestion?: { id: string; answer: string }
    },
    actor: 'user' | 'main' | 'agent' = 'main',
  ): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能修改任务上下文。', 422, 'ticket_archived')
      const changes: string[] = []

      if (input.brief) {
        const prev = current.taskBrief ?? { rawRequest: '', goal: '', constraints: [], definitionOfDone: '', revision: 1 }
        const next = {
          rawRequest: input.brief.rawRequest !== undefined ? input.brief.rawRequest.trim().slice(0, 20_000) : prev.rawRequest,
          goal: input.brief.goal !== undefined ? input.brief.goal.trim().slice(0, 2000) : prev.goal,
          constraints:
            input.brief.constraints !== undefined
              ? input.brief.constraints.map((c) => c.trim().slice(0, 500)).filter(Boolean).slice(0, 50)
              : prev.constraints,
          definitionOfDone:
            input.brief.definitionOfDone !== undefined ? input.brief.definitionOfDone.trim().slice(0, 4000) : prev.definitionOfDone,
          revision: prev.revision || 1,
        }
        const changed =
          next.rawRequest !== prev.rawRequest ||
          next.goal !== prev.goal ||
          next.definitionOfDone !== prev.definitionOfDone ||
          JSON.stringify(next.constraints) !== JSON.stringify(prev.constraints)
        if (changed) next.revision = (prev.revision || 1) + 1
        current.taskBrief = next
        changes.push('brief')
      }

      if (input.decision) {
        const decision = input.decision.decision.trim().slice(0, 1000)
        if (!decision) throw new ServiceError('decision 不能为空。', 422, 'empty_decision')
        current.decisionLog ??= []
        current.decisionLog.push({
          at: this.now(),
          actor,
          decision,
          rationale: input.decision.rationale?.trim().slice(0, 2000) || undefined,
          rejectedAlternatives: input.decision.rejectedAlternatives?.map((s) => s.trim().slice(0, 500)).filter(Boolean),
        })
        changes.push('decision')
      }

      if (input.feedback) {
        const text = input.feedback.text.trim().slice(0, 4000)
        if (!text) throw new ServiceError('feedback 不能为空。', 422, 'empty_feedback')
        current.feedbackLog ??= []
        current.feedbackLog.push({
          at: this.now(),
          from: actor === 'user' ? 'user' : 'main',
          text,
          nodeId: input.feedback.nodeId,
        })
        changes.push('feedback')
      }

      if (input.openQuestion) {
        const question = input.openQuestion.question.trim().slice(0, 1000)
        if (!question) throw new ServiceError('openQuestion 不能为空。', 422, 'empty_question')
        current.openQuestions ??= []
        current.openQuestions.push({
          id: randomUUID(),
          question,
          nodeId: input.openQuestion.nodeId,
          blocking: input.openQuestion.blocking !== false,
        })
        changes.push('openQuestion')
      }

      if (input.resolveQuestion) {
        const q = current.openQuestions?.find((x) => x.id === input.resolveQuestion!.id)
        if (!q) throw new ServiceError('未找到要解决的 openQuestion。', 404, 'question_not_found')
        q.resolvedAt = this.now()
        q.answer = input.resolveQuestion.answer.trim().slice(0, 2000)
        changes.push('resolveQuestion')
      }

      if (changes.length) {
        current.updatedAt = this.now()
        this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor,
          text: `📝 任务上下文更新：${changes.join('、')}`,
        })
      }
      ticket = current
    })
    return ticket
  }

  /**
   * 改 / 解除父子关系（M20，用户决策）：
   * - parentId 传空 = 解除，任务变回顶层；
   * - 传新父任务 = 换父，校验同建子任务（存在 / 未归档 / 同项目 / 父链无环，不能经过自己）；
   * - 会话不变（sessionId 保留），只改归属；写一条 comment 活动。
   */
  async setTicketParent(ticketId: string, parentId: string | null | undefined, actor = 'user'): Promise<Ticket> {
    let ticket!: Ticket
    let oldParentId: string | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const from = current.parentId
      oldParentId = from
      if (!parentId) {
        if (!from) {
          ticket = current
          return
        }
        const fromNumber = state.tickets.find((t) => t.id === from)?.number
        delete current.parentId
        current.updatedAt = this.now()
        this.pushActivity(state, { ticketId, type: 'comment', actor, text: `解除父子关系（原父任务 #${fromNumber ?? from}）` })
        ticket = current
        return
      }
      const parent = state.tickets.find((t) => t.id === parentId)
      if (!parent) throw new ServiceError('父任务不存在。', 404, 'parent_not_found')
      if (parent.archived) throw new ServiceError('父任务已归档，不能把任务挂到它下面。', 422, 'parent_archived')
      if (isFinalStatus(parent.status)) throw new ServiceError('父任务已经结束，不能再把任务挂到它下面。', 422, 'parent_finished')
      // #70 M3-B：发版票（release.plan 主锚 / release-flow / 带审批门禁的 release 模板）不能挂成子任务——
      // 子任务语义会解除「发版票单独走完审批 / 指纹闭环」的约束，等于用 set_ticket_parent 关掉审批锚。
      // 解除父子关系不受限（不会削弱已存在的发版票保障）。
      if (ticketRequiresReleaseApproval(current, state.workflows)) {
        throw new ServiceError(
          '发版票不能挂成子任务（会解除发布审批 / 发布产物指纹约束）；请保持顶层任务，或对普通任务改父子关系。',
          422,
          'release_ticket_parent_forbidden',
        )
      }
      if (isDeliveryNode(parent, parent.status)) {
        throw new ServiceError('父任务已进入交付阶段（待用户验收 / 合并 / 发版），不能再挂子任务；如需补充请先打回。', 422, 'parent_in_delivery')
      }
      if (parent.projectId !== current.projectId) throw new ServiceError('父子任务必须在同一个项目里。', 422, 'parent_project_mismatch')
      if (parent.id === current.id) throw new ServiceError('任务不能把自己设成自己的父任务。', 422, 'parent_cycle')
      // 防环：从新父任务往上走，不能经过自己。
      const seen = new Set<string>()
      let cursor: Ticket | undefined = parent
      while (cursor) {
        if (cursor.id === current.id || seen.has(cursor.id)) throw new ServiceError('这样会形成父子环。', 422, 'parent_cycle')
        seen.add(cursor.id)
        cursor = cursor.parentId ? state.tickets.find((t) => t.id === cursor!.parentId) : undefined
      }
      current.parentId = parent.id
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor,
        text: `父子关系：${from ? `父任务 #${state.tickets.find((t) => t.id === from)?.number ?? from}` : '顶层'} → 父任务 #${parent.number}`,
      })
      ticket = current
    })
    // #30 R7：换父 / 解除后对新旧父任务各重算一次自动推进（例如把旧父任务最后一个未完成子任务换走 → 旧父任务自动推进）。
    for (const id of new Set([oldParentId, parentId || undefined])) {
      if (!id || id === ticketId) continue
      await this.advanceParentIfReady(id, { source: 'reparent' }).catch((error) => {
        console.warn(`[alflow-workbench] 换父后重算父任务 #${id} 自动推进失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return ticket
  }

  /** 归档 / 恢复。归档不清数据，只是从看板隐藏。 */
  async setTicketArchived(ticketId: string, archived: boolean): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      current.archived = archived
      current.updatedAt = this.now()
      ticket = current
    })
    return ticket
  }

  /** 删除任务及其活动（二次确认由调用方负责）。 */
  async deleteTicket(ticketId: string): Promise<{ deleted: boolean }> {
    // 删票前把测试环境拆掉（独立库 / clone 实例 / 服务进程不能留在机器上）。
    if (this.envRuntime) {
      const { state } = await this.store.snapshot()
      const ticket = state.tickets.find((t) => t.id === ticketId)
      if (ticket?.env && ticket.env.status !== 'released' && ticket.env.status !== 'releasing') {
        await this.releaseEnv(ticketId, { actor: 'host', reason: '任务删除' }).catch((error) => console.error('[alflow-workbench] 删票前释放测试环境失败：', error))
      }
    }
    await this.store.update((state) => {
      this.getTicket(state, ticketId)
      const children = state.tickets.filter((t) => t.parentId === ticketId && !t.archived)
      if (children.length) {
        throw new ServiceError(
          `这个任务下面还有 ${children.length} 个子任务（#${children.map((t) => t.number).join(', #')}），先删除或归档它们。`,
          409,
          'ticket_has_children',
        )
      }
      state.tickets = state.tickets.filter((t) => t.id !== ticketId)
      state.activities = state.activities.filter((a) => a.ticketId !== ticketId)
      state.tombstones = [
        ...(state.tombstones ?? []).filter((t) => !(t.entityType === 'ticket' && t.entityId === ticketId)),
        { entityType: 'ticket', entityId: ticketId, deletedAt: this.now() },
      ]
    })
    return { deleted: true }
  }

  /**
   * A → B 远程验收前，固定 B 将要拉取的输入：任务分支必须已提交、工作树无 tracked 修改并已 push。
   * B 只接收 commit sha，不接收可继续移动的分支名作为权威。
   */
  async acceptanceSource(ticketId: string): Promise<{
    projectId: string
    branch: string
    commit: string
    artifactHash?: string
  }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((item) => item.id === ticket.projectId)
    if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库。', 422, 'repo_not_set')
    const worktree = ticket.worktree?.path
    if (!worktree) throw new ServiceError('先准备任务 worktree，再请求远程验收。', 422, 'worktree_missing')
    const branch = ticket.worktree?.branch
    if (!branch) throw new ServiceError('任务 worktree 没有分支名。', 422, 'worktree_branch_missing')
    const head = await runGit(worktree, ['rev-parse', 'HEAD']).catch(() => '')
    if (!head) throw new ServiceError('无法读取任务当前 commit。', 422, 'commit_unavailable')
    const dirty = await runGit(worktree, ['status', '--porcelain', '--untracked-files=no']).catch(() => '')
    if (dirty) {
      throw new ServiceError(`任务还有未提交的 tracked 修改，不能交给远程设备验收：${dirty.slice(0, 300)}`, 409, 'worktree_dirty')
    }
    let remoteHead = ''
    try {
      const { stdout } = await runFile(
        'git',
        ['ls-remote', 'origin', `refs/heads/${branch}`],
        {
          cwd: project.repoPath,
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
          timeout: 15_000,
          maxBuffer: 1024 * 1024,
        },
      )
      remoteHead = stdout.trim().split(/\s+/)[0] ?? ''
    } catch (error) {
      throw new ServiceError(`无法检查远端任务分支：${(error as Error).message}`, 502, 'git_remote_unreachable')
    }
    if (remoteHead !== head) {
      throw new ServiceError(
        remoteHead
          ? `远端 ${branch} 是 ${remoteHead.slice(0, 12)}，本地任务 HEAD 是 ${head.slice(0, 12)}；先推送最新提交。`
          : `远端还没有 ${branch}；先推送后再请求远程验收。`,
        409,
        'branch_not_pushed',
      )
    }
    return { projectId: project.id, branch, commit: head }
  }

  /**
   * 部署前置检查：rev 必须等于当前 HEAD、工作区干净、且在发布分支祖先链上。
   * 只读，不动工作区；recordDeploy 会强制走这一关。
   */
  async deployCheck(
    ticketId: string,
    options: { rev?: string } = {},
  ): Promise<{
    ok: boolean
    reasons: string[]
    rev: string
    branch: string
    clean: boolean
    ancestorOfRelease: boolean
    releaseBranch: string
    releaseRef?: string
  }> {
    await this.devices?.load()
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
    const repoPath = project.repoPath
    const releaseBranch = mainBranchOf(project)
    const reasons: string[] = []
    let rev = ''
    let branch = ''
    let clean = false
    let ancestorOfRelease = false
    let releaseRef: string | undefined
    try {
      rev = await runGit(repoPath, ['rev-parse', 'HEAD'])
      branch = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      clean = (await runGit(repoPath, ['status', '--porcelain'])) === ''
      const targetCommit = options.rev?.trim() || rev
      const onMain = await checkCommitOnMain({ repoPath, commit: targetCommit, mainBranch: releaseBranch, fetchRemote: true })
      releaseRef = onMain.mainRef
      ancestorOfRelease = onMain.ok
      if (!onMain.ok && onMain.reason) reasons.push(onMain.reason)
    } catch (error) {
      reasons.push(`读取 git 状态失败：${(error as Error).message}`)
    }
    if (options.rev && options.rev !== rev) reasons.push(`rev=${options.rev} 不是当前 HEAD=${rev.slice(0, 12)}。`)
    if (!clean) reasons.push('工作区不干净（有未提交/未跟踪文件），部署前先提交、stash 或清理。')
    return { ok: reasons.length === 0, reasons, rev, branch, clean, ancestorOfRelease, releaseBranch, releaseRef }
  }

  /**
   * M21：main 直接上线（不经过节点子代理）的记录。写一条 deploy 活动 + deployedAt/deployedRev，
   * 详情「执行记录」显示「上线记录（main 直接执行）」，避免部署不留痕。
   * #106：release-flow 发版节点子代理也会调（actor='node' + actorSessionId），活动 actor 记该轮子会话。
   * 部署门禁：必须通过 deployCheck（rev=HEAD、工作区干净、rev 在发布分支祖先链上）。
   */
  async recordDeploy(
    ticketId: string,
    summary: string,
    actor = 'main',
    options: RecordDeployOptions = {},
  ): Promise<Ticket> {
    return (await this.recordDeployWithOutcome(ticketId, summary, actor, options)).ticket
  }

  /**
   * #72：与 recordDeploy 相同，但附带 autoAdvance —— 记录成功后是否自动把 release-flow 的
   * production-deploy 推进到 production-smoke、是否生成了 tester 派发项。
   * recordDeploy 保持返回 Ticket 的旧签名；工具层用本方法拿到完整回执。
   */
  async recordDeployWithOutcome(
    ticketId: string,
    summary: string,
    actor = 'main',
    options: RecordDeployOptions = {},
  ): Promise<RecordDeployOutcome> {
    const text = String(summary ?? '').trim().slice(0, 4000)
    if (!text) throw new ServiceError('上线记录需要一段说明。', 422, 'empty_deploy_summary')
    const mainOverrideReason = normalizeMainOverrideReason(actor, options.mainOverrideReason)
    const overrideBypassed: string[] = []
    const allowOverride = (code: string): boolean => {
      if (!mainOverrideReason) return false
      overrideBypassed.push(code)
      return true
    }
    // #70 N1：artifactSha256 必须是 64 位十六进制（大小写不敏感，落盘统一小写）；格式不对直接 422。
    const rawArtifactSha256 = String(options.artifactSha256 ?? '').trim()
    const artifactSha256 = rawArtifactSha256.toLowerCase()
    if (rawArtifactSha256 && !/^[0-9a-f]{64}$/.test(artifactSha256)) {
      throw new ServiceError('artifactSha256 必须是 64 位十六进制 SHA-256（纯 64 位 hex，不含 0x 前缀）。', 422, 'artifact_sha256_invalid')
    }
    // 正常交付的部署必须走关键 deploy 节点；recordDeploy 只留给 hotfix/收编。
    const { state } = await this.store.snapshot()
    const deployTicket = this.getTicket(state, ticketId)
    // #106：节点子代理调用时，上线记录 actor 记该轮子会话（agentName + actorSessionId），不是 main。
    const nodeBinding = actor === 'node' ? this.sessionRoundBindingInState(state, options.actorSessionId) : undefined
    // #106（QA r1 P2-1）：服务层同样的节点门槛。handler 已经把门，这里再兜一层：
    // 节点子代理只能为自己绑定的票、且只在当前 production-deploy / release-rollback 节点写上线记录。
    if (actor === 'node') {
      if (!nodeBinding) throw new ServiceError('节点子代理写上线记录必须绑定在有效的节点轮次上。', 403, 'record_actor_unbound')
      if (nodeBinding.ticketId !== ticketId) throw new ServiceError('节点子代理只能为自己绑定的任务写上线记录。', 403, 'record_ticket_mismatch')
      if (nodeBinding.superseded) throw new ServiceError('本轮已被取代，不能写上线记录。', 409, 'round_superseded')
      if (!isReleaseDeployNode(deployTicket, nodeBinding.nodeId) || deployTicket.status !== nodeBinding.nodeId) {
        throw new ServiceError(
          `节点子代理只能在 release-flow 的 production-deploy / release-rollback 节点写上线记录；当前绑定节点「${nodeBinding.nodeId}」不能写 deployedAt / deployedRev。`,
          403,
          'record_deploy_node_forbidden',
        )
      }
    }
    const actorLabel = actor === 'node' ? (nodeBinding?.agentName ?? 'node') : actor
    // #70 C（v3.2）：审批是部署的前置事实（security r3 / code-review r7 的 M2 修复）——
    // 发版票（锚：release.plan / 发版身份）必须已有与当前 release.plan 匹配的 approved release.approval；
    // 普通 main override 不得绕过此闸门，失败时不写 deployed*/活动/不追发版记录/不自动推进。
    // v3.7（M9）：部署事实闸门 = 现行发版审批判据 +「曾在带门禁快照、现已无门禁」的单调标记；
    // 后者不进入 moveTicket / done 的判据（普通流程 done 不误伤）。
    const releaseGovernedForDeploy = ticketRequiresReleaseApprovalForDeploy(deployTicket, state.workflows)
    if (releaseGovernedForDeploy && !hasMatchingApprovedReleaseApproval(deployTicket)) {
      throw new ServiceError(
        '正式发布计划还没有得到用户批准（或 release.approval 与当前 release.plan 不匹配），不能记录上线；请先在审批节点完成发布审批（工作台用户批准，或 main 租约持有者用 alflow_move_ticket + overrideReason + userQuote 代批），再 alflow_record_deploy。',
        403,
        'release_approval_required',
      )
    }
    const deployStep = deployTicket.workflowSteps.find((s) => s.critical && s.evidence === 'deploy')
    if (deployStep) {
      const ref = deployTicket.nodeSessions?.[stepIdOf(deployStep)]
      // #102 审查 B2：superseded 且没有结果 = 关键部署节点没有执行过（补 finishedAt 不能把它当成已执行）。
      const deployNodeExecuted = !!ref?.finishedAt && !(ref.supersededAt && !ref.resultStatus)
      if (!deployNodeExecuted) {
        if (!allowOverride('deploy_node_required')) {
          throw new ServiceError(
            `票还有关键部署节点「${deployStep.title || stepIdOf(deployStep)}」未执行；main 如已按用户要求完成真实部署并掌握证据，可填写 overrideReason 直接记录。`,
            422,
            'deploy_node_required',
          )
        }
      }
    }
    const rev = String(options.rev ?? '').trim()
    if (!rev) {
      throw new ServiceError('上线记录必须提供实际部署的 commit（rev）；不能默认记当前 HEAD，否则会把后来的提交当成已部署版本。', 422, 'deploy_rev_required')
    }
    // #86 S5：rev 必须是 7–40 位 hex；校验先于 checkCommitOnMain 与任何写（不写票 / 活动 / 发版记录文档）。
    assertValidDeployRev(rev)
    const project = state.projects.find((p) => p.id === deployTicket.projectId)
    if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径。', 422, 'repo_not_set')
    const trunk = mainBranchOf(project)
    const onMain = await checkCommitOnMain({ repoPath: project.repoPath, commit: rev, mainBranch: trunk, fetchRemote: true })
    if (!onMain.ok) {
      if (!allowOverride('deploy_precondition')) {
        throw new ServiceError(`不能记录上线：${onMain.reason}`, 422, 'deploy_precondition')
      }
    }
    const resolved = onMain.resolvedCommit ?? rev
    // #86 S5：override / onMain 解析后的 commit 也必须是合法 hex，不能被绕过写进 deployedRev / markdown。
    assertValidDeployRev(resolved)
    // #70 D1（v3.2）：发版票（锚：release.plan / 发版身份，不再只看 workflowId）的 rev 必须等于
    // 发布准备登记的 release.plan.commit（可 override 留痕）。迁出到别的流程后仍生效（M2-B）。
    const planCommit = deployTicket.release?.plan?.commit
    if (releaseGovernedForDeploy && planCommit && resolved !== planCommit) {
      if (!allowOverride('deploy_commit_mismatch')) {
        throw new ServiceError(
          `实际部署 commit 与发布准备登记不一致（登记 ${planCommit.slice(0, 12)}，实际 ${resolved.slice(0, 12)}）；` +
            '请重新走发布准备，或填写 overrideReason 显式登记差异。',
          422,
          'deploy_commit_mismatch',
        )
      }
    }
    // #70 N1（v3.2）：发版票必须登记实际部署产物指纹（缺失也须显式 override 留痕）；锚同上。
    if (releaseGovernedForDeploy && !artifactSha256) {
      if (!allowOverride('artifact_sha256_required')) {
        throw new ServiceError(
          '发版票的 recordDeploy 必须提供实际部署产物 SHA-256（artifactSha256，64 位 hex），用于 production-smoke 的指纹闭环校验；' +
            '确实无法取得时请填写 overrideReason 显式登记差异。',
          422,
          'artifact_sha256_required',
        )
      }
    }
    if (deployTicket.worktree?.branch) {
      const branchHead = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${deployTicket.worktree.branch}`]).catch(() => undefined)
      if (branchHead) {
        const contains = await runGit(project.repoPath, ['merge-base', '--is-ancestor', branchHead, resolved])
          .then(() => true)
          .catch(() => false)
        if (!contains) {
          if (!allowOverride('deploy_missing_ticket_commit')) {
            throw new ServiceError(
              `不能记录上线：部署 commit ${resolved.slice(0, 12)} 不包含任务分支 ${deployTicket.worktree.branch}（${branchHead.slice(0, 12)}）的提交。`,
              422,
              'deploy_missing_ticket_commit',
            )
          }
        }
      }
    }
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      // #70 C（v3.2）：最终落盘前再复查一次审批仍与当前 plan 匹配（防 TOCTOU / 并发重写 approval）。
      // v3.7（M9）：同一事务内复查也走部署事实闸门（含 releaseGateSeen 兜底）。
      if (ticketRequiresReleaseApprovalForDeploy(current, state.workflows) && !hasMatchingApprovedReleaseApproval(current)) {
        throw new ServiceError(
          '正式发布计划还没有得到用户批准（或 release.approval 在落盘前已失效），不能记录上线。',
          403,
          'release_approval_required',
        )
      }
      const override = overrideAudit(mainOverrideReason, overrideBypassed)
      current.deployedAt = this.now()
      current.deployedRev = resolved
      current.deployedBranch = trunk
      if (artifactSha256) current.deployedArtifactSha256 = artifactSha256
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'deploy',
        actor: actorLabel,
        text:
          `上线记录（${actor === 'main' ? 'main 直接执行' : `节点子代理 ${actorLabel}`}）：` +
          `rev=${resolved} branch=${trunk} ancestorOf=${onMain.mainRef ?? trunk}` +
          (options.artifactMd5 ? ` md5=${options.artifactMd5}` : '') +
          (artifactSha256 ? ` sha256=${artifactSha256}` : '') +
          (options.environment ? ` env=${options.environment}` : '') +
          `；${text}` +
          (override ? `（main 授权覆盖：${override.reason}；绕过：${override.bypassed.join('、') || '无'}）` : ''),
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
        ...(nodeBinding ? { nodeId: nodeBinding.nodeId, round: nodeBinding.round } : {}),
        ...(override ? { mainOverride: override } : {}),
      })
      ticket = current
    })
    // #70 D2：发版记录文档存在时追加「实际部署」行；不存在不创建（文档在主仓 / 票可能在子仓，避免写错地方）。
    if (artifactSha256) await this.appendReleaseDeployRecord(ticket, project, resolved, artifactSha256)
    // #72：release-flow 的 production-deploy 记完部署就自动推进到 production-smoke 并派发 tester。
    // 其它流程 / 节点（以及非 production-deploy 的 record_deploy）行为不变：不产生 autoAdvance 回执。
    if (ticket.workflowId === 'release-flow' && ticket.status === 'production-deploy') {
      // #106：发版节点子代理调用 record_deploy：先把它绑定的 production-deploy 轮次结算为 completed（source=node），
      // 再做 #72 自动推进；否则 moveTicket 会把仍开着的轮次标成 superseded。
      if (actor === 'node') {
        await this.settleProductionDeployRoundForNode(ticketId, options.actorSessionId, text, resolved)
      }
      const autoAdvance = await this.autoAdvanceAfterReleaseDeploy(ticketId, resolved, options.actorSessionId)
      this.triggerReleaseDeployReconcile(ticketId)
      return { ticket: autoAdvance.ticket, autoAdvance: autoAdvance.info }
    }
    this.triggerReleaseDeployReconcile(ticketId)
    return { ticket }
  }

  /** #102 · C：record_deploy 成功后触发发版事实对账（宿主注入）。失败只告警，不影响 deploy 记录。 */
  private triggerReleaseDeployReconcile(ticketId: string): void {
    if (!this.releaseDeployReconciler) return
    try {
      this.releaseDeployReconciler(ticketId)
    } catch (error) {
      console.warn(`[alflow-workbench] record_deploy 后触发发版对账失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * #106：发版节点子代理调用 alflow_record_deploy 后，先把当前 production-deploy 轮次结算为 completed
   * （source=node，actorSessionId 指向本轮绑定会话），再走 #72 的 move + tester 派发，
   * 避免 moveTicket 把还没结算的轮次标成 superseded。调用方不是本轮绑定会话则不动。
   */
  private async settleProductionDeployRoundForNode(
    ticketId: string,
    actorSessionId: string | undefined,
    summary: string,
    rev: string,
  ): Promise<void> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const ref = ticket.nodeSessions?.['production-deploy']
    if (!actorSessionId || !ref || ref.sessionId !== actorSessionId) return
    if (ref.finishedAt || ref.supersededAt) return
    // 故意不传 verdict：recordResult 对非 gate 的 pass 会自动流转；这里必须留到 #72 的
    // autoAdvanceAfterReleaseDeploy 统一 move + 派 tester，避免双推进（autoAdvance 找不到边）。
    await this.recordResult(
      {
        ticketId,
        nodeId: 'production-deploy',
        round: ref.round,
        status: 'completed',
        summary,
        rev,
      },
      { source: 'node', actorSessionId },
    )
  }

  /**
   * #72：record_deploy 成功后 release-flow 的引擎层自动推进。
   * - 只匹配 release-flow 的 production-deploy（其它流程 / 节点不碰）；
   * - 沿用 release-approval 已通过的发布授权，不再要求 main 传 overrideReason；
   * - 自动 move 后必须留下 production-smoke 的 tester 派发工作项（即使 autoDispatch=false 也要）；
   * - 失败不吞 deploy 记录：deploy 已落盘，自动推进失败只放进 autoAdvance.warning。
   */
  private async autoAdvanceAfterReleaseDeploy(
    ticketId: string,
    rev: string,
    actorSessionId?: string,
  ): Promise<{ ticket: Ticket; info: DeployAutoAdvanceInfo }> {
    const fromNodeId = 'production-deploy'
    const toNodeId = 'production-smoke'
    const base = { fromNodeId, toNodeId, moved: false }
    const snapshot = await this.store.snapshot()
    let before = this.getTicket(snapshot.state, ticketId)
    // 票没有编排会话时，把刚调用 record_deploy 的 main 会话补上：moveTicket 的 destination
    // 派发项与 worker 的 startNodeSubagent 都要靠 ticket.sessionId。
    if (!before.sessionId && actorSessionId) {
      await this.store.update((state) => {
        const current = this.getTicket(state, ticketId)
        // 中-1（代码审查 r6）：只有调用方属于本票项目（项目 main / 绑本项目未归档票）才补写；
        // 别的项目 main 不能借 record_deploy 把 ticket.sessionId 改成自己。
        if (!current.sessionId && this.callerBelongsToProjectInState(state, current.projectId, actorSessionId)) {
          current.sessionId = actorSessionId
        }
      })
      before = this.getTicket((await this.store.snapshot()).state, ticketId)
    }
    const edge = outgoingEdges(before.status, before.workflowEdges).find((e) => e.to === toNodeId && e.kind !== 'reject')
    if (!edge) {
      return { ticket: before, info: { ...base, warning: `release-flow 的 ${fromNodeId} 没有到 ${toNodeId} 的正向边，未自动推进。` } }
    }
    const sourceStep = findStep(before.workflowSteps, before.status)
    const destinationStep = findStep(before.workflowSteps, toNodeId)
    // 沿用已有授权：能走到 production-deploy 的票已经过 release-approval；record_deploy 成功 = 上线完成。
    // 正常 release-flow v2 的 production-smoke 是普通正向边，直接 move；旧快照若还带 host 发布器门禁
    // （requiresReleaseApproval / requiresReleaseLive / requiresReleasePlan 等），失败后沿用已通过的
    // 用户发布授权重试一次（mainOverride 留痕），不要求调用方再填 overrideReason。
    const autoBypass = ['release_approval_required', 'release_plan_missing', 'release_not_live', 'critical_node_not_completed', 'critical_node_verdict_missing']
    const reason = `alflow_record_deploy 成功（rev=${rev.slice(0, 12)}）：自动推进 ${fromNodeId} → ${toNodeId}，并派发 tester`
    const verdict = sourceStep?.gate === true ? ('pass' as const) : undefined
    const authorizationRetry = `沿用已通过的用户发版授权（release-approval）：alflow_record_deploy 已成功记录实际部署 rev=${rev.slice(0, 12)}，引擎层自动推进 ${fromNodeId} → ${toNodeId}，不要求调用方再填 overrideReason。`
    let movedTicket!: Ticket
    let autoOverrideReason: string | undefined
    try {
      movedTicket = (await this.moveTicket({
        ticketId, to: toNodeId, actor: 'host', reason,
        ...(verdict ? { verdict } : {}),
      })).ticket
    } catch (firstError) {
      const code = firstError instanceof ServiceError ? firstError.code : ''
      if (code && autoBypass.includes(code)) {
        try {
          movedTicket = (await this.moveTicket({
            ticketId, to: toNodeId, actor: 'main', reason,
            ...(verdict ? { verdict } : {}),
            mainOverrideReason: authorizationRetry,
          })).ticket
          autoOverrideReason = authorizationRetry
        } catch (retryError) {
          return { ticket: this.getTicket((await this.store.snapshot()).state, ticketId), info: { ...base, warning: `自动流转 ${fromNodeId} → ${toNodeId} 失败：${retryError instanceof Error ? retryError.message : String(retryError)}` } }
        }
      } else {
        return { ticket: this.getTicket((await this.store.snapshot()).state, ticketId), info: { ...base, warning: `自动流转 ${fromNodeId} → ${toNodeId} 失败：${firstError instanceof Error ? firstError.message : String(firstError)}` } }
      }
    }
    // 确保 production-smoke 的 tester 派发项存在。moveTicket 在 autoDispatch=false / 未配编排会话 /
    // 风险节点时不会建 dispatch 项；release-flow 的票常以 autoDispatch=false 建票，必须显式补。
    let item = await this.findActiveDeployDispatch(ticketId, toNodeId)
    if (!item) {
      try {
        await this.queueDispatch({
          ticketId, nodeId: toNodeId, actor: 'host',
          ...(movedTicket.sessionId ? { orchestratorSessionId: movedTicket.sessionId } : {}),
        })
      } catch (error) {
        const warning = `已自动流转到 ${toNodeId}，但派发项排队失败：${error instanceof Error ? error.message : String(error)}`
        return { ticket: this.getTicket((await this.store.snapshot()).state, ticketId), info: { ...base, moved: true, warning, hint: DEPLOY_AUTO_ADVANCE_FALLBACK_HINT } }
      }
      item = await this.findActiveDeployDispatch(ticketId, toNodeId)
    }
    try {
      await this.markAutoAdvanced(ticketId, { fromNodeId, toNodeId, at: this.now(), deadlineAt: this.now() + AUTO_ADVANCE_DISPATCH_TIMEOUT_MS })
    } catch { /* 展示标记只是兼容信息；标记失败不影响已完成的流转 / 派发 */ }
    const latest = this.getTicket((await this.store.snapshot()).state, ticketId)
    const info: DeployAutoAdvanceInfo = {
      ...base,
      moved: true,
      ...(autoOverrideReason ? { overrideUsed: true } : {}),
      ...(item
        ? { dispatch: { nodeId: toNodeId, ...(destinationStep?.assigneeRole ? { role: destinationStep.assigneeRole } : {}), itemId: item.id, dedupeKey: item.dedupeKey, kind: item.kind, state: item.state, availableAt: item.availableAt } }
        : { warning: `已自动流转到 ${toNodeId}，但没有找到 production-smoke 的派发项（可能需要 main 手动 alflow_dispatch）。` }),
      hint: DEPLOY_AUTO_ADVANCE_FALLBACK_HINT,
    }
    return { ticket: latest, info }
  }

  private async findActiveDeployDispatch(ticketId: string, nodeId: string): Promise<WorkObligation | undefined> {
    const { state } = await this.store.snapshot()
    return (state.obligations ?? []).find((entry) =>
      entry.ticketId === ticketId && entry.nodeId === nodeId
      && (entry.kind === 'dispatch' || entry.kind === 'recover')
      && isActiveObligation(entry))
  }

  /** #70 D2：把实际部署 commit + 产物 SHA-256 追加进 docs/releases/<version>.md 的「上线执行记录」段落。 */
  private async appendReleaseDeployRecord(
    ticket: Ticket,
    project: Project,
    rev: string,
    sha256: string,
  ): Promise<void> {
    // #70 M1（代码审查 r5）：record_deploy 发生在 production-deploy 节点，此时 releaseRecord / completion 都还不存在
    //（两者只能迁 done 时写入）。版本号改用 expectedReleaseVersion：completion → releaseRecord → 标题 / 描述里的版本号（含 site- 前缀）。
    const version = expectedReleaseVersion(ticket)
    if (!version || !project.repoPath) return
    const safe = String(version).replace(/[^\w.+-]/g, '_').slice(0, 120)
    if (!safe) return
    const file = join(project.repoPath, 'docs', 'releases', `${safe}.md`)
    const marker = `- 实际部署：${rev} · 产物 SHA-256：${sha256}`
    let content: string
    try {
      content = await readFile(file, 'utf8')
    } catch {
      return
    }
    if (content.includes(marker)) return
    const line = `${marker} · ${new Date(this.now()).toISOString()}`
    const heading = '## 上线执行记录'
    const at = content.indexOf(heading)
    let next: string
    if (at >= 0) {
      const lineEnd = content.indexOf('\n', at)
      if (lineEnd < 0) next = `${content}\n${line}\n`
      else {
        // 跳过标题后的一个空行，把新行放到段落开头。
        let insertAt = lineEnd + 1
        if (content.slice(insertAt, insertAt + 1) === '\n') insertAt += 1
        next = `${content.slice(0, insertAt)}${line}\n${content.slice(insertAt)}`
      }
    } else {
      next = content.endsWith('\n') ? `${content}${line}\n` : `${content}\n${line}\n`
    }
    try {
      await writeFile(file, next, 'utf8')
    } catch {
      // 文档追加是 best-effort：写不进去不影响已经落盘的上线记录。
    }
  }

  /** 记录某个节点的子代理引用（M4 用）。 */
  async recordNodeSession(ticketId: string, nodeId: string, ref: Omit<NodeSessionRef, 'startedAt'>): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      current.nodeSessions ??= {}
      const prev = current.nodeSessions[nodeId]
      if (prev) archiveRound(current, nodeId, prev)
      current.nodeSessions[nodeId] = { ...ref, startedAt: this.now() }
      current.updatedAt = this.now()
      ticket = current
    })
    return ticket
  }

  /**
   * 把找回的历史轮次记进 nodeHistory（host 给老票补用）：同一节点同一轮幂等；
   * 如果它就是当前最新一轮则不记（最新一轮在 nodeSessions 里）。
   */
  async rememberNodeRound(ticketId: string, round: NodeRound): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.nodeSessions?.[round.nodeId]?.round !== round.round) archiveRound(current, round.nodeId, round)
      ticket = current
    })
    return ticket
  }

  /**
   * 追加一条提炼后的本机执行记录。executionRecords 是设备本地字段，
   * 不改 ticket.updatedAt，也不会由同步 serializer 上传到云端。
   */
  async recordExecutionRecord(ticketId: string, record: ExecutionRecord): Promise<boolean> {
    return (await this.recordExecutionRecords(ticketId, [record])) > 0
  }

  /** 批量追加重放 / 快照得到的提炼执行记录；按稳定 id 幂等去重。 */
  async recordExecutionRecords(ticketId: string, records: ExecutionRecord[]): Promise<number> {
    if (!records.length) return 0
    let changed = false
    await this.store.update((state) => {
      // #39：mutator 内按 id 从 draft 重新取票；不持有跨快照的旧 Proxy。
      const current = state.tickets.find((item) => item.id === ticketId)
      if (!current) return
      let onInvalid: ((detail: InvalidExecutionRecordDetail) => void) | undefined
      changed = appendExecutionRecords(current, records, onInvalid)
    })
    return changed ? records.length : 0
  }

  /** 保存其它设备经实时流送达的执行状态；同样只落本机。 */
  async recordRemoteExecutionStatus(ticketId: string, status: RemoteExecutionStatus): Promise<boolean> {
    let changed = false
    await this.store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticketId)
      if (!current) return
      changed = applyRemoteExecutionStatus(current, status)
    })
    return changed
  }

  /**
   * 手动结束一轮：会话已经不在宿主里（Harness 重启 / 一次性子代理跑完没回写 / 崩溃），
   * 但 nodeSessions 里没有 finishedAt，UI 会一直显示「运行中」。只改这一轮的结束标记，不动任务状态。
   */
  async finishNodeRound(ticketId: string, nodeId: string, note?: string): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref) throw new ServiceError(`节点 ${nodeId} 还没有派发记录。`, 404, 'node_not_dispatched')
      if (ref.finishedAt) {
        ticket = current
        return
      }
      const text = String(note ?? '').trim().slice(0, 4000) || '会话已停止，未回写结果（手动标记结束）'
      ref.finishedAt = this.now()
      markRoundSuperseded(ref, ref.finishedAt)
      delete ref.stuckAt
      delete ref.stuckReason
      ref.summary = text
      // M31-B2：手动标记结束 = 这一轮已经有人处理，清掉自动续跑标记，避免 watchdog 再报「没有生效」。
      delete ref.interruptedAt
      delete ref.autoResume
      if (!Object.values(current.nodeSessions ?? {}).some((other) => !other.finishedAt && !other.interruptedAt && !other.supersededAt)) {
        current.executionState = 'idle'
      }
      current.updatedAt = this.now()
      // agent 留言不受「节点结束」影响：它要等用户自己看。
      resolveRoundInbox(state, ticketId, nodeId, ref.round)
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'user',
        text: `手动标记节点「${nodeId}」第 ${ref.round} 轮结束：${text}`,
      })
      ticket = current
    })
    return ticket
  }

  /** 用户点击「继续执行」后恢复节点轮次状态并留痕。 */
  async resumeNodeRound(
    ticketId: string,
    nodeId: string,
    input: { via: 'subagent' | 'main_fallback'; sessionId: string; detail?: string },
  ): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (ref && !ref.finishedAt && !ref.supersededAt) {
        if (input.via === 'subagent') {
          ref.state = 'running'
          delete ref.interruptedAt
          delete ref.stuckAt
          delete ref.stuckReason
          delete ref.autoResume
        }
        resolveRoundInbox(state, ticketId, nodeId, ref.round)
      }
      current.waitReason = undefined
      current.updatedAt = this.now()
      const short = shortSessionId(input.sessionId)
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: 'user',
        nodeId,
        ...(ref ? { round: ref.round } : {}),
        text:
          input.via === 'subagent'
            ? `继续执行节点「${nodeId}」→ 原运行子代理（${short}）`
            : `继续执行节点「${nodeId}」：原会话无法直接恢复，已自动转交创建者 main（${short}）${input.detail ? `（${input.detail}）` : ''}`,
      })
      ticket = current
    })
    return ticket
  }

  /**
   * 目标模式 / 续行把会话重新拉起后，把 ended_no_result 的轮次恢复为 running。
   * 和 resumeNodeRound 的区别：这里不写「继续执行」活动，只做状态修复，供模式巡检复用。
   */
  async markNodeRunning(ticketId: string, nodeId: string, sessionId: string): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (ref && !ref.finishedAt && !ref.supersededAt
        && (ref.state === 'ended_no_result' || ref.state === 'interrupted')) {
        ref.state = 'running'
        if (sessionId) ref.sessionId = sessionId
        delete ref.interruptedAt
        delete ref.stuckAt
        delete ref.stuckReason
        delete ref.hostDispatchError
        current.executionState = 'running'
        current.updatedAt = this.now()
      }
      ticket = current
    })
    return ticket
  }

  /**
   * Runtime recovery failed before/while proving delivery. The workflow round
   * must stop claiming to be running even though the Agent is no longer live.
   * Unlike markNodeInterrupted(), this does not consume the legacy one-shot
   * auto-resume counter: durable RuntimeStore owns the retry decision.
   */
  async markNodeRecoveryInterrupted(
    ticketId: string,
    nodeId: string,
    input: { round?: number; sessionId?: string; reason: string; now?: number },
  ): Promise<{ marked: boolean; round?: number }> {
    let marked = false
    let round: number | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref || ref.finishedAt || ref.supersededAt || current.status !== nodeId) return
      if (input.round !== undefined && ref.round !== input.round) return
      if (input.sessionId && ref.sessionId && ref.sessionId !== input.sessionId) return
      const reason = input.reason.trim().slice(0, 500)
      if (ref.state === 'interrupted' && ref.interruptedAt && ref.hostDispatchError === reason) return
      const at = input.now ?? this.now()
      ref.state = 'interrupted'
      ref.interruptedAt = at
      ref.hostDispatchError = reason
      current.executionState = 'idle'
      current.updatedAt = at
      marked = true
      round = ref.round
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        round: ref.round,
        text: `节点「${nodeId}」第 ${ref.round} 轮运行恢复未完成：${reason}。轮次已标为中断，不再显示为运行中。`,
      })
    })
    return { marked, ...(round !== undefined ? { round } : {}) }
  }

  // ── M4：编排 ──

  // ── M6：合并 ──

  // ── M10-C：收件箱（M31 起不再生成停滞提醒） ──

  /**
   * M23 收件箱迁移：补 projectId；归档项目 / 孤儿（票已删）/ 过期（7 天）/ 历史停滞提醒标已读。
   * M31：停止生成 task_stuck 后，历史未读的 task_stuck / task_timeout 一并标已读（不物理删除，已读历史保留）。
   * 启动时跑一次；没有要改的就不写盘。
   */
  async migrateInbox(options: { now?: number; unknownEffects?: import('./message-lifecycle').UnknownEffectFact[] } = {}): Promise<{ backfilled: number; read: number; report: InboxMigrationReport }> {
    const now = options.now ?? this.now()
    const report: InboxMigrationReport = {
      at: now, totalLegacy: 0, keptUser: 0, withdrawn: 0, movedToMain: 0, movedToLog: 0,
      generatedUserFacts: 0, unknown: 0, keptRead: 0, reasons: {},
    }
    let backfilled = 0
    const read = 0
    await this.store.update((state) => {
      const already = state.inboxMigrationVersion === 1
      const legacy = (state.inbox ?? []).filter((e) => !e.messageType || !e.recipient)
      if (!legacy.length) {
        if (already) return false
        // 没有旧记录也做一次当前事实补齐并标记版本。
        const rec = reconcileMessagesInState(state, { now, generate: true, ...(options.unknownEffects ? { unknownEffects: options.unknownEffects } : {}) })
        report.generatedUserFacts = rec.generated
        state.inboxMigrationVersion = 1
        state.inboxMigrationReport = JSON.parse(JSON.stringify(report)) as InboxMigrationReport
        return true
      }
      report.totalLegacy = legacy.length
      const archivedProjects = new Set(state.projects.filter((p) => p.archived).map((p) => p.id))
      const byTicket = new Map(state.tickets.map((t) => [t.id, t]))
      const byId = new Map(legacy.map((e) => [e.id, e]))
      const bump = (key: string): void => { report.reasons[key] = (report.reasons[key] ?? 0) + 1 }
      // 每票每 kind 最近一条未读留言（只有它可能保留为用户待办）。
      const latestUnread = new Map<string, string>()
      for (const e of legacy) {
        if (e.type !== 'agent_message' || (e.kind !== 'review' && e.kind !== 'feedback') || e.read || !e.ticketId) continue
        const key = `${e.ticketId}:${e.kind}`
        const prev = byId.get(latestUnread.get(key) ?? '')
        if (!prev || e.createdAt >= prev.createdAt) latestUnread.set(key, e.id)
      }
      for (const e of legacy) {
        const ticket = e.ticketId ? byTicket.get(e.ticketId) : undefined
        const projectId = e.projectId ?? ticket?.projectId
        if (!e.projectId && ticket?.projectId) {
          e.projectId = ticket.projectId
          backfilled++
        }
        const project = state.projects.find((p) => p.id === (ticket?.projectId ?? projectId))
        const projectArchived = (!!projectId && archivedProjects.has(projectId)) || (!!ticket && archivedProjects.has(ticket.projectId))
        const archived = ticket?.archived === true
        const step = ticket?.workflowSteps.find((s) => s.id === ticket.status)
        let gateKind: 'acceptance' | 'release_approval' | undefined
        if (ticket && step?.approvalBy === 'user') gateKind = step.approvalKind === 'release' ? 'release_approval' : 'acceptance'
        const openQuestions = (ticket?.openQuestions ?? []).filter((q) => !q.resolvedAt && !q.repliedAt)
        const latestId = e.type === 'agent_message' && (e.kind === 'review' || e.kind === 'feedback') && e.ticketId
          ? latestUnread.get(`${e.ticketId}:${e.kind}`) : undefined
        const cls = classifyLegacyInbox({
          type: e.type,
          detail: e.detail,
          ...(e.kind ? { kind: e.kind } : {}),
          ...(e.reason ? { reason: e.reason } : {}),
          ...(e.dedupeKey ? { dedupeKey: e.dedupeKey } : {}),
          ...(e.title ? { title: e.title } : {}),
          actor: e.actor,
          ...(e.degradedFrom ? { degradedFrom: e.degradedFrom } : {}),
          ...(e.ticketId ? { ticketId: e.ticketId } : {}),
          ...(e.projectId ? { projectId: e.projectId } : {}),
        }, {
          ...(e.ticketId ? { ticketExists: !!ticket } : {}),
          ...(ticket ? { ticketFinal: isFinalStatus(ticket.status), ticketArchived: archived } : {}),
          projectArchived,
          ...(ticket ? { hasOpenQuestion: openQuestions.length > 0 } : {}),
          ...(gateKind ? { gateKind } : {}),
          isLatestReview: latestId === undefined ? true : latestId === e.id,
          hasPendingReleasePlan: !!ticket?.release?.plan,
        })
        const originalType = e.type
        e.migratedFrom = originalType
        e.legacyMigratedAt = now
        e.messageType = cls.messageType
        e.recipient = cls.recipient
        e.resolveCondition = cls.resolveCondition
        e.revision = Math.max(1, e.revision ?? 1)
        e.updatedAt = e.updatedAt ?? e.createdAt
        e.source = e.source ?? { actor: e.actor || 'host', producer: 'migrateLegacy' }
        if (cls.legacyReason) e.reason = e.reason ?? cls.legacyReason
        delete e.whatUserMustDo
        delete e.action
        if (cls.recipient === 'user') {
          e.status = cls.status
          if (cls.status === 'pending') {
            let factKey: string | undefined
            if (e.messageType === 'user.question' && ticket) {
              const q = openQuestions.find((item) => e.detail.includes(item.question.slice(0, 20))) ?? openQuestions[0]
              if (!q) {
                e.status = 'withdrawn'
                e.resolutionReason = 'no_open_question'
              } else {
                factKey = QUESTION_FACT(ticket.id, q.id)
                e.nodeId ??= q.nodeId
                // #141：存量迁移也按真实问题文本回填 title / whatUserMustDo / detail（read 保留原值）。
                const copy = questionHostCopy(ticket.number, q.question)
                e.title = copy.title
                e.detail = copy.detail
                e.whatUserMustDo = copy.whatUserMustDo
                e.action = cls.action
              }
            } else if (e.messageType === 'user.acceptance' && ticket) {
              factKey = ACCEPTANCE_FACT(ticket.id)
              const copy = acceptanceHostCopy(ticket)
              e.title = copy.title
              e.whatUserMustDo = copy.whatUserMustDo
              e.action = cls.action
              e.nodeId ??= ticket.status
            } else if (e.messageType === 'user.release_approval' && ticket) {
              factKey = RELEASE_APPROVAL_FACT(ticket.id, ticket.release?.plan?.id ?? '')
              const copy = releaseApprovalHostCopy(ticket, ticket.release?.plan?.id ?? '', ticket.release?.plan?.commit ?? '')
              e.title = copy.title
              e.whatUserMustDo = copy.whatUserMustDo
              e.action = cls.action
              e.nodeId ??= ticket.status
            } else if ((e.messageType === 'user.review' || e.messageType === 'user.confirm') && e.ticketId) {
              factKey = `ticket:${e.ticketId}:${e.messageType === 'user.review' ? 'review' : 'confirm'}:${e.nodeId ?? ticket?.status ?? 'current'}`
              e.whatUserMustDo = cls.whatUserMustDo ?? defaultWhatUserMustDo(e.messageType)
              e.action = cls.action
            } else {
              factKey = `ticket:${e.ticketId ?? e.projectId ?? 'global'}:${e.messageType}:${e.id}`
              if (e.messageType === 'user.effect_confirm' || e.messageType === 'user.question') {
                e.whatUserMustDo = cls.whatUserMustDo ?? defaultWhatUserMustDo(e.messageType)
                e.action = cls.action
              }
            }
            if (e.status === 'pending' && (!e.whatUserMustDo || !e.action)) {
              e.status = 'withdrawn'
              e.resolutionReason = 'incomplete_user_fact'
            }
            e.factKey = factKey ?? `legacy:${e.id}`
            // 同一 fact 只保留一条有效 pending（已有 canonical 或先迁移的同 fact 记录优先，旧记录保留为历史）。
            if (e.status === 'pending' && (state.inbox ?? []).some((other) => other.id !== e.id
              && other.recipient === 'user' && other.messageType === e.messageType && other.factKey === e.factKey
              && (other.status ?? 'pending') === 'pending')) {
              e.status = 'withdrawn'
              e.resolutionReason = 'superseded_by_current_fact'
            }
            if (e.status === 'pending') {
              report.keptUser++
              if (e.read) report.keptRead++
            } else {
              report.withdrawn++
              e.resolvedAt ??= now
              e.resolutionReason ??= cls.reason
            }
            bump(e.status === 'pending' ? `kept:${e.messageType}` : `withdrawn:${e.messageType}`)
          } else {
            e.factKey = `legacy:${e.id}`
            e.resolvedAt ??= now
            e.resolutionReason ??= cls.reason
            report.withdrawn++
            bump(`withdrawn:${e.messageType}`)
          }
        } else if (cls.recipient === 'main') {
          e.status = cls.status === 'pending' ? 'pending' : 'resolved'
          e.factKey = e.messageType === 'main.result_missing'
            ? (e.dedupeKey ?? `ticket:${e.ticketId ?? e.projectId ?? 'global'}:result-missing:${e.nodeId ?? 'current'}:${e.round ?? 'latest'}:${e.reason ?? 'missing_result'}`)
            : e.messageType === 'main.env_failed' && e.ticketId
              ? `ticket:${e.ticketId}:env-failed`
              : e.messageType === 'main.disk_usage'
                ? `project:${e.projectId ?? 'global'}:disk-usage`
                : e.messageType === 'main.env_template_hint' && e.dedupeKey ? e.dedupeKey : `legacy:${e.id}`
          if (e.status === 'pending') {
            report.movedToMain++
          } else {
            e.resolvedAt ??= now
            e.resolutionReason ??= cls.reason
            report.withdrawn++
          }
          bump(`main:${e.messageType}`)
        } else {
          e.recipient = 'log'
          e.status = 'resolved'
          e.factKey = `legacy:${e.id}`
          e.resolvedAt ??= now
          e.resolutionReason ??= 'migrated_log'
          report.movedToLog++
          if (e.messageType === 'log.unknown_legacy') report.unknown++
          bump(`log:${e.messageType}`)
        }
        if (!e.factKey) e.factKey = `legacy:${e.id}`
      }
      // 当前有效事实补齐（每条 fact 一条、确定性 id）；旧记录与新事实同 fact 时按 factKey 合并。
      const rec = reconcileMessagesInState(state, { now, generate: true, ...(options.unknownEffects ? { unknownEffects: options.unknownEffects } : {}) })
      report.generatedUserFacts = rec.generated
      state.inboxMigrationVersion = 1
      report.at = now
      state.inboxMigrationReport = JSON.parse(JSON.stringify(report)) as InboxMigrationReport
      return true
    }, { shouldCommit: (value) => value === true })
    return { backfilled, read, report }
  }
  /**
   * M31：自动续跑候选（纯领域、可单测）。
   * 条件：票 / 项目未归档、票非终态、当前节点就是这一轮、已绑定子会话、未回写、开始超过 grace。
   * 默认只返回还能自动续跑的（没计数过）；includeExhausted=true 时把「已经自动续跑 1 次」的也带出来，
   * host 用它写「已自动续跑 1 次仍未完成」的用户提醒（AC74）。
   */
  async listAutoResumeCandidates(
    options: { now?: number; graceMs?: number; includeExhausted?: boolean } = {},
  ): Promise<AutoResumeCandidate[]> {
    const now = options.now ?? this.now()
    const graceMs = options.graceMs ?? AUTO_RESUME_GRACE_MS
    const includeExhausted = options.includeExhausted === true
    const { state } = await this.store.snapshot()
    const archivedProjects = new Set(state.projects.filter((p) => p.archived).map((p) => p.id))
    const out: AutoResumeCandidate[] = []
    for (const ticket of state.tickets) {
      if (ticket.archived || isFinalStatus(ticket.status)) continue
      if (archivedProjects.has(ticket.projectId)) continue
      // P2：用户正在决策（waiting_human）时自动重跑会覆盖人的选择，不自动；已有的收件箱决策提醒继续保留。
      if (ticket.waitReason === 'waiting_human') continue
      // 只看当前节点：历史轮次 / 别的节点不自动续跑。
      const ref = ticket.nodeSessions?.[ticket.status]
      if (!ref?.sessionId || ref.finishedAt) continue
      // 已被 host 判定为运行时中断的轮次：已经确认会话死了，不需要再等启动 grace。
      if (!ref.interruptedAt && now - ref.startedAt < graceMs) continue
      const step = findStep(ticket.workflowSteps, ticket.status)
      if (!step) continue
      const exhausted = (ref.autoResume?.count ?? 0) >= AUTO_RESUME_MAX
      if (exhausted && !includeExhausted) continue
      out.push({ ticketId: ticket.id, nodeId: ticket.status, ref, ticket, step, exhausted })
    }
    return out.sort((a, b) => a.ref.startedAt - b.ref.startedAt || a.ticketId.localeCompare(b.ticketId))
  }

  /**
   * M32：启动恢复清单候选（纯领域、可单测）。
   * 三类「重启后该继续、但 host 不知道怎么继续」的票：
   * 1) 当前节点最新一轮已结束、但没有 result（待回写）；
   * 2) 当前节点没有在跑的轮次（没派发，或那一轮已结束但票没流转）→ 待推进；
   * 3) 已派发但还没绑定子会话 → 待绑定（自动续跑要求已绑定，原本两条通道都看不见）。
   * 排除：归档项目 / 票、终态、blocked、waiting_human、needsMapping、当前轮已经自动续跑过（autoResume 计数）。
   * 有会话且未结束的轮次交给 M31 自动续跑 / settlement，不在这份清单里重复。
   * host 只列清单，不改状态；排序按最近活动倒序（刚重启后先看最近在做的票）。
   */
  async listStartupRecoveryCandidates(): Promise<StartupRecoveryCandidate[]> {
    const now = this.now()
    const { state } = await this.store.snapshot()
    const archivedProjects = new Set(state.projects.filter((p) => p.archived).map((p) => p.id))
    // result 活动 → 判断某一轮是否已经回写（手动 finishNodeRound 只写 comment，不写 result）。
    const resultActivities = new Map<string, Activity[]>()
    // 最近一次「迁入某个节点」的时间 → 判断 nodeSessions 里的 ref 是不是当前这次访问留下的（打回重做后是老 ref）。
    const enteredAt = new Map<string, number>()
    for (const activity of state.activities) {
      if (activity.type === 'result' && activity.ticketId && activity.from) {
        const list = resultActivities.get(activity.ticketId) ?? []
        list.push(activity)
        resultActivities.set(activity.ticketId, list)
      }
      if (activity.type === 'transition' && activity.ticketId && activity.to) {
        const key = `${activity.ticketId}:${activity.to}`
        enteredAt.set(key, Math.max(enteredAt.get(key) ?? 0, activity.at))
      }
    }
    const out: StartupRecoveryCandidate[] = []
    for (const ticket of state.tickets) {
      if (ticket.archived || isFinalStatus(ticket.status) || ticket.status === 'blocked') continue
      if (archivedProjects.has(ticket.projectId)) continue
      if (ticket.waitReason === 'waiting_human') continue
      // 节点已被模板删除：dispatch 会直接失败，交给重新映射，不列进待推进。
      if (ticket.needsMapping) continue
      const nodeId = ticket.status
      // #55 R3-1：启动恢复清单用同一候选口径（票 sessionId ?? 项目 main），否则有项目 main 的票仍被当成无主。
      const orchestratorSession = orchestratorCandidate(
        ticket,
        state.projects.find((p) => p.id === ticket.projectId),
        { implicitInherit: implicitInheritEnabled(state.settings) },
      )
      const ref = ticket.nodeSessions?.[nodeId]
      // 打回重做后 nodeSessions 里可能留着上一次访问的 ref：只有这次访问留下的才算「当前轮次」。
      const entered = enteredAt.get(`${ticket.id}:${nodeId}`)
      const refIsCurrent = !!ref && (entered === undefined || ref.startedAt >= entered)
      // 已经自动续跑过（count>0）的票不重复列：那条链由 host 的续跑指令接管（只算当前轮次）。
      if (refIsCurrent && ref?.autoResume?.count) continue
      const step = findStep(ticket.workflowSteps, nodeId)
      const nodeTitle = step?.title || step?.name || stepIdOf(step) || nodeId
      if (ref && !ref.finishedAt) {
        // 有会话 = 正在跑，交给自动续跑 / settlement；不是当前访问留下的旧 ref 也不列。
        if (!refIsCurrent || ref.sessionId) continue
        // 已派发但还没绑定：给启动 grace，避免把正在 bind 的轮次误判成停滞。
        if (now - ref.startedAt < AUTO_RESUME_GRACE_MS) continue
        out.push({
          ticketId: ticket.id,
          ticketNumber: ticket.number,
          title: ticket.title,
          nodeId,
          nodeTitle,
          category: 'bind',
          suggestion: '这一轮已派发但还没绑定子会话：确认子代理是否已启动；已启动就 alflow_bind_node_child 绑定，没有就重新派发或标记结束',
          ref,
          ...(orchestratorSession ? { sessionId: orchestratorSession } : {}),
          updatedAt: ticket.updatedAt,
        })
        continue
      }
      const hasResult = refIsCurrent && !!ref && this.roundHasResult(resultActivities.get(ticket.id), nodeId, ref)
      // #102：superseded 轮次补齐 finishedAt 后仍是「被取代、无结果」——不能归为待回写（writeback），按待推进提示派发下一轮。
      const supersededCurrent = refIsCurrent && !!ref?.supersededAt
      const category: RecoveryCategory = ref?.finishedAt && refIsCurrent && !hasResult && !supersededCurrent ? 'writeback' : 'advance'
      const suggestion =
        category === 'writeback'
          ? '这一轮已经结束但没回写：先看上一轮产出，alflow_record_result 回写，再按流程流转'
          : hasResult
            ? '结果已回写但票没流转：按流程 alflow_move_ticket（gate 节点带 verdict）或收口'
            : '当前节点没有在跑轮次：alflow_dispatch 派发下一轮，或改为 blocked / waiting_human / done 收口'
      out.push({
        ticketId: ticket.id,
        ticketNumber: ticket.number,
        title: ticket.title,
        nodeId,
        nodeTitle,
        category,
        suggestion,
        ...(ref ? { ref } : {}),
        ...(orchestratorSession ? { sessionId: orchestratorSession } : {}),
        updatedAt: ticket.updatedAt,
      })
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt || a.ticketNumber - b.ticketNumber || a.ticketId.localeCompare(b.ticketId))
  }

  /**
   * 显式请求一次宿主派发。只持久化工作项，不返回「请模型再调用 subagent」的
   * 中间态；真正启动子代理由宿主 worker 完成，崩溃后仍会继续。
   */
  async queueDispatch(input: {
    ticketId: string
    nodeId: string
    orchestratorSessionId?: string
    actor?: string
    extraBrief?: string
    execMode?: ExecMode
    execObjective?: string
    force?: boolean
  }): Promise<QueueDispatchResult> {
    if (input.execMode !== undefined && !['default', 'plan', 'goal'].includes(input.execMode)) {
      throw new ServiceError('execMode 只能是 default / plan / goal。', 422, 'invalid_mode')
    }
    if (input.execObjective?.trim() && input.execMode !== 'goal') {
      throw new ServiceError('goalObjective 只能和 execMode=goal 一起使用。', 422, 'goal_objective_requires_goal')
    }
    let queued = false
    let dedupeKey = ''
    const closedItems: Array<{ itemId: string; dedupeKey: string; state: string; kind: string }> = []
    let created: { itemId: string; state: string; kind: string; availableAt: number } | undefined
    let blocker: QueueDispatchResult['blocked'] = undefined
    await this.store.update((state) => {
      const ticket = this.getTicket(state, input.ticketId)
      if (ticket.archived) throw new ServiceError('任务已归档，不能派发。', 422, 'ticket_archived')
      if (isFinalStatus(ticket.status)) throw new ServiceError('任务已处于终态，不能派发。', 422, 'final_status')
      const step = findStep(ticket.workflowSteps, input.nodeId)
      if (!step) throw new ServiceError(`节点不存在：${input.nodeId}`, 404, 'node_not_found')
      // #80 限流熔断解除：main 显式 alflow_dispatch(force=true) 视同解除熔断——回到 blockedFrom 并清零连续 429 计数。
      if (input.force === true) this.liftRateLimitCircuitInState(state, ticket, input.nodeId, input.actor ?? 'main')
      // #41 B2：宿主 worker 只执行「票当前节点」的工作项；对别的节点入队会返回 queued 却永不执行。
      // 入口直接拒绝，不入队、不关闭已有派发项（force 同样）。
      if (ticket.status !== input.nodeId) {
        throw new ServiceError(
          `任务当前停在节点 ${ticket.status}，不能派发节点 ${input.nodeId}。`
          + `要重做该节点，先用 alflow_move_ticket 打回（to=${input.nodeId}，overrideReason 写明原因），再 dispatch；`
          + '只是补充要求请用 alflow_reply_ticket(target=ticket)。',
          422,
          'node_not_current',
        )
      }
      if (
        input.execMode === 'goal'
        && !input.execObjective?.trim()
        && !(ticket.execMode === 'goal' && ticket.execObjective?.trim())
      ) {
        throw new ServiceError('goal 模式必须由 main 明确填写目标。', 422, 'goal_objective_required')
      }
      if (isHumanWorkflowGate(ticket, step)) throw new ServiceError('用户审批节点只能由用户操作，不能派发。', 422, 'user_gate_not_dispatchable')
      const ref = ticket.nodeSessions?.[input.nodeId]
      const liveRound = !!ref && !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt && !!ref.sessionId && !ref.bindPending
      if (liveRound && !input.force) {
        throw new ServiceError(`节点 ${input.nodeId} 已有子代理在运行，不能重复派发。`, 409, 'node_already_running')
      }
      const visit = lastVisitStartedAt(state, ticket, input.nodeId)
      const now = this.now()
      state.obligations ??= []
      if (input.force) {
        // P0-1 force 语义：新建一条 recover 工作项（键含时间戳，不与任何历史项冲突），
        // 并把同票同节点其余活跃的 dispatch / recover 项关闭为 done + closedReason=superseded。
        // 任一时刻活跃派发项 ≤ 1；旧项的 failed / done 不再阻塞。
        for (const item of state.obligations) {
          if (item.ticketId !== ticket.id || item.nodeId !== input.nodeId) continue
          if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
          if (!isActiveObligation(item)) continue
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[state.obligations.indexOf(item)] = {
            ...rest,
            state: 'done',
            closedReason: 'superseded',
            completedAt: now,
            updatedAt: now,
          }
          closedItems.push({ itemId: item.id, dedupeKey: item.dedupeKey, state: item.state, kind: item.kind })
        }
        // force 重派隐含「重开一轮」：当前轮若还在跑，由 worker 执行 dispatch(force) 时标 superseded 并中断。
        dedupeKey = `recover:${ticket.id}:${input.nodeId}:${visit}:force:${now}`
      } else {
        dedupeKey = `dispatch:${ticket.id}:${input.nodeId}:${visit}`
      }
      // #112 R2：main 显式派发成功 → 关闭同票同节点全部存活 held 项（不再等 10 分钟自动放行）。
      for (const item of state.obligations) {
        if (item.ticketId !== ticket.id || item.nodeId !== input.nodeId) continue
        // 含已到期被 worker 转成 dispatch 的原 held 项（dedupeKey 仍以 held: 开头）：显式派发只留一条。
        if ((item.kind !== 'held' && !item.dedupeKey.startsWith('held:')) || !isActiveObligation(item)) continue
        const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
        state.obligations[state.obligations.indexOf(item)] = {
          ...rest,
          state: 'done',
          closedReason: 'released_by_main',
          completedAt: now,
          updatedAt: now,
        }
        closedItems.push({ itemId: item.id, dedupeKey: item.dedupeKey, state: item.state, kind: item.kind })
      }
      // main 显式派发后恢复自动派发（P1-8）。
      if (ticket.autoDispatch === false) delete ticket.autoDispatch
      queued = pushWorkObligation(state, {
        ticket,
        kind: input.force ? 'recover' : 'dispatch',
        nodeId: input.nodeId,
        dedupeKey,
        reason: input.force ? '显式要求重新派发当前节点' : '工作流请求派发当前节点',
        ...(input.extraBrief ? { extraBrief: input.extraBrief.slice(0, 8_000) } : {}),
        ...(input.execMode ? { execMode: input.execMode } : {}),
        ...(input.execObjective?.trim() ? { execObjective: input.execObjective.trim().slice(0, 2_000) } : {}),
        ...(input.force ? { force: true } : {}),
        ...(input.orchestratorSessionId || ticket.sessionId
          ? { orchestratorSessionId: input.orchestratorSessionId || ticket.sessionId }
          : {}),
        now,
      })
      const item = state.obligations.find((entry) => entry.dedupeKey === dedupeKey && isActiveObligation(entry))
      if (queued && item) {
        created = { itemId: item.id, state: item.state, kind: item.kind, availableAt: item.availableAt }
      } else if (item) {
        // 同键活跃项已存在：它就是「阻塞项」，把状态如实交给 main，不再笼统回复「宿主会继续处理」。
        blocker = {
          itemId: item.id,
          dedupeKey: item.dedupeKey,
          state: item.state,
          kind: item.kind,
          attempts: item.attempts,
          ...(item.lastError ? { lastError: item.lastError } : {}),
          availableAt: item.availableAt,
          manualOnly: item.manualOnly === true,
          suggestedAction: item.state === 'waiting_user'
            ? (item.manualOnly ? '等待环境 / 人工处理后由宿主重新排队；确认要立刻重开一轮就传 force=true。' : '等待用户处理后再派发；确认要立刻重开一轮就传 force=true。')
            : item.state === 'leased'
              ? '宿主 worker 正在执行这一项，稍候用 alflow_orchestration_snapshot 查看；确认卡死就传 force=true。'
              : '工作项已排队，宿主会在下个周期派发；长时间未派发就传 force=true。',
        }
      }
    })
    return {
      queued,
      dedupeKey,
      closedItems,
      ...(created ? { itemId: created.itemId, state: created.state, kind: created.kind, availableAt: created.availableAt } : {}),
      ...(blocker ? { blocked: blocker } : {}),
    }
  }

  /**
   * #80 审查 r5 B2（M1b）：陈旧 running 预检。
   * syncWorkObligations 的 store.update 回调是同步的，没法在里面 await 读会话事件；因此在事务外先扫一遍
   * 「会被单轮陈旧判定命中的轮次」：能读到会话事件且 isRateLimitedRound() → 直接 recordResult(failed,
   * { source:'fallback', rateLimit:true, round }) → 计数 + 1/2/4/8 min 独立退避 / 3 次熔断。
   * 读不到事件 / 不是 429 → 保持原 ended_no_result 路径（由 ticket.rateLimit 做纵深防御）。
   * 必须和 syncWorkObligations 循环的跳过条件同口径，避免结算它本来不会处理的票（waiting_human / 环境闸门 / 子任务…）。
   */
  async settleStaleRateLimitedRounds(options: {
    now: number
    isRunning: (sessionId: string) => boolean
    localDeviceId?: string
    readSession: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
  }): Promise<number> {
    const { state } = await this.store.snapshot()
    const archivedProjects = new Set(state.projects.filter((project) => project.archived).map((project) => project.id))
    const lastVisits = new Map<string, Map<string, number>>()
    for (const activity of state.activities) {
      if (activity.type !== 'transition' || !activity.ticketId || !activity.to) continue
      let byNode = lastVisits.get(activity.ticketId)
      if (!byNode) {
        byNode = new Map()
        lastVisits.set(activity.ticketId, byNode)
      }
      byNode.set(activity.to, Math.max(byNode.get(activity.to) ?? 0, activity.at))
    }
    let settled = 0
    for (const ticket of state.tickets) {
      if (ticket.archived || isFinalStatus(ticket.status) || ticket.status === 'blocked') continue
      if (archivedProjects.has(ticket.projectId) || ticket.needsMapping) continue
      if (options.localDeviceId && ticket.executionDeviceId && ticket.executionDeviceId !== options.localDeviceId) continue
      // 与 syncWorkObligations 的清理条件同口径：只有真的在等人工 / 等编排接管才跳过；
      // 无阻塞依据的 waiting_human 会被 sync 清掉后走陈旧分支，这里必须照常计数 429。
      if (ticket.waitReason === 'waiting_human' && waitingHumanBlocked(ticket, state.inbox, ticket.status)) continue
      const step = findStep(ticket.workflowSteps, ticket.status)
      const envGate = stepRequiresEnv(step) && (
        ticket.waitReason === 'waiting_env'
        || ticket.env?.status === 'waiting'
        || ticket.env?.status === 'provisioning'
        || ticket.env?.status === 'failed'
      )
      if (envGate) continue
      const children = state.tickets.filter((child) => child.parentId === ticket.id && !child.archived)
      if (children.some((child) => !isFinalStatus(child.status))) continue
      if (children.length && !parentInDelivery(ticket)) continue
      if (!step || isHumanWorkflowGate(ticket, step) || !step.assigneeRole) continue
      const nodeId = ticket.status
      const ref = ticket.nodeSessions?.[nodeId]
      if (!ref || !ref.sessionId || ref.bindPending || ref.finishedAt || ref.supersededAt || ref.interruptedAt) continue
      if (ref.state !== 'running') continue
      // syncWorkObligations 在该分支前会跳过「恢复预检失败 / 投递结果未知」的占位轮次，这里保持一致。
      if (/^恢复(?:预检失败|投递结果未知)[:：]/u.test(ref.hostDispatchError ?? '')) continue
      const enteredAt = Math.max(lastVisits.get(ticket.id)?.get(nodeId) ?? 0, ticket.createdAt)
      if (enteredAt > ref.startedAt) continue
      if (options.now - ref.startedAt < STALE_RUNNING_EXPIRE_MS) continue
      if (options.isRunning(ref.sessionId)) continue
      let events: RoundEvent[] | undefined
      try {
        events = (await options.readSession(ref.sessionId))?.events
      } catch {
        events = undefined
      }
      if (!events || !isRateLimitedRound(events)) continue
      try {
        await this.recordResult(
          {
            ticketId: ticket.id,
            nodeId,
            round: ref.round,
            status: 'failed',
            summary: '子代理本轮因账号限流（429）未产出结果（会话已不存活，按陈旧 running 处理）。',
          },
          { source: 'fallback', rateLimit: true },
        )
        settled++
      } catch (error) {
        console.warn(
          `[alflow-workbench] 陈旧 running 限流结算失败：#${ticket.number} ${nodeId}：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return settled
  }

  /**
   * 从当前持久化票面补齐宿主工作项。动作只由 ticket 当前节点 + 当前轮次推导；
   * dedupeKey 幂等，历史轮次和旧收件箱不参与。
   */
  async syncWorkObligations(options: {
    now?: number
    isRunning?: (sessionId: string) => boolean
    localDeviceId?: string
    /** #80 审查 r5 B2：读取子会话原始事件。提供时先在陈旧 running 上做结构化 429 预检（否则只走 ticket.rateLimit 纵深防御）。 */
    readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
  } = {}): Promise<{ created: number; closed: number }> {
    const now = options.now ?? this.now()
    // #80 审查 r5 B2：store.update 回调里不能 await，先在事务外读事件并结算「429 打死的陈旧 running 轮次」。
    // 命中后轮次已 recordResult(failed+rateLimit)，下面的 sync 只会走 pushSettled(failed) → 独立退避，
    // 不会再落到 ended_no_result → 立即可用的 recover。
    if (options.readSession && options.isRunning) {
      await this.settleStaleRateLimitedRounds({
        now,
        isRunning: options.isRunning,
        ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
        readSession: options.readSession,
      })
    }
    let created = 0
    let closed = 0
    let mutated = false
    await this.store.update((state) => {
      state.obligations ??= []
      const byTicket = new Map(state.tickets.map((ticket) => [ticket.id, ticket]))
      const archivedProjects = new Set(state.projects.filter((project) => project.archived).map((project) => project.id))
      const lastVisits = new Map<string, Map<string, number>>()
      for (const activity of state.activities) {
        if (activity.type !== 'transition' || !activity.ticketId || !activity.to) continue
        let byNode = lastVisits.get(activity.ticketId)
        if (!byNode) {
          byNode = new Map()
          lastVisits.set(activity.ticketId, byNode)
        }
        byNode.set(activity.to, Math.max(byNode.get(activity.to) ?? 0, activity.at))
      }
      const visitStarted = (ticket: Ticket, nodeId: string) => (
        Math.max(lastVisits.get(ticket.id)?.get(nodeId) ?? 0, ticket.createdAt)
      )
      // #112 R4：本轮被自动结算的 interrupted / orphan 轮次（用于后续「更早已结算轮次 → 不重派」F4 判定）。
      // 结算动作在逐票循环里、与 R1 同一候选集执行（人工门禁 / 终态 / blocked / 其它设备 / 归档项目 / needsMapping 零动作）。
      const autoSettledRounds = new Set<string>()

      for (let index = 0; index < state.obligations.length; index++) {
        const item = state.obligations[index]!
        if (item.state === 'failed' && item.engineVersion < WORK_OBLIGATION_ENGINE_VERSION && item.kind !== 'decision') {
          const ticket = byTicket.get(item.ticketId)
          if (ticket && !ticket.archived && !isFinalStatus(ticket.status) && ticket.status === item.nodeId) {
            if (ticket.waitReason === 'waiting_human' && !(ticket.openQuestions?.some((question) => !question.resolvedAt && !question.repliedAt))) {
              delete ticket.waitReason
            }
            const { lastError: _lastError, leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
            state.obligations[index] = {
              ...rest,
              state: 'pending',
              engineVersion: WORK_OBLIGATION_ENGINE_VERSION,
              attempts: 0,
              availableAt: now,
              updatedAt: now,
            }
            mutated = true
            continue
          }
        }
        if (item.state !== 'pending' && item.state !== 'leased' && item.state !== 'waiting_user') continue
        const ticket = byTicket.get(item.ticketId)
        if (!ticket || ticket.archived || isFinalStatus(ticket.status) || archivedProjects.has(ticket.projectId) || ticket.status !== item.nodeId) {
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          // #41 B2：修复前入队的「非当前节点」派发项不能静默丢弃——关闭时留原因，并给票写一条说明。
          const staleDispatch = !!ticket && !ticket.archived && !isFinalStatus(ticket.status)
            && archivedProjects.has(ticket.projectId) === false
            && (item.kind === 'dispatch' || item.kind === 'recover')
            && item.state === 'pending'
          state.obligations[index] = {
            ...rest,
            state: 'done',
            completedAt: now,
            updatedAt: now,
            ...(staleDispatch ? { closedReason: 'node_not_current' } : {}),
          }
          if (staleDispatch) {
            this.pushActivity(state, {
              ticketId: ticket.id,
              type: 'comment',
              actor: 'host',
              nodeId: item.nodeId,
              text: `节点 ${item.nodeId} 的派发项未执行：任务已不在该节点（当前 ${ticket.status}）。需要重做请先打回再派发。`,
            })
          }
          closed++
          mutated = true
          continue
        }
        if (options.localDeviceId && ticket.executionDeviceId && ticket.executionDeviceId !== options.localDeviceId) {
          // 本机不是这张票的执行权威：绝不执行或补建它的派发工作项。执行权
          // 重新交给本机时会从空 dedupeKey 生成新工作项，不需要保留旧副本。
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[index] = { ...rest, state: 'done', completedAt: now, updatedAt: now }
          closed++
          mutated = true
          continue
        }
        // 环境失败后可能已经留下多条历史 pending/leased 工作项。单靠“不再新建”
        // 仍会把旧副本逐个领取并重复建库；统一停在 waiting_user，等修复后由
        // syncWorkObligations 复用同 dedupeKey 的工作项重新排队。
        // P0-2：只有 requiresPreview / requiresEnv 的节点才受环境闸门约束；dev / review 节点照常派发。
        // #9 D6：闸门同时覆盖 env.status='failed'——环境开通失败后继续自动派发只会让子代理对着坏环境空转。
        const itemStep = findStep(ticket.workflowSteps, item.nodeId)
        // #42 A2：声明无验收预览的票不因历史 waiting_env / 失败租约被环境闸门拦住（没有环境可等）。
        const itemNoPreview = envTemplateIsNoPreview(this.envTemplateFor(ticket, state.projects.find((p) => p.id === ticket.projectId)))
        if (
          stepRequiresEnv(itemStep)
          && !itemNoPreview
          && (item.state === 'pending' || item.state === 'leased')
          && (
            ticket.waitReason === 'waiting_env'
            || ticket.env?.status === 'waiting'
            || ticket.env?.status === 'provisioning'
            || ticket.env?.status === 'failed'
          )
        ) {
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[index] = {
            ...rest,
            state: 'waiting_user',
            manualOnly: true,
            updatedAt: now,
          }
          mutated = true
        }
      }

      for (const ticket of state.tickets) {
        if (ticket.archived || isFinalStatus(ticket.status) || ticket.status === 'blocked') continue
        if (archivedProjects.has(ticket.projectId) || ticket.needsMapping) continue
        if (options.localDeviceId && ticket.executionDeviceId && ticket.executionDeviceId !== options.localDeviceId) continue
        const activeRef = ticket.nodeSessions?.[ticket.status]
        const step = findStep(ticket.workflowSteps, ticket.status)
        const currentRisk = riskyWorkflowNode(ticket, step ?? undefined)
        // #112 R1-1 / §2.5：结构化人工门禁一律零动作（不建项、不改状态、不写活动）；只由 R5 归入 waiting_user。
        if (humanGateOf(ticket, step, state)) continue
        // #112 R4：interrupted / orphan 且会话不存活的轮次自动结算为 superseded（释放并发名额）。
        // 审查 r1 #1/#3：已 superseded 的轮次直接跳过（幂等：不重复写活动、不刷新 updatedAt）；
        // 且只在通过上面的归档 / 终态 / blocked / 非本机 / 人工门禁过滤后才结算（门禁票零动作）。
        if (options.isRunning) {
          for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
            if (ref.state === 'superseded' || ref.supersededAt) continue
            if (ref.state !== 'interrupted' && ref.state !== 'orphan' && !ref.interruptedAt) continue
            if (ref.resultStatus || ref.verdict) continue
            const alive = !!ref.sessionId && options.isRunning(ref.sessionId)
            if (alive) continue
            markRoundSuperseded(ref, now)
            ticket.updatedAt = now
            autoSettledRounds.add(`${ticket.id}:${nodeId}:${ref.round}`)
            mutated = true
            this.pushActivity(state, {
              ticketId: ticket.id,
              type: 'comment',
              from: nodeId,
              actor: 'host',
              round: ref.round,
              nodeId,
              text: `节点「${nodeId}」第 ${ref.round} 轮已中断 / 孤儿且会话不存活，自动结算为 superseded，释放并发名额。`,
            })
          }
        }
        // #55 R3：无主票的 waiting_human 是「等编排会话接管」，不是「问题已消失」——不能被下面的清理逻辑每周期删掉。
        const orphanBlocked = !!ticket.orchestratorOrphaned
        const blockingQuestion = ticket.openQuestions?.some((question) =>
          !question.resolvedAt && !question.repliedAt
          && (!question.nodeId || question.nodeId === ticket.status))
        let blockingActions = (state.inbox ?? []).filter((event) =>
          event.ticketId === ticket.id
          && isUserPendingMessage(event)
          && (!event.nodeId || event.nodeId === ticket.status))
        if (activeRef?.sessionId && !activeRef.bindPending && !activeRef.finishedAt
          && !activeRef.supersededAt && !activeRef.interruptedAt && activeRef.state === 'running') {
          if (resolveDispatchFailureInbox(state, ticket.id, ticket.status) > 0) mutated = true
          blockingActions = (state.inbox ?? []).filter((event) =>
            event.ticketId === ticket.id
            && isUserPendingMessage(event)
            && (!event.nodeId || event.nodeId === ticket.status))
          if (ticket.waitReason === 'waiting_human' && !waitingHumanBlocked(ticket, state.inbox, ticket.status)) {
            delete ticket.waitReason
            ticket.executionState = 'running'
            ticket.updatedAt = now
            mutated = true
          }
        }
        // Some old decisions were based on workflow semantics that a later
        // template migration fixed (for example merge-revert was once treated
        // as a merge gate). Close those host-generated blockers instead of
        // leaving the task permanently in waiting_user.
        // #130：决策提醒已归 main 队列（main.result_missing）；清理旧语义阻塞时同样要把 main pending 纳入判断，
        // 否则提醒换了收件人后旧工作项永远停在 waiting_user、推进派发被挡住。
        const staleDecisionBlockers = (state.inbox ?? []).filter((event) =>
          event.ticketId === ticket.id
          && (isUserPendingMessage(event) || isMainPendingMessage(event))
          && (!event.nodeId || event.nodeId === ticket.status))
        if (ticket.waitReason === 'waiting_human' && step && !isHumanWorkflowGate(ticket, step)
          && !blockingQuestion && !currentRisk
          && staleDecisionBlockers.length > 0
          && staleDecisionBlockers.every((event) =>
            /^需要处理：合并前缺少绑定当前 commit 的用户验收记录/u.test(event.detail ?? ''))) {
          const internalIds = new Set(staleDecisionBlockers.map((event) => event.id))
          for (const event of state.inbox ?? []) {
            // #130：历史宿主阻塞项按条件关闭，不代替用户标已读。
            if (internalIds.has(event.id)) closeCanonicalMessage(event, 'gate_repaired', now)
          }
          for (const item of state.obligations ?? []) {
            if (item.ticketId === ticket.id && item.nodeId === ticket.status
              && item.state === 'waiting_user'
              && item.reason === '合并前缺少绑定当前 commit 的用户验收记录') {
              delete item.leasedBy
              delete item.leaseUntil
              item.state = 'done'
              item.completedAt = now
              item.updatedAt = now
            }
          }
          blockingActions = []
          delete ticket.waitReason
          ticket.updatedAt = now
          mutated = true
        }
        // waiting_human 是“真的有一个问题/动作在等人”，不是永久标签。
        // 旧迁移把非人工门禁节点留在 waiting_human 后，若问题已消失且没有待处理
        // 收件箱，继续跳过会让该节点永远不进入 worker（#84 的 merge-revert 即如此）。
        if (
          ticket.waitReason === 'waiting_human'
          && step
          && !isHumanWorkflowGate(ticket, step)
          && !waitingHumanBlocked(ticket, state.inbox, ticket.status)
        ) {
          delete ticket.waitReason
          ticket.executionState = activeRef?.sessionId && !activeRef.finishedAt ? 'running' : 'idle'
          ticket.updatedAt = now
          mutated = true
        }
        // P0-2：环境等待 / 开通中 / 开通失败只拦需要环境的节点；其它节点不等预览（#9 D6：补 failed）。
        // #42 A2：有效模板声明无预览（无服务 / 库 / 设备 / 线上）时环境闸门不能拦住它。
        const ticketNoPreview = envTemplateIsNoPreview(this.envTemplateFor(ticket, state.projects.find((p) => p.id === ticket.projectId)))
        const envGate = stepRequiresEnv(step)
          && !ticketNoPreview
          && (
            ticket.waitReason === 'waiting_env'
            || ticket.env?.status === 'waiting'
            || ticket.env?.status === 'provisioning'
            || ticket.env?.status === 'failed'
          )
        if (ticket.waitReason === 'waiting_human' || envGate) continue
        const children = state.tickets.filter((child) => child.parentId === ticket.id && !child.archived)
        if (children.some((child) => !isFinalStatus(child.status))) continue
        if (children.length && !parentInDelivery(ticket)) {
          // #30：子任务全部终态、父任务还在前置节点 → 不再派发当前节点（它的产出会被自动推进取代）；
          // 集成冲突 / 待集成 / 无质量验收·用户验收·合并节点 → decision 工作项交 main；其余由 worker 的 settleParentDelivery 集成 + 推进。
          for (let index = 0; index < state.obligations.length; index++) {
            const item = state.obligations[index]!
            if (item.ticketId !== ticket.id || item.nodeId !== ticket.status || !isActiveObligation(item) || item.kind === 'decision') continue
            const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
            state.obligations[index] = { ...rest, state: 'done', completedAt: now, updatedAt: now, closedReason: 'superseded' }
            closed++
            mutated = true
          }
          const integration = ticket.integration
          const conflict = integration?.status === 'conflict' ? integration.conflict : undefined
          const pushDecision = (dedupeKey: string, reason: string): void => {
            if (pushWorkObligation(state, { ticket, kind: 'decision', nodeId: ticket.status, dedupeKey, reason, now })) {
              created++
              mutated = true
            }
          }
          if (conflict) {
            pushDecision(
              `decision:${ticket.id}:${ticket.status}:integration:conflict:${conflict.at}`,
              integrationConflictReason(state.projects.find((p) => p.id === ticket.projectId), conflict),
            )
          } else if (integration?.status === 'deferred') {
            pushDecision(
              `decision:${ticket.id}:${ticket.status}:integration:deferred`,
              integration.deferredReason || '父任务 worktree 有未提交改动，子任务分支无法并入；提交或丢弃后自动继续',
            )
          } else if (!pickParentAdvanceTarget(ticket)) {
            pushDecision(
              `decision:${ticket.id}:${ticket.status}:no-delivery-target`,
              '子任务已全部完成，但父任务流程没有质量验收 / 用户验收 / 合并节点，请手工流转',
            )
          }
          continue
        }
        if (ticket.status === 'merge'
          && (state.inbox ?? []).some((event) =>
            event.ticketId === ticket.id
            && isUserPendingMessage(event)
            && event.messageType === 'user.question')) continue
        // #112 R1-4：存量票无路线、当前节点有多条正向边 → 按现状推断一次并写活动（推断后不再改写）。
        if (!ticket.route && step) {
          const forward = outgoingEdges(ticket.status, ticket.workflowEdges).filter((edge) => edge.kind !== 'reject')
          if (forward.length > 1) {
            const inferred = inferRoute(ticket, state.activities)
            const basis = inferRouteBasis(ticket, inferred, state.activities)
            const inferredRoute: TicketRoute = { ...inferred, source: 'inferred', reason: `对账补全路线：${basis}` }
            ticket.route = inferredRoute
            ticket.workflowEdges = applyRouteToEdges(ticket.id, ticket.workflowSteps, ticket.workflowEdges, inferredRoute)
            ticket.updatedAt = now
            mutated = true
            this.pushActivity(state, {
              ticketId: ticket.id,
              type: 'comment',
              actor: 'host',
              text: `对账补全路线：${basis} → ${formatRoute(inferredRoute)}`,
            })
          }
        }

        if (!step || isHumanWorkflowGate(ticket, step)) continue
        if (!step.assigneeRole) {
          if (step.critical || step.independent) {
            const visit = visitStarted(ticket, ticket.status)
            if (pushWorkObligation(state, {
              ticket,
              kind: 'decision',
              nodeId: ticket.status,
              dedupeKey: `decision:${ticket.id}:${ticket.status}:${visit}:no-role`,
              reason: '关键/独立节点没有配置执行角色',
              now,
            })) created++
          }
          continue
        }
        const nodeId = ticket.status
        const enteredAt = visitStarted(ticket, nodeId)
        const ref = ticket.nodeSessions?.[nodeId]
        const currentRef = ref && !ref.supersededAt && (!enteredAt || ref.startedAt >= enteredAt) ? ref : undefined
        const risk = riskyWorkflowNode(ticket, step)
        const push = (
          kind: WorkObligationKind,
          dedupeKey: string,
          reason: string,
          extra: Partial<Pick<WorkObligation, 'targetNodeId' | 'verdict' | 'extraBrief' | 'force' | 'orchestratorSessionId' | 'availableAt' | 'rateLimit'>> = {},
        ): void => {
          // #112：同票同节点已有存活工作项（含 held）→ 不重复生成；held 与 dispatch 互斥。
          const active = state.obligations?.find((item) =>
            item.ticketId === ticket.id
            && item.nodeId === nodeId
            && (item.kind === kind
              || (kind === 'dispatch' && item.kind === 'held')
              || (kind === 'held' && item.kind === 'dispatch'))
            && (item.state === 'pending' || item.state === 'leased'))
          if (active && active.dedupeKey !== dedupeKey) return
          const prior = state.obligations?.find((item) => item.dedupeKey === dedupeKey)
          // #55 审查 r1：带 holdReason 的等待（替代证据 ask）是确定性门禁，不是「条件消失就复活」；每 5 秒重排只会空转。
          if (prior?.state === 'waiting_user' && !prior.manualOnly && !prior.holdReason && kind !== 'decision') {
            delete prior.leasedBy
            delete prior.leaseUntil
            delete prior.lastError
            // #80 审查 r2 M2：waiting_user → pending 复活是全新一轮派发，不能带着上一次的限流标记。
            delete prior.rateLimit
            prior.state = 'pending'
            prior.engineVersion = WORK_OBLIGATION_ENGINE_VERSION
            prior.attempts = 0
            prior.availableAt = now
            prior.updatedAt = now
            mutated = true
          }
          if (pushWorkObligation(state, { ticket, kind, nodeId, dedupeKey, reason, ...extra, now })) {
            created++
            mutated = true
            // #112 R5：票已在节点停滞 > 告警阈值、本轮才补出工作项 → 立即写一条 queue-stuck（alertedAt 去重）。
            const alertAfterMs = state.settings?.dispatchQueueAlertAfterMs ?? DISPATCH_QUEUE_ALERT_AFTER_MS
            const stalledSince = ticket.updatedAt || ticket.createdAt
            if (now - stalledSince >= alertAfterMs) {
              const createdItem = state.obligations?.find((item) =>
                item.ticketId === ticket.id && item.nodeId === nodeId && item.dedupeKey === dedupeKey && item.state === 'pending')
              if (createdItem && createdItem.alertedAt === undefined) {
                state.inbox ??= []
                const minutes = Math.max(1, Math.round((now - stalledSince) / 60_000))
                appendLegacyAlertToState(state, {
                  id: randomUUID(),
                  type: 'user_action_required',
                  ticketId: ticket.id,
                  ticketNumber: ticket.number,
                  nodeId,
                  actor: 'host',
                  detail: `节点 ${nodeId} 的${obligationKindLabel(kind)}工作项已排队 ${minutes} 分钟仍未执行（原因：对账前无工作项，票已停滞）。宿主已按票状态重建工作项。`,
                  createdAt: now,
                  read: false,
                  reason: 'queue_stuck',
                  dedupeKey: `queue-stuck:${createdItem.id}`,
                })
                createdItem.alertedAt = now
                createdItem.updatedAt = now
              }
            }
          }
        }
        // #112 AC-06：改路线后当前节点不在新路线序列里 → decision（不自动 move / 不自动推进）。
        if (ticket.route && !currentNodeOnRoute(ticket)) {
          push(
            'decision',
            `decision:${ticket.id}:${ticket.status}:route-missing`,
            `当前节点 ${ticket.status} 不在新路线（${routeStops(ticket).join(' → ') || '空'}）内，需要编排决定去向`,
          )
          continue
        }
        /** 一个已结算轮次的后续工作项（按路线推进 / 按来路或路线打回；failed → recover / decision；其余 → writeback 决策）。 */
        const pushSettled = (resultRef: NodeSessionRef, options: { fromEarlierRound?: boolean } = {}): void => {
          const resultKey = `${resultRef.round}:${resultRef.finishedAt}`
          // F4：以更早轮次调用时文案带实际轮次号，别让 main 把「第 2 轮无结果」读成「当前轮执行失败」。
          const roundLabel = options.fromEarlierRound ? `第 ${resultRef.round} 轮` : '当前轮'
          // #112 R1-7：verdict=fail / resultStatus=blocked（非人工原因）→ 沿路线打回（来路 → 路线上一站 → decision）。
          if (resultRef.verdict === 'fail' || (resultRef.resultStatus === 'blocked' && !resultRef.verdict)) {
            const resolution = resolveRejectTarget(ticket, state.activities)
            if (resolution.targetNodeId) {
              push(
                'advance',
                `advance:${ticket.id}:${nodeId}:${resultKey}:fail`,
                resolution.reason,
                { targetNodeId: resolution.targetNodeId, verdict: 'fail' },
              )
            } else {
              push('decision', `decision:${ticket.id}:${nodeId}:${resultKey}:branch`, resolution.reason)
            }
            return
          }
          // #112 R1-5/6：completed / pass 不再要求 verdict —— 按路线收敛后的唯一 selected 正向边推进。
          if (resultRef.verdict === 'pass' || resultRef.resultStatus === 'completed') {
            // 审查 r1 必修：质量门（gate）completed 但没有显式 verdict='pass' 不得自动跨过质量门。
            // 普通节点的 completed 仍按路线推进；gate 缺 verdict → decision（补 verdict 或交编排决定）。
            if (step?.gate === true && resultRef.verdict !== 'pass') {
              push(
                'decision',
                `decision:${ticket.id}:${nodeId}:${resultKey}:gate-no-verdict`,
                `${roundLabel}已在质量门节点 ${nodeId} 回写 completed，但没有 verdict='pass'；质量门不自动推进，需要补 verdict 或由编排决定`,
              )
              return
            }
            const forward = outgoingEdges(nodeId, ticket.workflowEdges).filter((edge) => edge.kind !== 'reject')
            const selected = ticket.route ? forward.filter((edge) => edge.selected === true) : forward
            if (selected.length === 1) {
              push(
                'advance',
                `advance:${ticket.id}:${nodeId}:${resultKey}:${resultRef.verdict ?? 'completed'}`,
                `${roundLabel}已完成，${ticket.route ? '按路线唯一去向' : '唯一正向边'}推进`,
                {
                  targetNodeId: selected[0]!.to,
                  ...(resultRef.verdict ? { verdict: resultRef.verdict } : {}),
                },
              )
            } else {
              // 0 条且节点非终态 → decision + 告警；多条 → decision:branch（未知拓扑兜底）。
              push(
                'decision',
                `decision:${ticket.id}:${nodeId}:${resultKey}:branch`,
                `${roundLabel}已有结论，但下一步不唯一（候选：${selected.map((edge) => edge.to).join(' / ') || '无'}），需要编排决定`,
              )
            }
            return
          }
          if (resultRef.resultStatus === 'failed') {
            // F4：更早轮次 failed 且最新一轮无结果 → 不再自动重试，转 main 决策。
            if (risk || options.fromEarlierRound) push('decision', `decision:${ticket.id}:${nodeId}:${resultKey}:failed`, risk ?? `更早的第 ${resultRef.round} 轮执行失败：${(resultRef.summary ?? '').slice(0, 180)}`)
            else {
              // #80：同票同节点还在连续限流计数中 → recover 沿用独立退避 + 限流标记。
              // recordResult 已生成同键工作项时这里只是幂等重放（去重键相同不会再建一条）。
              const mark = ticket.rateLimit && ticket.rateLimit.nodeId === nodeId && !ticket.rateLimit.blockedAt
                ? ticket.rateLimit
                : undefined
              if (mark) {
                const retryAt = mark.lastAt + rateLimitBackoffMs(mark.strikes)
                push('recover', `recover:${ticket.id}:${nodeId}:${resultKey}:failed`, `当前轮执行失败：${(resultRef.summary ?? '').slice(0, 180)}`, {
                  availableAt: retryAt,
                  rateLimit: { at: mark.lastAt, strike: mark.strikes, retryAt },
                })
              } else {
                push('recover', `recover:${ticket.id}:${nodeId}:${resultKey}:failed`, `当前轮执行失败：${(resultRef.summary ?? '').slice(0, 180)}`)
              }
            }
            return
          }
          push('decision', `decision:${ticket.id}:${nodeId}:${resultKey}:writeback`, `${roundLabel}已结束但缺少可解析结果，需要回读或人工处理`)
        }

        if (currentRef && !currentRef.finishedAt) {
          const roundKey = `${currentRef.round}:${currentRef.startedAt}`
          if (/^恢复(?:预检失败|投递结果未知)[:：]/u.test(currentRef.hostDispatchError ?? '')) continue
          // P0-1 未绑定超时：占位轮次（sessionId 为空 / bindPending）持续 ≥ 阈值 → ended_no_result + hostDispatchError，
          // 活动流留痕；下面的分支据此生成 recover / decision 项，force 重派也不再被旧项卡住。
          const expireMs = state.settings?.unboundRoundExpireMs ?? UNBOUND_ROUND_EXPIRE_MS
          const unbound = !currentRef.sessionId || currentRef.bindPending === true
          if (unbound && now - currentRef.startedAt >= expireMs && currentRef.state !== 'ended_no_result') {
            const minutes = Math.round(expireMs / 60_000)
            currentRef.state = 'ended_no_result'
            currentRef.hostDispatchError = `派发后 ${minutes} 分钟未绑定真实会话`
            ticket.updatedAt = now
            mutated = true
            this.pushActivity(state, {
              ticketId: ticket.id,
              type: 'comment',
              from: nodeId,
              actor: 'host',
              round: currentRef.round,
              text: `节点「${nodeId}」第 ${currentRef.round} 轮${currentRef.hostDispatchError}，按 ended_no_result 处理；可用 alflow_dispatch(force=true) 重派。`,
            })
          }
          if (unbound) {
            // 已有活跃的 dispatch / recover 项（含退避中的）就不再补第二条，避免两条工作项各自退避、重复启动子代理。
            const hasActiveDispatch = state.obligations?.some((o) =>
              o.ticketId === ticket.id && o.nodeId === nodeId
              && (o.kind === 'dispatch' || o.kind === 'recover') && isActiveObligation(o))
            if (!hasActiveDispatch) {
              if (risk) push('decision', `decision:${ticket.id}:${nodeId}:${roundKey}:bind`, risk)
              else push('recover', `recover:${ticket.id}:${nodeId}:${roundKey}:bind`, '子代理已派发但未绑定真实会话')
            }
            continue
          }
          const running = options.isRunning?.(currentRef.sessionId) === true
          // P0-1 陈旧 running：有 sessionId 但代理已不存活、state 仍为 running，超过阈值不再静默跳过。
          if (!running && currentRef.state === 'running' && now - currentRef.startedAt >= STALE_RUNNING_EXPIRE_MS) {
            currentRef.state = 'ended_no_result'
            currentRef.hostDispatchError = '子代理会话已不存活且长时间没有进展，按 ended_no_result 处理'
            ticket.updatedAt = now
            mutated = true
            this.pushActivity(state, {
              ticketId: ticket.id,
              type: 'comment',
              from: nodeId,
              actor: 'host',
              round: currentRef.round,
              text: `节点「${nodeId}」第 ${currentRef.round} 轮的子代理会话已不存活，按 ended_no_result 处理；宿主将重派或转人工决策。`,
            })
          }
          if (!running && (currentRef.state === 'ended_no_result' || currentRef.interruptedAt)) {
            // #40 F4：本次进入内更早轮次已经结算（settled / main-attested / superseded 不区分）→ 不再 recover 重派，
            // 按既有「已结算」分支处理并转 main 决策；只有该节点确实没有任何结果时才自动重派。
            const earlier = settledEarlierRoundThisVisit(ticket, nodeId, currentRef, enteredAt)
            if (earlier) {
              for (const item of state.obligations ?? []) {
                if (item.ticketId !== ticket.id || item.nodeId !== nodeId || item.kind !== 'recover' || item.state === 'done') continue
                if (isActiveObligation(item)) {
                  item.state = 'done'
                  item.completedAt = now
                  item.updatedAt = now
                  item.closedReason = 'superseded'
                  mutated = true
                }
              }
              const marker = `第 ${currentRef.round} 轮无结果，但第 ${earlier.round} 轮已结算，不重派`
              if (!state.activities.some((a) => a.ticketId === ticket.id && a.actor === 'host' && a.type === 'comment' && a.round === currentRef.round && a.text.includes(marker))) {
                this.pushActivity(state, {
                  ticketId: ticket.id,
                  type: 'comment',
                  from: nodeId,
                  actor: 'host',
                  round: currentRef.round,
                  nodeId,
                  text: `节点「${nodeId}」${marker}；如需重跑请 alflow_dispatch(force=true)。`,
                })
              }
              pushSettled(earlier, { fromEarlierRound: true })
            } else if (risk) push('decision', `decision:${ticket.id}:${nodeId}:${roundKey}:stopped`, risk)
            else {
              // #80 审查 r4/r5 B1 纵深防御：缺结果路径也可能带着未消费的限流计数
              // （sentinel blocked / conflict + 429 走人工确认，或将来新分支）→ 不生成「立即可用」的 recover。
              const mark = ticket.rateLimit && ticket.rateLimit.nodeId === nodeId && !ticket.rateLimit.blockedAt
                ? ticket.rateLimit
                : undefined
              if (mark) {
                // 退避从「现在」重新起算：旧的 mark.lastAt 可能早在 10 分钟前（上一条 strike），
                // lastAt + backoff 会是过去的时刻 → 仍立即重派，纵深防御形同虚设。
                const retryAt = now + rateLimitBackoffMs(mark.strikes)
                push('recover', `recover:${ticket.id}:${nodeId}:${roundKey}:stopped`, '当前子代理已停止且没有回写结果', {
                  availableAt: retryAt,
                  rateLimit: { at: now, strike: mark.strikes, retryAt },
                })
              } else {
                push('recover', `recover:${ticket.id}:${nodeId}:${roundKey}:stopped`, '当前子代理已停止且没有回写结果')
              }
            }
          }
          continue
        }

        // 兼容复用了上一轮 session（startedAt 早于流转）的既存数据；只认当前节点自己的结果。
        // #102：superseded 轮次补了 finishedAt 后仍是「被取代、无结果」，不能当 resultRef 走 writeback 决策；
        // 继续走下面的 dispatch 分支，生成新一代派发工作项。
        const resultRef = currentRef ?? (ref?.finishedAt && !ref.supersededAt ? ref : undefined)
        if (resultRef?.finishedAt) {
          pushSettled(resultRef)
          continue
        }
        if (currentRef) continue

        // #112 R4：本轮自动结算为 superseded 的轮次，若同一访问内更早有已结算轮次 → 走 #40 F4（不重派）。
        if (ref && (autoSettledRounds.has(`${ticket.id}:${nodeId}:${ref.round}`)
          || (ref.supersededAt && ref.interruptedAt && !ref.resultStatus))) {
          const earlier = settledEarlierRoundThisVisit(ticket, nodeId, ref, enteredAt)
          if (earlier) {
            // 与 #40 F4 同一收口：已入队的 recover 项关闭并留 closedReason，写「不重派」活动。
            for (const item of state.obligations ?? []) {
              if (item.ticketId !== ticket.id || item.nodeId !== nodeId || item.kind !== 'recover' || item.state === 'done') continue
              if (isActiveObligation(item)) {
                item.state = 'done'
                item.completedAt = now
                item.updatedAt = now
                item.closedReason = 'superseded'
                mutated = true
              }
            }
            const marker = `第 ${ref.round} 轮无结果，但第 ${earlier.round} 轮已结算，不重派`
            if (!state.activities.some((a) => a.ticketId === ticket.id && a.actor === 'host' && a.type === 'comment' && a.round === ref.round && a.text.includes(marker))) {
              this.pushActivity(state, {
                ticketId: ticket.id,
                type: 'comment',
                from: nodeId,
                actor: 'host',
                round: ref.round,
                nodeId,
                text: `节点「${nodeId}」${marker}；如需重跑请 alflow_dispatch(force=true)。`,
              })
            }
            pushSettled(earlier, { fromEarlierRound: true })
            continue
          }
        }

        const visitKey = `${nodeId}:${enteredAt || ticket.createdAt}`
        // #55 R3-1 / R3-5：候选 = 票 sessionId ?? 项目 main（隐式继承默认开启）；不在这里改写 ticket.sessionId，派发时才回退。
        const candidate = orchestratorCandidate(
          ticket,
          state.projects.find((p) => p.id === ticket.projectId),
          { implicitInherit: implicitInheritEnabled(state.settings) },
        )
        if (!candidate) {
          push('decision', `decision:${ticket.id}:${visitKey}:no-main`, '任务没有编排会话，无法自动派发')
        } else if (risk) {
          push('decision', `decision:${ticket.id}:${visitKey}:risk`, risk)
        } else if (ticket.autoDispatch === false) {
          // #112 R2：autoDispatch=false 登记 held（持票 main，到期自动放行并派发），不再永久停摆。
          const heldMs = state.settings?.heldReleaseMs ?? HELD_RELEASE_MS
          push(
            'held',
            `held:${ticket.id}:${visitKey}`,
            `main 指定暂不派发，${Math.max(1, Math.round(heldMs / 60_000))} 分钟后自动放行`,
            { availableAt: now + heldMs, orchestratorSessionId: candidate },
          )
          continue
        } else {
          const refKey = ref
            ? `${ref.round}:${ref.startedAt}:${ref.state ?? 'none'}:${ref.supersededAt ?? 0}`
            : 'none'
          push(
            'dispatch',
            `dispatch:${ticket.id}:${visitKey}:${refKey}:v${WORK_OBLIGATION_ENGINE_VERSION}`,
            ticket.autoAdvance ? '工作流已自动流转，等待宿主派发' : '当前节点尚未派发',
            { orchestratorSessionId: candidate },
          )
        }
      }
      // #55 R4-2：排队超时告警（同一工作项只告警一次）+ 已结束工作项的告警回收。
      const alertAfterMs = state.settings?.dispatchQueueAlertAfterMs ?? DISPATCH_QUEUE_ALERT_AFTER_MS
      state.inbox ??= []
      for (const item of state.obligations) {
        if (item.kind === 'decision' || item.state !== 'pending' || item.alertedAt !== undefined) continue
        const ticket = byTicket.get(item.ticketId)
        if (!ticket || ticket.archived || isFinalStatus(ticket.status)) continue
        const { reason, suggestedAction } = classifyQueueReason({ item, ticket, now })
        // 计划内退避（含 #80 的 429 限流退避）与编排会话不可达（孤儿标记 + 项目级聚合收件箱兜底）不重复告警。
        if (reason === 'backoff' || reason === 'orchestrator_unreachable' || reason === 'rate_limited') continue
        // 「卡住」= 已到可领取时间却一直没被领取：从最近一次可领取时刻（createdAt / availableAt 取大）起算。
        // #80 并发闸门：从「持续被闸门跳过」的起点（gateSkip.since）起算 >10 分钟才告警。
        const queuedSince = reason === 'concurrency_limit' && item.gateSkip
          ? item.gateSkip.since
          : Math.max(item.createdAt, item.availableAt)
        if (now - queuedSince < alertAfterMs) continue
        const minutes = Math.max(1, Math.round((now - item.createdAt) / 60_000))
        const gateDetail = reason === 'concurrency_limit' && item.gateSkip
          ? `，当前并发 ${item.gateSkip.running} / 上限 ${item.gateSkip.limit}`
          : ''
        appendLegacyAlertToState(state, {
          id: randomUUID(),
          type: 'user_action_required',
          ticketId: ticket.id,
          ticketNumber: ticket.number,
          nodeId: item.nodeId,
          actor: 'host',
          detail: `节点 ${item.nodeId} 的${obligationKindLabel(item.kind)}工作项已排队 ${minutes} 分钟仍未执行（原因：${reason}${gateDetail}）。${suggestedAction}`,
          createdAt: now,
          read: false,
          reason: 'queue_stuck',
          dedupeKey: `queue-stuck:${item.id}`,
        })
        item.alertedAt = now
        item.updatedAt = now
        mutated = true
      }
      for (const event of state.inbox) {
        if (event.read || !event.dedupeKey?.startsWith('queue-stuck:')) continue
        const item = state.obligations.find((candidate) => `queue-stuck:${candidate.id}` === event.dedupeKey)
        if (item && item.state === 'pending') continue
        // 工作项已完成 / 关闭 / 转人工：告警随之收口。
        event.read = true
        mutated = true
      }
      return { created, closed, mutated }
    }, { shouldCommit: (result) => (result as { mutated?: boolean }).mutated === true })
    return { created, closed }
  }

  // ---------------------------------------------------------------------------
  // #80 宿主派发限流：并发闸门跳过标记、429 连续计数、3 次熔断
  // ---------------------------------------------------------------------------

  /**
   * #80：给被并发闸门跳过的 pending dispatch / recover 工作项写 gateSkip 标记（其余清掉）。
   * 只写标记：不动 attempts / availableAt / lastError，不写活动、不写收件箱。
   * since 首次写入后保留（告警按「持续跳过」时长起算）；lastSeenAt 低频刷新（或 running / limit 变化时）。
   * 无变化时 shouldCommit=false → 不落盘（应对每 5 秒一个周期的刷盘开销）。
   */
  async markGateSkipped(input: { ids: string[]; running: number; limit: number; now?: number }): Promise<number> {
    const now = input.now ?? this.now()
    const blocked = new Set(input.ids)
    let changed = 0
    await this.store.update((state) => {
      for (const item of state.obligations ?? []) {
        if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
        if (item.state !== 'pending') {
          if (item.gateSkip) {
            delete item.gateSkip
            changed++
          }
          continue
        }
        if (blocked.has(item.id)) {
          const prev = item.gateSkip
          if (!prev) {
            item.gateSkip = {
              reason: 'concurrency_limit',
              since: now,
              lastSeenAt: now,
              running: Math.max(0, input.running),
              limit: input.limit,
            }
            changed++
          } else if (prev.running !== input.running || prev.limit !== input.limit || now - prev.lastSeenAt >= GATE_SKIP_TOUCH_MS) {
            item.gateSkip = { ...prev, lastSeenAt: now, running: Math.max(0, input.running), limit: input.limit }
            changed++
          }
        } else if (item.gateSkip) {
          delete item.gateSkip
          changed++
        }
      }
    }, { shouldCommit: () => changed > 0 })
    return changed
  }

  /**
   * #80：同票同节点连续限流计数 +1（跨轮次、跨重启持久）；达到 RATE_LIMIT_CIRCUIT_STRIKES 次熔断。
   * 返回最新计数与本次独立退避时刻（1 / 2 / 4 / 8 分钟）。
   */
  async recordRateLimitStrike(
    ticketId: string,
    nodeId: string,
    options: { now?: number; detail?: string; round?: number } = {},
  ): Promise<{ strikes: number; retryAt: number; blocked: boolean; counted: boolean }> {
    const now = options.now ?? this.now()
    let out!: { strikes: number; retryAt: number; blocked: boolean; counted: boolean }
    await this.store.update((state) => {
      const ticket = this.getTicket(state, ticketId)
      const ref = options.round === undefined ? undefined : ticket.nodeSessions?.[nodeId]
      // #80 审查 r5 B1：同票同节点同一轮只计一次（settlement 的 sentinel 人工确认分支会重复进入）→ 幂等。
      if (ref && ref.round === options.round && ref.rateLimitedAt !== undefined) {
        const mark = ticket.rateLimit
        out = {
          strikes: mark?.strikes ?? 0,
          retryAt: mark ? mark.lastAt + rateLimitBackoffMs(mark.strikes) : now,
          blocked: mark?.blockedAt !== undefined,
          counted: false,
        }
        return
      }
      out = { ...this.noteRateLimitStrikeInState(state, ticket, nodeId, now, options.detail), counted: true }
      if (ref && ref.round === options.round) ref.rateLimitedAt = now
    })
    return out
  }

  /** #80：计数 +1；达到阈值即在同一事务里熔断。只改 state，不自己开事务。 */
  private noteRateLimitStrikeInState(
    state: Store,
    ticket: Ticket,
    nodeId: string,
    now: number,
    detail?: string,
  ): { strikes: number; retryAt: number; blocked: boolean } {
    const prev = ticket.rateLimit && ticket.rateLimit.nodeId === nodeId ? ticket.rateLimit : undefined
    const strikes = (prev?.strikes ?? 0) + 1
    ticket.rateLimit = { nodeId, strikes, firstAt: prev?.firstAt ?? now, lastAt: now }
    ticket.updatedAt = now
    const retryAt = now + rateLimitBackoffMs(strikes)
    if (strikes >= RATE_LIMIT_CIRCUIT_STRIKES) {
      this.tripRateLimitCircuitInState(state, ticket, nodeId, now, detail)
      return { strikes, retryAt, blocked: true }
    }
    return { strikes, retryAt, blocked: false }
  }

  /**
   * #80 熔断（幂等）：关闭该节点活跃的 dispatch / recover 项 → 票转 blocked + waitReason=waiting_host → 一条 comment。
   * 不写 user_action_required、不写 notifyResultMissing、不算 waiting_human。
   */
  async tripRateLimitCircuit(ticketId: string, nodeId: string, options: { now?: number; detail?: string } = {}): Promise<Ticket> {
    const now = options.now ?? this.now()
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      this.tripRateLimitCircuitInState(state, current, nodeId, now, options.detail)
      ticket = current
    })
    return ticket
  }

  private tripRateLimitCircuitInState(state: Store, ticket: Ticket, nodeId: string, now: number, detail?: string): void {
    const mark = ticket.rateLimit
    if (!mark || mark.nodeId !== nodeId) return
    if (mark.blockedAt) return
    // 1) 关闭该节点活跃的派发 / 恢复项，否则 not_current_node 会继续触发 queue-stuck 告警。
    const obligations = state.obligations ?? []
    state.obligations = obligations
    for (let index = 0; index < obligations.length; index++) {
      const item = obligations[index]!
      if (item.ticketId !== ticket.id || item.nodeId !== nodeId) continue
      if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
      if (!isActiveObligation(item)) continue
      // #80 审查 r4 N4：熔断关闭的项不再保留 rateLimit 标记（与 claim / 普通失败同口径清理）。
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, rateLimit: _rateLimit, ...rest } = item
      obligations[index] = {
        ...rest,
        state: 'done',
        completedAt: now,
        updatedAt: now,
        closedReason: RATE_LIMIT_CLOSED_REASON,
      }
    }
    // 2) blocked + waiting_host（不算等待人工）。
    ticket.rateLimit = { ...mark, blockedAt: now }
    ticket.blockedFrom = nodeId
    ticket.status = 'blocked'
    ticket.waitReason = 'waiting_host'
    ticket.executionState = 'blocked'
    ticket.updatedAt = now
    // 3) 一条 comment 说清连续次数 / 最后错误 / 解除方式。
    const round = ticket.nodeSessions?.[nodeId]?.round
    this.pushActivity(state, {
      ticketId: ticket.id,
      type: 'comment',
      actor: 'host',
      nodeId,
      ...(round !== undefined ? { round } : {}),
      text:
        `节点「${nodeId}」连续 ${mark.strikes} 次命中账号限流（429），已熔断：任务转为 blocked（waiting_host），不再自动重派。` +
        `解除：配额缓解后由 main 调 alflow_move_ticket(to="${nodeId}") 或 alflow_dispatch(nodeId="${nodeId}", force=true)，解除后连续计数清零。` +
        (detail ? ` 最后一次错误：${detail.slice(0, 300)}` : ''),
    })
  }

  /**
   * #80 熔断解除（main 显式动作）：queueDispatch / dispatch 的 force=true 路径共用（审查 r2 m4 去重）。
   * 条件：票停在 blocked、blockedFrom=要重派的节点、waitReason=waiting_host、且 rateLimit.blockedAt 存在。
   * 解除：回到该节点、清 blockedFrom / waitReason / rateLimit，写一条 comment；返回是否解除。
   */
  private liftRateLimitCircuitInState(state: Store, ticket: Ticket, nodeId: string, actor: string): boolean {
    if (
      ticket.status !== 'blocked'
      || ticket.blockedFrom !== nodeId
      || ticket.waitReason !== 'waiting_host'
      || ticket.rateLimit?.blockedAt === undefined
    ) return false
    ticket.status = nodeId
    delete ticket.blockedFrom
    delete ticket.waitReason
    delete ticket.rateLimit
    ticket.updatedAt = this.now()
    this.pushActivity(state, {
      ticketId: ticket.id,
      type: 'comment',
      actor,
      text: `限流熔断解除：main 以 alflow_dispatch(force=true) 重派节点「${nodeId}」，连续 429 计数清零。`,
    })
    return true
  }

  /** 领取一条可用工作项；租约过期会自动回收，同一 worker 单飞。 */
  async claimWorkObligation(
    workerId: string,
    options: { now?: number; leaseMs?: number; kinds?: WorkObligationKind[] } = {},
  ): Promise<WorkObligation | undefined> {
    const now = options.now ?? this.now()
    const leaseMs = options.leaseMs ?? 120_000
    // #80 并发闸门：达上限时只允许领取 advance / decision（它们不启动子代理），
    // 必须在领取（attempts +1）之前按 kind 过滤掉 dispatch / recover——不能「先领取再放回」。
    const kindFilter = options.kinds ? new Set(options.kinds) : undefined
    const eligible = (candidate: WorkObligation): boolean => {
      if (kindFilter && !kindFilter.has(candidate.kind)) return false
      return (candidate.state === 'pending' && candidate.availableAt <= now)
        || (candidate.state === 'leased' && (candidate.leaseUntil ?? 0) <= now)
    }
    const snapshot = await this.store.snapshot()
    const available = (snapshot.state.obligations ?? []).some(eligible)
    if (!available) return undefined
    let claimed: WorkObligation | undefined
    await this.store.update((state) => {
      state.obligations ??= []
      const candidates = state.obligations
        .map((candidate, index) => ({ candidate, index }))
        .filter(({ candidate }) => eligible(candidate))
        .sort((left, right) => {
          const rank: Record<WorkObligationKind, number> = { recover: 0, held: 1, dispatch: 2, advance: 3, decision: 4 }
          return rank[left.candidate.kind] - rank[right.candidate.kind]
            || left.candidate.createdAt - right.candidate.createdAt
            || left.candidate.id.localeCompare(right.candidate.id)
        })
      const selected = candidates[0]
      if (!selected) return
      // #112 R2：held 到期被领取后才转为普通 dispatch 项（会走 #80 并发闸门与 429 退避，不绕过 worker）。
      const wasHeld = selected.candidate.kind === 'held'
      const next: WorkObligation = {
        ...selected.candidate,
        ...(wasHeld ? { kind: 'dispatch' as const } : {}),
        state: 'leased',
        leasedBy: workerId,
        leaseUntil: now + leaseMs,
        attempts: selected.candidate.attempts + 1,
        updatedAt: now,
      }
      if (wasHeld) {
        const heldMs = state.settings?.heldReleaseMs ?? HELD_RELEASE_MS
        const minutes = Math.max(1, Math.round(heldMs / 60_000))
        next.reason = `${selected.candidate.reason ? `${selected.candidate.reason}；` : ''}main 未在 ${minutes} 分钟内派发，宿主按默认派发`
        // 自动放行后恢复普通自动派发（与 alflow_dispatch 显式派发同一口径）。
        const ticket = state.tickets.find((entry) => entry.id === selected.candidate.ticketId)
        if (ticket?.autoDispatch === false) delete ticket.autoDispatch
        this.pushActivity(state, {
          ticketId: selected.candidate.ticketId,
          type: 'comment',
          actor: 'host',
          nodeId: selected.candidate.nodeId,
          text: `held ${minutes} 分钟到期：main 未在 ${minutes} 分钟内派发，宿主按默认派发`,
        })
      }
      // #80：领取即离开「被闸门跳过」状态 → 清掉 gateSkip 标记。
      delete next.gateSkip
      // #80 审查 r2 M2：领取即消费了本次限流标记；否则本次普通失败会复用旧的 rateLimit 标记，
      // queued[] 误判 rate_limited，且告警循环对 rate_limited continue → queue-stuck 漏报。
      delete next.rateLimit
      state.obligations[selected.index] = next
      claimed = { ...next }
    })
    return claimed
  }

  /** 主会话是否还有由宿主接管、尚未完成的派发/恢复工作项。 */
  async hasPendingHostDispatch(sessionId: string): Promise<boolean> {
    if (!sessionId) return false
    const { state } = await this.store.snapshot()
    const ticketIds = new Set(state.tickets.filter((ticket) => ticket.sessionId === sessionId).map((ticket) => ticket.id))
    return (state.obligations ?? []).some((item) =>
      ticketIds.has(item.ticketId)
      && (item.kind === 'dispatch' || item.kind === 'recover')
      && (item.state === 'pending' || item.state === 'leased'))
  }

  async completeWorkObligation(id: string, now = this.now(), options: { closedReason?: string } = {}): Promise<void> {
    await this.store.update((state) => {
      const index = state.obligations?.findIndex((candidate) => candidate.id === id) ?? -1
      if (index < 0 || !state.obligations) return
      // #80 审查 r4 N4：done 项不再残留 rateLimit 标记。
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, rateLimit: _rateLimit, ...rest } = state.obligations[index]!
      state.obligations[index] = {
        ...rest,
        state: 'done',
        completedAt: now,
        updatedAt: now,
        ...(options.closedReason ? { closedReason: options.closedReason } : {}),
      }
    })
  }

  async failWorkObligation(
    id: string,
    error: string,
    options: { now?: number; maxAttempts?: number; retryMs?: number; availableAt?: number; rateLimit?: boolean } = {},
  ): Promise<{ rateLimited?: boolean; strikes?: number; retryAt?: number; blocked?: boolean }> {
    const now = options.now ?? this.now()
    const maxAttempts = options.maxAttempts ?? 3
    let outcome: { rateLimited?: boolean; strikes?: number; retryAt?: number; blocked?: boolean } = {}
    await this.store.update((state) => {
      const index = state.obligations?.findIndex((candidate) => candidate.id === id) ?? -1
      if (index < 0 || !state.obligations) return
      const current = state.obligations[index]!
      // 已被熔断关闭（done）的项不再被失败路径重新打开。
      if (current.state === 'done' || current.state === 'failed') return
      // #80 审查 r2 M2：rest 里不能保留上一次的 rateLimit 标记；普通失败分支尤其必须清掉，
      // 否则退避到期后的非限流失败仍会被 queued[] 标成 rate_limited（并跳过 queue-stuck 告警）。
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, rateLimit: _priorRateLimit, ...rest } = current
      const ticket = state.tickets.find((entry) => entry.id === rest.ticketId)
      // 调用方显式传 rateLimit=true，或（仅 dispatch / recover）错误文本命中最小契约（429 + rate/quota 关键字）；
      // 纯数字「429 个用例」不会被 isRateLimitSignal 判为限流。
      // #80 审查 r5 S1：字符串兜底必须限定 kind —— advance / decision 的普通失败消息里出现
      // 「429 Too Many Requests」不能计 strike，否则 3 次普通失败就会把票误熔断成 blocked(waiting_host)。
      const dispatchOrRecover = rest.kind === 'dispatch' || rest.kind === 'recover'
      const rateLimited = options.rateLimit === true
        || (options.rateLimit === undefined && dispatchOrRecover && isRateLimitSignal({ message: error }))
      if (rateLimited && ticket) {
        // #80 路径 A：派发期 429 → 独立退避表（1 / 2 / 4 / 8 分钟，按连续 strike 档位）；第 3 次熔断。
        const result = this.noteRateLimitStrikeInState(state, ticket, rest.nodeId, now, error)
        outcome = { rateLimited: true, strikes: result.strikes, retryAt: result.retryAt, blocked: result.blocked }
        if (result.blocked) return
        state.obligations[index] = {
          ...rest,
          state: 'pending',
          availableAt: result.retryAt,
          lastError: error.slice(0, 500),
          rateLimit: { at: now, strike: result.strikes, retryAt: result.retryAt },
          updatedAt: now,
        }
        return
      }
      // 普通失败：同票同节点连续限流计数清零（一次非限流失败打破连续）。
      if (ticket?.rateLimit && ticket.rateLimit.nodeId === rest.nodeId) {
        delete ticket.rateLimit
        ticket.updatedAt = now
      }
      const exhausted = rest.attempts >= maxAttempts
      state.obligations[index] = {
        ...rest,
        state: exhausted ? 'failed' : 'pending',
        ...(exhausted
          ? {}
          : { availableAt: options.availableAt ?? now + (options.retryMs ?? 15_000) * Math.max(1, rest.attempts) }),
        lastError: error.slice(0, 500),
        updatedAt: now,
      }
    })
    return outcome
  }

  async waitWorkObligation(
    id: string,
    now = this.now(),
    options: { manualOnly?: boolean; decisionKind?: DecisionKind; holdReason?: WorkObligation['holdReason'] } = {},
  ): Promise<void> {
    await this.store.update((state) => {
      const index = state.obligations?.findIndex((candidate) => candidate.id === id) ?? -1
      if (index < 0 || !state.obligations) return
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = state.obligations[index]!
      state.obligations[index] = {
        ...rest,
        state: 'waiting_user',
        ...(options.manualOnly ? { manualOnly: true } : {}),
        ...(options.holdReason ? { holdReason: options.holdReason } : {}),
        // #55 R1-2：advance / dispatch 转入等待时一并记下归谁处理。
        ...(options.decisionKind ? { decisionKind: options.decisionKind } : {}),
        updatedAt: now,
      }
    })
  }

  /** 这一轮是否有 result 落盘：优先 verdict（gate），否则看同一节点在 startedAt 之后的 result 活动。 */
  private roundHasResult(activities: Activity[] | undefined, nodeId: string, ref: NodeSessionRef): boolean {
    if (ref.verdict) return true
    return !!activities?.some((activity) => activity.from === nodeId && activity.at >= ref.startedAt)
  }

  /**
   * M31：把一轮标记为「已中断，host 接管续跑」。原子设置 interruptedAt + autoResume{count:1,status:'requested'}。
   * 已结束 / 不在当前节点 / 已经计数过 → marked:false，不消耗次数、不改数据。
   */
  async markNodeInterrupted(
    ticketId: string,
    nodeId: string,
    input: { reason: AutoResumeReason; now?: number; autoResume?: boolean; note?: string },
  ): Promise<{ marked: boolean; round?: number }> {
    let marked = false
    let round: number | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref || ref.finishedAt || current.status !== nodeId) return
      if ((ref.autoResume?.count ?? 0) >= AUTO_RESUME_MAX) return
      const at = input.now ?? this.now()
      ref.interruptedAt = at
      ref.state = 'interrupted'
      if (input.autoResume !== false) {
        ref.autoResume = { count: (ref.autoResume?.count ?? 0) + 1, at, status: 'requested', reason: input.reason }
      }
      current.updatedAt = at
      marked = true
      round = ref.round
      if (input.note) {
        this.pushActivity(state, {
          ticketId,
          type: 'comment',
          from: nodeId,
          actor: 'host',
          round: ref.round,
          text: input.note,
        })
      }
    })
    return { marked, ...(round !== undefined ? { round } : {}) }
  }

  /** host 判定这一轮卡住（turn 没结束 / job 没 settle / 工具没返回）；幂等。 */
  async markNodeStuck(
    ticketId: string,
    nodeId: string,
    input: { reason: string; now?: number },
  ): Promise<{ marked: boolean; round?: number }> {
    let marked = false
    let round: number | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref || ref.finishedAt || ref.supersededAt || ref.interruptedAt) return
      if (ref.state === 'stuck') return
      const at = input.now ?? this.now()
      ref.state = 'stuck'
      ref.stuckAt = at
      ref.stuckReason = input.reason
      current.updatedAt = at
      marked = true
      round = ref.round
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        round: ref.round,
        text: `节点「${nodeId}」第 ${ref.round} 轮判定为卡住：${input.reason}`,
      })
    })
    return { marked, ...(round !== undefined ? { round } : {}) }
  }

  /**
   * host 判定这一轮已经结束、但没有可自动结算的结果（unknown / agent_yielded / gate 缺 verdict）。
   * 和 stuck 区分：ended_no_result 是「会话已结束等人回写」，stuck 是「会话还在但没进展」。
   */
  async markNodeEndedNoResult(
    ticketId: string,
    nodeId: string,
    input: { round?: number; reason?: string; now?: number; hostDispatchError?: string } = {},
  ): Promise<{ marked: boolean; round?: number }> {
    let marked = false
    let round: number | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref || ref.finishedAt || ref.supersededAt || ref.interruptedAt) return
      if (input.round !== undefined && ref.round !== input.round) return
      if (ref.state === 'ended_no_result') return
      const at = input.now ?? this.now()
      ref.state = 'ended_no_result'
      delete ref.stuckAt
      delete ref.stuckReason
      if (input.hostDispatchError) ref.hostDispatchError = input.hostDispatchError.slice(0, 500)
      current.updatedAt = at
      marked = true
      round = ref.round
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        round: ref.round,
        text: `节点「${nodeId}」第 ${ref.round} 轮已结束但没有可自动结算的结果（${input.reason ?? 'unknown'}），等待编排会话处理。`,
      })
    })
    return { marked, ...(round !== undefined ? { round } : {}) }
  }

  /**
   * 给 main 的紧凑决策视图：不读原始日志，只聚合当前未结算 / 未绑定 / 孤儿轮次。
   * needs_decision 默认给「卡住 / 已结束待回写 / 未绑定 / 已中断」；all 才包含 running / orphan。
   */
  async orchestrationSnapshot(
    options: { projectId?: string; filter?: 'needs_decision' | 'all'; limit?: number } = {},
  ): Promise<{
    asOf: number
    counts: Record<string, number | Record<string, number>>
    protocol: string[]
    items: Array<{
      ticketId: string
      ticketNumber?: number
      title?: string
      projectId?: string
      nodeId: string
      round: number
      state?: string
      reason: string
      agentName: string
      sessionId: string
      startedAt: number
      summary?: string
      suggestedAction: string
    }>
    /** #55 R4-1：排队 / 等待中的宿主工作项（pending / leased / waiting_user，票非终态）。 */
    queued: Array<{
      itemId: string
      dedupeKey: string
      ticketId: string
      ticketNumber?: number
      title?: string
      projectId?: string
      nodeId: string
      kind: WorkObligationKind
      state: WorkObligation['state']
      reason: QueueReason
      queuedAt: number
      queuedForMs: number
      availableAt: number
      attempts: number
      lastError?: string
      decisionKind?: DecisionKind
      suggestedAction: string
    }>
    /** #42 D2：预览类 override 达到阈值（默认 2）的票级提示；只提示不阻断。 */
    hints: Array<{
      ticketId: string
      ticketNumber?: number
      title?: string
      projectId?: string
      reason: 'env_template_may_be_misconfigured'
      suggestedAction: string
      previewOverrideCount: number
      lastAt?: number
      codes: string[]
    }>
    /** #112 R5：R1 判定应有工作项但当前没有、且不是人工门禁的票（带原因与停留起点）。 */
    stalled: Array<{ ticketId: string; number: number; nodeId: string; reason: string; since: number }>
    /** #112 R5：人工门禁票（不算 stalled；对账下零动作）。 */
    waiting_user: Array<{ ticketId: string; number: number; nodeId: string; gateKind: string; since: number }>
  }> {
    const [unsettled, unbound, orphan, interrupted] = await Promise.all([
      this.listUnsettledNodeSessions(),
      this.listUnboundNodeSessions(),
      this.listOrphanNodeSessions(),
      this.listInterruptedNodeSessions(),
    ])
    const { state } = await this.store.snapshot()
    const ticketById = new Map(state.tickets.map((t) => [t.id, t]))
    const items: Array<{
      ticketId: string
      ticketNumber?: number
      title?: string
      projectId?: string
      nodeId: string
      round: number
      state?: string
      reason: string
      agentName: string
      sessionId: string
      startedAt: number
      summary?: string
      suggestedAction: string
    }> = []
    const seen = new Set<string>()
    const push = (
      entry: { ticketId: string; nodeId: string; ref: NodeSessionRef },
      reason: string,
      suggestedAction: string,
    ) => {
      const t = ticketById.get(entry.ticketId)
      if (options.projectId && t?.projectId !== options.projectId) return
      const key = `${entry.ticketId}:${entry.nodeId}:${entry.ref.round}:${reason}`
      if (seen.has(key)) return
      seen.add(key)
      items.push({
        ticketId: entry.ticketId,
        ...(t ? { ticketNumber: t.number, title: t.title, projectId: t.projectId } : {}),
        nodeId: entry.nodeId,
        round: entry.ref.round,
        state: entry.ref.state ?? (reason === 'unbound' ? 'unbound' : 'running'),
        reason,
        agentName: entry.ref.agentName,
        sessionId: entry.ref.sessionId,
        startedAt: entry.ref.startedAt,
        ...(entry.ref.summary ? { summary: entry.ref.summary } : {}),
        suggestedAction,
      })
    }
    for (const e of unsettled) {
      const st = e.ref.state
      const reason =
        st === 'stuck'
          ? 'stuck'
          : st === 'ended_no_result'
            ? 'ended_no_result'
            : st === 'interrupted'
              ? 'interrupted'
              : e.ref.bindPending || !e.ref.sessionId
                ? 'unbound'
                : 'running'
      const action =
        reason === 'stuck'
          ? 'alflow_interrupt_node / alflow_read_node_session'
          : reason === 'ended_no_result'
            ? 'alflow_record_result / alflow_read_node_session / alflow_interrupt_node'
            : reason === 'interrupted'
              ? 'alflow_dispatch(force=true) / alflow_record_result'
              : reason === 'unbound'
                ? 'alflow_bind_node_child / alflow_dispatch(force=true)'
                : 'wait'
      push(e, reason, action)
    }
    for (const e of unbound) push(e, 'unbound', 'alflow_bind_node_child / alflow_dispatch(force=true)')
    for (const e of orphan) push(e, 'orphan', 'cleanup / finishNodeRound')
    for (const e of interrupted) push(e, 'interrupted', 'alflow_dispatch(force=true) / alflow_record_result')
    const rank: Record<string, number> = { stuck: 0, unbound: 1, ended_no_result: 2, interrupted: 3, running: 4, orphan: 5 }
    const filtered = options.filter === 'all' ? items : items.filter((i) => i.reason !== 'running' && i.reason !== 'orphan')
    filtered.sort((a, b) => (rank[a.reason] ?? 9) - (rank[b.reason] ?? 9) || a.startedAt - b.startedAt)
    const limited = options.limit && options.limit > 0 ? filtered.slice(0, options.limit) : filtered
    const counts: Record<string, number> = {}
    for (const i of items) counts[i.reason] = (counts[i.reason] ?? 0) + 1
    // #55 R4-1：排队中的派发 / 推进 / 决策不再静默——按原因分类摆进快照。
    const now = this.now()
    const queued: Array<{
      itemId: string
      dedupeKey: string
      ticketId: string
      ticketNumber?: number
      title?: string
      projectId?: string
      nodeId: string
      kind: WorkObligationKind
      state: WorkObligation['state']
      reason: QueueReason
      queuedAt: number
      queuedForMs: number
      availableAt: number
      attempts: number
      lastError?: string
      decisionKind?: DecisionKind
      suggestedAction: string
    }> = []
    const queuedCounts: Record<string, number> = {}
    for (const item of state.obligations ?? []) {
      if (item.state !== 'pending' && item.state !== 'leased' && item.state !== 'waiting_user') continue
      const ticket = ticketById.get(item.ticketId)
      if (!ticket || ticket.archived || isFinalStatus(ticket.status)) continue
      if (options.projectId && ticket.projectId !== options.projectId) continue
      const classified = classifyQueueReason({ item, ticket, now })
      queued.push({
        itemId: item.id,
        dedupeKey: item.dedupeKey,
        ticketId: item.ticketId,
        ticketNumber: ticket.number,
        title: ticket.title,
        projectId: ticket.projectId,
        nodeId: item.nodeId,
        kind: item.kind,
        state: item.state,
        reason: classified.reason,
        queuedAt: item.createdAt,
        queuedForMs: Math.max(0, now - item.createdAt),
        availableAt: item.availableAt,
        attempts: item.attempts,
        ...(item.lastError ? { lastError: item.lastError.slice(0, 200) } : {}),
        ...(item.decisionKind ? { decisionKind: item.decisionKind } : {}),
        suggestedAction: classified.suggestedAction,
      })
      queuedCounts[classified.reason] = (queuedCounts[classified.reason] ?? 0) + 1
    }
    queued.sort((a, b) => a.queuedAt - b.queuedAt || a.itemId.localeCompare(b.itemId))
    const limitedQueued = options.limit && options.limit > 0 ? queued.slice(0, options.limit) : queued
    // #112 R5：stalled[]（应有工作项却没有）与 waiting_user[]（人工门禁）——只读判定，不写任何东西。
    const stalled: Array<{ ticketId: string; number: number; nodeId: string; reason: string; since: number }> = []
    const waiting_user: Array<{ ticketId: string; number: number; nodeId: string; gateKind: string; since: number }> = []
    const activeByTicket = new Map<string, WorkObligation[]>()
    for (const item of state.obligations ?? []) {
      if (!isActiveObligation(item)) continue
      const list = activeByTicket.get(item.ticketId) ?? []
      list.push(item)
      activeByTicket.set(item.ticketId, list)
    }
    for (const ticket of state.tickets) {
      if (ticket.archived) continue
      if (options.projectId && ticket.projectId !== options.projectId) continue
      const step = findStep(ticket.workflowSteps, ticket.status)
      // 人工门禁：waiting_user（blocked 即使不在 status 流程里也归这里）。
      const gate = humanGateOf(ticket, step, state)
      if (gate) {
        waiting_user.push({
          ticketId: ticket.id,
          number: ticket.number,
          nodeId: ticket.status,
          gateKind: gate.gateKind,
          since: gate.since,
        })
        continue
      }
      if (isFinalStatus(ticket.status) || ticket.needsMapping) continue
      if (!step) continue
      // 父任务由子任务进度 / 集成逻辑处理，不按普通节点判 stalled。
      if (state.tickets.some((child) => child.parentId === ticket.id && !child.archived)) continue
      const activeAtNode = (activeByTicket.get(ticket.id) ?? []).some((item) => item.nodeId === ticket.status)
      if (activeAtNode) continue
      const ref = ticket.nodeSessions?.[ticket.status]
      const current = ref && !ref.supersededAt ? ref : undefined
      let reason: string | undefined
      let since = ticket.updatedAt || ticket.createdAt
      if (!step.assigneeRole) {
        // 非人工门禁的无角色节点：R1 只对关键 / 独立节点建 decision，其它节点不建项（不是 stalled）。
        if (!(step.critical || step.independent)) continue
        reason = 'no_role_without_decision'
      } else if (current && !current.finishedAt && !current.interruptedAt) {
        if (current.bindPending || !current.sessionId) {
          reason = 'unbound_without_recovery'
          since = current.startedAt
        } else {
          // 正在跑：等它回写即可，不算 stalled。
          continue
        }
      } else if (ref?.finishedAt && !ref.supersededAt) {
        since = ref.finishedAt
        if (ref.verdict === 'fail' || (ref.resultStatus === 'blocked' && !ref.verdict)) reason = 'fail_without_return'
        else if (ref.verdict === 'pass' || ref.resultStatus === 'completed') reason = 'completed_without_advance'
        else if (ref.resultStatus === 'failed') reason = 'failed_without_recovery'
        else reason = 'missing_writeback_decision'
      } else if (current) {
        // 未结算但没进入可判定分支（running / interrupted 等）→ 不算 stalled。
        continue
      } else {
        reason = ticket.autoDispatch === false ? 'held_without_obligation' : 'no_round_without_dispatch'
      }
      if (!reason) continue
      stalled.push({ ticketId: ticket.id, number: ticket.number, nodeId: ticket.status, reason, since })
    }
    stalled.sort((a, b) => a.since - b.since || a.number - b.number)
    waiting_user.sort((a, b) => a.since - b.since || a.number - b.number)
    // #42 D2：预览类 override 达到阈值的票附 reason + suggestedAction（只提示，不阻断任何门禁）。
    const overrideSummaries = previewOverrideSummaries(state.activities)
    const hints = state.tickets
      .filter((t) => !t.archived && (!options.projectId || t.projectId === options.projectId))
      .flatMap((t) => {
        const summary = overrideSummaries.get(t.id)
        if (!summary || summary.count < ENV_OVERRIDE_HINT_THRESHOLD) return []
        return [{
          ticketId: t.id,
          ticketNumber: t.number,
          title: t.title,
          projectId: t.projectId,
          reason: 'env_template_may_be_misconfigured' as const,
          suggestedAction:
            `本票已 ${summary.count} 次绕过预览门禁（${summary.codes.join(' / ')}）。用 alflow_env_status(ticketId) 查看，并核对环境模板是否配错：` +
            '无验收预览的票可在任务级覆盖声明 { "services": [], "device": { "kind": "none" } }；若宿主尚未发布 #42，这些历史覆盖是已知临时做法。',
          previewOverrideCount: summary.count,
          ...(summary.lastAt !== undefined ? { lastAt: summary.lastAt } : {}),
          codes: summary.codes,
        }]
      })
    return {
      asOf: now,
      counts: { ...counts, queued: queuedCounts, stalled: stalled.length, waiting_user: waiting_user.length },
      protocol: [...ORCHESTRATION_PROTOCOL],
      items: limited,
      queued: limitedQueued,
      hints,
      stalled,
      waiting_user,
    }
  }

  /** 按票 / 节点 / 类型 / 时间查活动事件（activity + inbox），给 main 做审计和下钻；不读原始会话日志。 */
  async queryEvents(
    options: { ticketId?: string; nodeId?: string; type?: string; since?: number; limit?: number } = {},
  ): Promise<{
    events: Array<{
      id: string
      source: 'activity' | 'inbox'
      type: string
      ticketId?: string
      nodeId?: string
      actor?: string
      text: string
      at: number
      round?: number
      read?: boolean
    }>
  }> {
    const { state } = await this.store.snapshot()
    const out: Array<{
      id: string
      source: 'activity' | 'inbox'
      type: string
      ticketId?: string
      nodeId?: string
      actor?: string
      text: string
      at: number
      round?: number
      read?: boolean
    }> = []
    for (const a of state.activities) {
      if (options.ticketId && a.ticketId !== options.ticketId) continue
      if (options.nodeId && a.from !== options.nodeId && a.to !== options.nodeId) continue
      if (options.type && a.type !== options.type) continue
      if (options.since && a.at < options.since) continue
      out.push({
        id: a.id,
        source: 'activity',
        type: a.type,
        ...(a.ticketId ? { ticketId: a.ticketId } : {}),
        nodeId: a.from ?? a.to,
        actor: a.actor,
        text: a.text,
        at: a.at,
        ...(a.round !== undefined ? { round: a.round } : {}),
      })
    }
    for (const e of state.inbox ?? []) {
      if (options.ticketId && e.ticketId !== options.ticketId) continue
      if (options.nodeId && e.nodeId !== options.nodeId) continue
      if (options.type && e.type !== options.type) continue
      if (options.since && e.createdAt < options.since) continue
      out.push({
        id: e.id,
        source: 'inbox',
        type: e.type,
        ...(e.ticketId ? { ticketId: e.ticketId } : {}),
        ...(e.nodeId ? { nodeId: e.nodeId } : {}),
        actor: e.actor,
        text: e.detail,
        at: e.createdAt,
        ...(e.round !== undefined ? { round: e.round } : {}),
        read: e.read,
      })
    }
    out.sort((a, b) => b.at - a.at)
    return { events: options.limit && options.limit > 0 ? out.slice(0, options.limit) : out.slice(0, 50) }
  }

  /**
   * 启动修复历史数据：
   * - 终态票 / 非当前节点的 open round → superseded（不再显示运行中、不再提醒）；
   * - sessionId 是短名（t-25-dev-frontend-1）→ 清空并标 bindPending；
   * - 同时解决这些轮次的未读提醒。
   */
  async repairLegacyRounds(options: { now?: number } = {}): Promise<{ superseded: number; unbound: number; creators: number }> {
    const now = options.now ?? this.now()
    let superseded = 0
    let unbound = 0
    let creators = 0
    await this.store.update((state) => {
      for (const t of state.tickets) {
        const final = isFinalStatus(t.status)
        // 同步未归档、未终态老票的节点角色（防止模板已改成 ui_designer 但老票快照还停在 developer）。
        if (!t.archived && !final) {
          const wf = state.workflows.find((w) => w.templateId === t.workflowId)
          if (wf) {
            for (const snap of t.workflowSteps) {
              const live = findStep(wf.steps, stepIdOf(snap))
              if (live?.assigneeRole && snap.assigneeRole !== live.assigneeRole) {
                const prev = snap.assigneeRole
                snap.assigneeRole = live.assigneeRole
                if (stepIdOf(snap) === t.status && (!t.assigneeRole || t.assigneeRole === prev)) {
                  t.assigneeRole = live.assigneeRole
                }
              }
            }
          }
        }
        // 老票没有 creatorSessionId：用 sessionId（建票 / 派发时的编排会话）补上，
        // 否则回复会退到项目当前 main，发到别的 agent。
        if (!t.creatorSessionId && t.sessionId && !final) {
          t.creatorSessionId = t.sessionId
          creators++
        }
        for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
          if (ref.sessionId && isShortAgentName(ref.sessionId)) {
            ref.sessionId = ''
            ref.bindPending = true
            unbound++
          }
          if (ref.sessionId && !ref.bindPending) {
            resolveBindingInbox(state, t.id, nodeId, ref.round)
          }
          if (!ref.finishedAt && !ref.supersededAt && !ref.interruptedAt && isOrphanNodeRound(t, nodeId, ref, state.activities)) {
            markRoundSuperseded(ref, now)
            ref.summary = ref.summary || '历史轮次已被取代（启动修复）'
            resolveRoundInbox(state, t.id, nodeId, ref.round)
            superseded++
          }
        }
      }
    })
    return { superseded, unbound, creators }
  }

  /**
   * 面板「绑定当前会话」：把回复的创建者 main 指到当前会话。
   * 低-4（代码审查 r1）：以前直接写 ticket.sessionId，绕过了 bindSession 的跨项目 / 子代理校验。
   * 现在首次写入 sessionId 时改用同一套 assertSessionBindable：面板按钮是用户显式动作
   * （handler 传 hostAuthorized: true，与 session.bind 同口径），但跨项目归属 / 子代理校验仍生效。
   */
  async bindCreator(
    ticketId: string,
    sessionId: string,
    actor = 'user',
    options: { hostAuthorized?: boolean } = {},
  ): Promise<Ticket> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。', 422, 'no_target_session')
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (isFinalStatus(current.status)) throw new ServiceError('任务已结束，不能再绑定创建者。', 422, 'ticket_finished')
      if (!current.sessionId) {
        this.assertSessionBindable(state, current, sessionId, options)
        current.sessionId = sessionId
      }
      current.creatorSessionId = sessionId
      current.updatedAt = this.now()
      const shortSession = shortSessionId(sessionId)
      this.pushActivity(state, { ticketId, type: 'comment', actor, text: `绑定创建者 main：${shortSession}` })
      ticket = current
    })
    return ticket
  }

  /**
   * M31：自动续跑投递失败（没有 sessionController / prompt 抛错 / accepted=false）。
   * status=failed、保留 interruptedAt，允许人工正常派发（dispatch 看到 interruptedAt 不要求 force）。
   */
  async markAutoResumeFailed(ticketId: string, nodeId: string, error?: string): Promise<{ failed: boolean }> {
    let failed = false
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref?.autoResume) return
      ref.autoResume.status = 'failed'
      failed = true
      this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        text: `🔁 自动续跑失败${error?.trim() ? `：${error.trim().slice(0, 300)}` : ''}`,
      })
    })
    return { failed }
  }

  /**
   * 记录宿主自动重派一次「从未创建真实子代理」的占位轮次。失败时保留原因，
   * 后续修复周期不再无限重试同一轮；main 工作队列仍可人工重派或收口。
   */
  async markHostDispatchAttempt(ticketId: string, nodeId: string, error?: string): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref) return
      ref.hostDispatchAttemptedAt = this.now()
      if (error?.trim()) ref.hostDispatchError = error.trim().slice(0, 500)
      else delete ref.hostDispatchError
      current.updatedAt = this.now()
      ticket = current
    })
    return ticket
  }

  /**
   * M31：写一条 host agent_message（kind=info）+ 一条 comment 活动。
   * 这是 host 的系统通知，不走 notifyUser 的「每票 5 条 agent 留言」额度；
   * 同票 + 同节点 + 同标题 + 同正文幂等（最多 1 条），不自动标已读。
   */
  async notifyAutoResume(input: {
    ticketId: string
    nodeId: string
    round: number
    count: number
    reason: AutoResumeReason
    detail: string
  }): Promise<{ created: boolean; inbox?: InboxEvent; activity?: Activity }> {
    let created = false
    let inbox: InboxEvent | undefined
    let activity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      const step = findStep(current.workflowSteps, input.nodeId)
      const nodeTitle = [...(step?.title || step?.name || stepIdOf(step) || input.nodeId)].slice(0, 22).join('')
      const title = `已自动续跑第 ${input.count} 次 · ${nodeTitle}`
      const detail = [...String(input.detail ?? '').trim()].slice(0, 1000).join('')
      state.inbox ??= []
      const same = state.inbox.find(
        (e) =>
          e.type === 'agent_message' &&
          e.actor === 'host' &&
          e.ticketId === input.ticketId &&
          e.nodeId === input.nodeId &&
          e.title === title &&
          e.detail === detail,
      )
      if (same) {
        inbox = same
        return
      }
      inbox = this.pushInbox(state, {
        type: 'agent_message',
        ticketId: input.ticketId,
        ticketNumber: current.number,
        projectId: current.projectId,
        title,
        detail,
        kind: 'info',
        actor: 'host',
        nodeId: input.nodeId,
      })
      created = true
      activity = this.pushActivity(state, {
        ticketId: input.ticketId,
        type: 'comment',
        from: input.nodeId,
        actor: 'host',
        text: `🔁 host 自动续跑：任务 #${current.number} 节点「${nodeTitle}」第 ${input.round} 轮中断（${AUTO_RESUME_REASON_LABEL[input.reason]}），已请求第 ${input.count} 次续跑`,
      })
    })
    return { created, ...(inbox ? { inbox } : {}), ...(activity ? { activity } : {}) }
  }

  /**
   * M32：启动恢复清单的 host 通知（一条，挂在清单第一张票上）。
   * 与 notifyUser 共用收件箱结构：actor=host、kind=info、不占 agent 的 5 条未读额度；
   * 每次注入都写一条新的（不做已读 / 同内容去重，保证第二次启动可追踪）；不改 status / version / waitReason / updatedAt。
   */
  async notifyStartupRecovery(input: {
    ticketId: string
    title: string
    detail: string
    /** 本轮清单实际列了几张票（活动流留痕用）。 */
    listed: number
  }): Promise<{ created: boolean; inbox?: InboxEvent; activity?: Activity }> {
    let created = false
    let inbox: InboxEvent | undefined
    let activity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      const title = [...String(input.title ?? '').trim()].slice(0, 40).join('')
      const detail = [...String(input.detail ?? '').trim()].slice(0, 1000).join('')
      state.inbox ??= []
      // M32 审查：每次注入都要可追踪，不做已读 / 同内容去重（同进程重复注入由 host 的签名拦住）。
      inbox = this.pushInbox(state, {
        type: 'agent_message',
        ticketId: input.ticketId,
        ticketNumber: current.number,
        projectId: current.projectId,
        title,
        detail,
        kind: 'info',
        actor: 'host',
        nodeId: current.status,
      })
      created = true
      activity = this.pushActivity(state, {
        ticketId: input.ticketId,
        type: 'comment',
        actor: 'host',
        text: `📋 host 启动恢复清单：列出 ${Math.max(0, Math.trunc(input.listed))} 张票，已注入编排会话，由 main 决定处理`,
      })
    })
    return { created, ...(inbox ? { inbox } : {}), ...(activity ? { activity } : {}) }
  }

  /** M31：自动续跑被跳过 / 失败时写 user_action_required（同票未读去重），让用户知道要手动处理。 */
  async notifyResumeBlocked(ticketId: string, nodeId: string, reason: string): Promise<InboxEvent | undefined> {
    let created: InboxEvent | undefined
    await this.store.update((state) => {
      const t = this.getTicket(state, ticketId)
      state.inbox ??= []
      const step = findStep(t.workflowSteps, nodeId)
      const nodeTitle = (step?.title || step?.name || stepIdOf(step) || nodeId).slice(0, 60)
      const text = [...String(reason ?? '').trim()].slice(0, 500).join('') || '自动续跑已停止'
      // #130：自动续跑阻断归 main 队列（main.resume_blocked），不再打扰用户；条件达成后由 reconcile 关闭。
      const existing = state.inbox.find((e) => e.messageType === 'main.resume_blocked' && e.ticketId === ticketId
        && (e.nodeId ?? nodeId) === nodeId && isMainPendingMessage(e))
      if (existing) {
        created = existing
        return
      }
      created = appendMessageToState(state, {
        messageType: 'main.resume_blocked',
        factKey: `ticket:${ticketId}:resume-blocked:${nodeId}`,
        ticketId,
        ticketNumber: t.number,
        projectId: t.projectId,
        nodeId,
        title: '自动续跑已停止',
        actor: 'host',
        detail: `节点「${nodeTitle}」的自动续跑已停止：${text}`,
        producer: 'notifyResumeBlocked',
        reopen: true,
      }, this.now())
    })
    return created
  }

  /**
    * #35：宿主把 unknown effect 交给任务 main 会话核实时记账——活动流 comment（actor=host）
    * + 一条 host info 留言（同票同 effect 集合去重，不占 agent 的 5 条额度，也不写 user_action_required）。
    */
  async noteEffectDelegation(
    ticketId: string,
    input: { effectIds: readonly string[]; detail: string; method: 'steer' | 'queue'; runKind: 'main' | 'child'; nodeId?: string },
  ): Promise<{ activity: Activity; inbox?: InboxEvent; deduped: boolean }> {
    const detail = String(input.detail ?? '').trim().slice(0, 1_200)
    const effectIds = [...new Set(input.effectIds.map((id) => String(id ?? '').trim()).filter(Boolean))].sort()
    // #130：main.effect_confirm 的 fact 按 effect 集合稳定去重（同一集合重复委派不新增记录）。
    const factKey = `ticket:${ticketId}:effect-confirm:${effectIds.join(',') || 'unknown'}`
    const title = '副作用结果待确认，已交由 agent 核实'
    const message = `${detail}结果待确认，已交由任务 agent 核实；无需你操作，也可以在任务页手动确认。`
    let activity!: Activity
    let inbox: InboxEvent | undefined
    let deduped = false
    await this.store.update((state) => {
      const ticket = this.getTicket(state, ticketId)
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: 'host',
        text: `${detail}结果待确认，已交由任务 main 核实（${input.method === 'steer' ? '运行中插入' : '下一轮'}）；无需用户操作。`,
      })
      state.inbox ??= []
      // 委派成功：用户侧 effect 确认关闭（不再打扰用户），由 main.effect_confirm 承接。
      for (const e of state.inbox) {
        if ((e.status ?? 'pending') !== 'pending') continue
        if (e.messageType === 'user.effect_confirm' && effectIds.some((id) => e.factKey === `effect:${id}`)) {
          closeCanonicalMessage(e, 'effect_delegated', this.now())
        }
      }
      const same = state.inbox.find((event) => event.messageType === 'main.effect_confirm' && event.factKey === factKey && (event.status ?? 'pending') === 'pending')
      if (same) {
        deduped = true
        inbox = same
        return
      }
      // 集合变化：旧的 main.effect_confirm 被新 fact 取代（历史保留）。
      for (const e of state.inbox) {
        if ((e.status ?? 'pending') === 'pending' && e.messageType === 'main.effect_confirm' && e.ticketId === ticketId && e.factKey !== factKey) {
          closeCanonicalMessage(e, 'effect_superseded', this.now())
        }
      }
      inbox = appendMessageToState(state, {
        messageType: 'main.effect_confirm',
        factKey,
        ticketId,
        ticketNumber: ticket.number,
        projectId: ticket.projectId,
        actor: 'host',
        title,
        detail: message,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        producer: 'noteEffectDelegation',
        reopen: true,
      }, this.now())
    })
    return { activity, ...(inbox ? { inbox } : {}), deduped }
  }

  /**
   * #35：副作用结果被确认后的活动流记录。actor 如实反映谁给的结论（main / user / host），
   * 证据全文保留——包括规则 D 的「证据不足，按已执行 / 未执行处理」前缀。
   */
  async recordEffectConfirmation(
    ticketId: string,
    input: {
      effectIds: readonly string[]
      outcome: 'executed' | 'not_executed'
      evidence: string
      decidedBy: 'main' | 'user' | 'host'
      actorSessionId?: string
      detail: string
    },
  ): Promise<Activity> {
    const evidence = String(input.evidence ?? '').trim().slice(0, 2_000)
    const outcomeLabel = input.outcome === 'executed' ? '已执行' : '未执行'
    const who = input.decidedBy === 'main' ? 'main' : input.decidedBy === 'host' ? '宿主' : '用户'
    const text = [
      `${who}确认${input.detail}结果：${outcomeLabel}；依据：${evidence}`,
      input.decidedBy === 'main' ? `effectId：${input.effectIds.join('、')}` : '',
    ].filter(Boolean).join('\n')
    let activity!: Activity
    await this.store.update((state) => {
      this.getTicket(state, ticketId)
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: input.decidedBy,
        ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
        text,
      })
      // #130：副作用已确认 → 条件关闭对应 user/main effect_confirm（effect.confirmed），不改用户 read。
      const confirmed = new Set(input.effectIds.map((id) => String(id ?? '').trim()).filter(Boolean))
      for (const e of state.inbox ?? []) {
        if ((e.status ?? 'pending') !== 'pending') continue
        if (e.messageType === 'user.effect_confirm') {
          if (confirmed.has((e.factKey ?? '').replace(/^effect:/, ''))) closeCanonicalMessage(e, 'effect_confirmed', this.now())
        } else if (e.messageType === 'main.effect_confirm' && e.ticketId === ticketId) {
          const keyIds = (e.factKey ?? '').split(':').pop()?.split(',').filter(Boolean) ?? []
          if (keyIds.length > 0 && keyIds.every((id) => confirmed.has(id))) closeCanonicalMessage(e, 'effect_confirmed', this.now())
        }
      }
    })
    return activity
  }

  /**
   * #130 收件箱查询：默认兼容用户收件箱语义 = user + pending + 未读。
   * recipient/scope 显式指定时才返回 main/log/已关闭（排查用）；main 不按 read 隐藏。
   */
  async listInbox(options: { unreadOnly?: boolean; recipient?: 'user' | 'main' | 'log' | 'all'; scope?: 'pending' | 'all'; projectId?: string; ticketId?: string; messageType?: string } = {}): Promise<InboxEvent[]> {
    const { state } = await this.store.snapshot()
    const recipient = options.recipient ?? 'user'
    const scope = options.scope ?? 'pending'
    const all = [...(state.inbox ?? [])].sort((a, b) => b.createdAt - a.createdAt)
    return all.filter((e) => {
      if (!e.recipient || !e.messageType) return false
      if (recipient !== 'all' && e.recipient !== recipient) return false
      // #130 审查 N1：作用域过滤对 user 与 main/log/all 一视同仁（此前 user 分支提前 return，忽略 projectId/ticketId/messageType）。
      if (options.projectId && e.projectId !== options.projectId) return false
      if (options.ticketId && e.ticketId !== options.ticketId) return false
      if (options.messageType && e.messageType !== options.messageType) return false
      if (recipient === 'user') {
        if ((e.status ?? 'pending') !== 'pending') return false
        // 默认只看用户未读；unreadOnly=false 返回全部 user pending（已读 pending 仍在）。
        if ((options.unreadOnly ?? true) && e.read === true) return false
        return true
      }
      // 非 user：main 不按 read 隐藏；scope=all 才含已关闭。
      if (scope === 'pending' && (e.status ?? 'pending') !== 'pending') return false
      return true
    })
  }

  /** main 队列：recipient=main && status=pending（不按 read 隐藏、不自动转用户）。 */
  async listMainQueue(options: { projectId?: string; ticketId?: string; messageType?: string } = {}): Promise<InboxEvent[]> {
    return this.listInbox({ recipient: 'main', scope: 'pending', unreadOnly: false, ...options })
  }

  /**
   * #133：自动更新等待任务空闲超时 → 记录一条 host 留痕提醒。
   * 合并 #130 后，info 类进展不再进入用户收件箱（用户侧提示仍由顶部 UpdateStatusBar 展示）；
   * 这里改走统一消息入口，收件人由注册表解析为 log（不进用户收件箱/同步、不计未读），保留审计与去重。
   * 同项目同一版本超时提醒共用同一 fact，内容相同不新增/revision 不涨；不同阻塞任务/时长会更新同一条日志。
   */
  async notifyUpdateRestartTimeout(input: {
    version: string
    waitedMs: number
    blockingTasks: readonly string[]
    projectId?: string
  }): Promise<{ created: boolean; inbox?: InboxEvent }> {
    let created = false
    let inbox: InboxEvent | undefined
    const minutes = Math.max(1, Math.round(input.waitedMs / 60_000))
    // 任务摘要先收敛（最多 3 条 + 总数、200 字以内），保证后面的「请重启」指引不会被 detail 截断吃掉。
    const taskList = input.blockingTasks.map((task) => task.trim()).filter(Boolean)
    const tasks = (taskList.length === 0
      ? '未知任务'
      : `${taskList.slice(0, 3).join('、').slice(0, 200)}${taskList.length > 3 ? ` 等 ${taskList.length} 个任务` : ''}`)
    const title = '工作台更新已安装，请重启 DSH 生效'.slice(0, 40)
    const detail = `工作台更新 ${input.version} 已安装到磁盘（等待任务空闲超过 ${minutes} 分钟）；仍在运行：${tasks}。请完整退出并重新打开 DSH 使新版本生效（一次重启即可）；若当前任务不能中断，请先保存进度再重启。`.slice(0, 500)
    await this.store.update((state) => {
      const projectId = input.projectId
        ?? state.projects.find((project) => !project.archived)?.id
      if (!projectId) return
      const factKey = `log:update-restart-timeout:${projectId}:${input.version}`
      const before = (state.inbox ?? []).find((e) => e.messageType === 'log.progress' && e.factKey === factKey && e.projectId === projectId)
      inbox = appendMessageToState(state, {
        messageType: 'log.progress',
        factKey,
        projectId,
        title,
        detail,
        actor: 'host',
        producer: 'notifyUpdateRestartTimeout',
      }, this.now())
      created = !before
    })
    return { created, ...(inbox ? { inbox } : {}) }
  }

  /**
   * #130：alflow_mark_inbox_read 只做 main 消息的本地内部记账；不得修改 user 消息（用户已读只来自用户渠道），
   * 也不碰 log。传 user id 不生效并计入 rejected。
   */
  async markInboxRead(target: string[] | 'all'): Promise<{ marked: number; rejected: number; skipped: number }> {
    let marked = 0
    let rejected = 0
    let skipped = 0
    await this.store.update((state) => {
      const ids = Array.isArray(target) ? new Set(target) : undefined
      for (const e of state.inbox ?? []) {
        if (ids && !ids.has(e.id)) continue
        if (e.recipient !== 'main') {
          if (ids) rejected++
          continue
        }
        if (e.read) {
          skipped++
          continue
        }
        e.read = true
        e.updatedAt = this.now()
        marked++
      }
    }, { shouldCommit: () => marked > 0 || (Array.isArray(target) && rejected > 0) })
    return { marked, rejected, skipped }
  }

  /**
   * 用户渠道读动作（宿主面板 / H5 / 用户触发）：只标 recipient=user 的 read，不关闭事实、不改 status。
   * 与 alflow_mark_inbox_read（main 本地记账）分开，后者不能碰 user。
   */
  async markUserInboxRead(target: string[] | 'all'): Promise<{ marked: number; rejected: number }> {
    let marked = 0
    let rejected = 0
    await this.store.update((state) => {
      const ids = Array.isArray(target) ? new Set(target) : undefined
      const now = this.now()
      for (const e of state.inbox ?? []) {
        if (ids && !ids.has(e.id)) continue
        if (e.recipient !== 'user') {
          if (ids) rejected++
          continue
        }
        if (!isUserPendingMessage(e)) continue
        if (e.read === true) continue
        e.read = true
        e.updatedAt = now
        marked++
      }
    }, { shouldCommit: () => marked > 0 })
    return { marked, rejected }
  }

  /**
   * 用户显式 ack（仅宿主用户渠道命令调用；不注册 alflow 工具、不新增 web 写接口）：
   * 只对 ack 型 user 消息（当前 user.release_result）生效，置 resolved + resolutionReason=user_acknowledged。
   */
  async ackUserMessage(messageId: string, actor = 'user'): Promise<{ message: InboxEvent; changed: boolean }> {
    const id = String(messageId ?? '').trim()
    if (!id) throw new ServiceError('messageId 必填。', 422, 'message_id_required')
    let message!: InboxEvent
    let changed = false
    await this.store.update((state) => {
      const e = (state.inbox ?? []).find((item) => item.id === id)
      if (!e) throw new ServiceError('消息不存在。', 404, 'message_not_found')
      if (e.recipient !== 'user') throw new ServiceError('只能由用户渠道 ack 用户消息。', 403, 'user_ack_forbidden')
      const entry = getMessageEntry(e.messageType)
      if (!entry || !entry.ttlMs) throw new ServiceError('该消息不是可 ack 的用户确认项。', 409, 'message_not_ackable')
      message = e
      if ((e.status ?? 'pending') !== 'pending') return
      const now = this.now()
      e.status = 'resolved'
      e.resolvedAt = now
      e.resolutionReason = 'user_acknowledged'
      e.updatedAt = now
      e.revision = (e.revision ?? 1) + 1
      e.source = { actor, ...(e.source?.nodeId ? { nodeId: e.source.nodeId } : {}), ...(e.source?.round !== undefined ? { round: e.source.round } : {}), ...(e.source?.sessionId ? { sessionId: e.source.sessionId } : {}), producer: 'inbox.ack' }
      changed = true
    }, { shouldCommit: () => changed })
    return { message, changed }
  }

  /** 返工 / 打回后，这张票旧的验收 / 反馈请求失效：按条件关闭（不代替用户标已读）。 */
  async markReviewInboxRead(ticketId: string): Promise<{ marked: number }> {
    let marked = 0
    await this.store.update((state) => {
      this.getTicket(state, ticketId)
      for (const e of state.inbox ?? []) {
        if (e.ticketId !== ticketId) continue
        if (e.messageType !== 'user.review' && e.messageType !== 'user.confirm') continue
        if (closeCanonicalMessage(e, 'user_replied')) marked++
      }
    }, { shouldCommit: () => marked > 0 })
    return { marked }
  }

  // ── 设置 / 磁盘水位 / worktree 清理（M12-D） ──

  async getSettings(): Promise<WorkbenchSettings> {
    const { state } = await this.store.snapshot()
    return state.settings ?? {}
  }

  /** 更新 workbench 设置；传 null 恢复默认值。 */
  async updateSettings(input: {
    diskWarnBytes?: number | null
    cleanupAfterDays?: number | null
    syncEnabled?: boolean
    syncServerUrl?: string | null
    syncProjectIds?: string[] | null
    /** P0-1：派发后多久仍未绑定真实会话判失效（毫秒）；null 恢复默认 10 分钟。 */
    unboundRoundExpireMs?: number | null
    /** P1-6：孤儿监听对账模式；null 恢复默认 reclaim。 */
    envReconcileMode?: 'report' | 'reclaim' | null
    /** #55 R3-2：候选编排会话连续不可达多久标 orchestratorOrphaned（毫秒）；null 恢复默认 10 分钟。 */
    orchestratorOrphanAfterMs?: number | null
    /** #55 R3-1：编排会话可达性探测（resolveAgent）缓存窗口（毫秒）；null 恢复默认 60 秒。 */
    orchestratorProbeIntervalMs?: number | null
    /** #55 R4-2：派发 / 恢复 / 推进工作项排队多久写一条告警（毫秒）；null 恢复默认 10 分钟。 */
    dispatchQueueAlertAfterMs?: number | null
    /** #55 R3-5：隐式继承开关；false 关闭「项目 main 可达时新无主票直接派发」，null / true 恢复默认开启。 */
    implicitOrchestratorInherit?: boolean | null
    /** #80：本机并发派发上限（1–32 的整数）；null 恢复默认 6。 */
    maxConcurrentDispatches?: number | null
    /** #112 R2：held 超时阈值（毫秒）；null 恢复默认 10 分钟。 */
    heldReleaseMs?: number | null
  }): Promise<WorkbenchSettings> {
    if (input.diskWarnBytes !== undefined && input.diskWarnBytes !== null && normalizeDiskWarnBytes(input.diskWarnBytes) === undefined) {
      throw new ServiceError(`磁盘阈值必须是不小于 ${MIN_DISK_WARN_BYTES} 字节（100 MiB）的整数。`, 422, 'invalid_threshold')
    }
    if (input.cleanupAfterDays !== undefined && input.cleanupAfterDays !== null) {
      const days = input.cleanupAfterDays
      if (!Number.isInteger(days) || days < MIN_CLEANUP_DAYS || days > MAX_CLEANUP_DAYS) {
        throw new ServiceError(`清理天数必须是 ${MIN_CLEANUP_DAYS}–${MAX_CLEANUP_DAYS} 的整数。`, 422, 'invalid_threshold')
      }
    }
    // #9 D3：这两项原先只在类型里存在，sanitizeStore 的 settings 白名单漏了它们 → 落盘即丢，
    // 既改不了 P0-1 阈值，也开不了 P1-6 的 report 安全阀。写入侧同样按区间 / 枚举校验。
    if (input.unboundRoundExpireMs !== undefined && input.unboundRoundExpireMs !== null
      && normalizeUnboundRoundExpireMs(input.unboundRoundExpireMs) === undefined) {
      throw new ServiceError(
        `未绑定超时必须是 ${MIN_UNBOUND_ROUND_EXPIRE_MS}–${MAX_UNBOUND_ROUND_EXPIRE_MS} 毫秒的整数。`,
        422,
        'invalid_threshold',
      )
    }
    if (input.envReconcileMode !== undefined && input.envReconcileMode !== null
      && normalizeEnvReconcileMode(input.envReconcileMode) === undefined) {
      throw new ServiceError('端口对账模式只能是 report / reclaim。', 422, 'invalid_threshold')
    }
    for (const [key, value, normalize] of [
      ['orchestratorOrphanAfterMs', input.orchestratorOrphanAfterMs, normalizeOrchestratorOrphanAfterMs],
      ['orchestratorProbeIntervalMs', input.orchestratorProbeIntervalMs, normalizeOrchestratorProbeIntervalMs],
      ['dispatchQueueAlertAfterMs', input.dispatchQueueAlertAfterMs, normalizeDispatchQueueAlertAfterMs],
      ['heldReleaseMs', input.heldReleaseMs, normalizeHeldReleaseMs],
    ] as const) {
      if (value !== undefined && value !== null && normalize(value) === undefined) {
        throw new ServiceError(
          `${key} 必须是 ${MIN_UNBOUND_ROUND_EXPIRE_MS}–${MAX_UNBOUND_ROUND_EXPIRE_MS} 毫秒的整数。`,
          422,
          'invalid_threshold',
        )
      }
    }
    if (input.maxConcurrentDispatches !== undefined && input.maxConcurrentDispatches !== null
      && normalizeMaxConcurrentDispatches(input.maxConcurrentDispatches) === undefined) {
      throw new ServiceError('maxConcurrentDispatches 必须是 1–32 的整数。', 422, 'invalid_threshold')
    }
    let settings!: WorkbenchSettings
    await this.store.update((state) => {
      if (input.diskWarnBytes === null) {
        if (state.settings) delete state.settings.diskWarnBytes
      } else if (input.diskWarnBytes !== undefined) {
        state.settings = { ...state.settings, diskWarnBytes: normalizeDiskWarnBytes(input.diskWarnBytes) }
      }
      if (input.cleanupAfterDays === null) {
        if (state.settings) delete state.settings.cleanupAfterDays
      } else if (input.cleanupAfterDays !== undefined) {
        state.settings = { ...state.settings, cleanupAfterDays: input.cleanupAfterDays }
      }
      if (input.syncEnabled !== undefined) {
        state.settings = { ...state.settings, syncEnabled: input.syncEnabled === true }
      }
      if (input.syncServerUrl === null) {
        if (state.settings) delete state.settings.syncServerUrl
      } else if (input.syncServerUrl !== undefined) {
        const url = input.syncServerUrl.trim().replace(/\/+$/, '')
        if (url) state.settings = { ...state.settings, syncServerUrl: url }
        else if (state.settings) delete state.settings.syncServerUrl
      }
      if (input.syncProjectIds === null) {
        if (state.settings) delete state.settings.syncProjectIds
      } else if (input.syncProjectIds !== undefined) {
        state.settings = {
          ...state.settings,
          syncProjectIds: [...new Set(input.syncProjectIds.map((id) => id.trim()).filter(Boolean))],
        }
      }
      if (input.unboundRoundExpireMs === null) {
        if (state.settings) delete state.settings.unboundRoundExpireMs
      } else if (input.unboundRoundExpireMs !== undefined) {
        state.settings = { ...state.settings, unboundRoundExpireMs: normalizeUnboundRoundExpireMs(input.unboundRoundExpireMs) }
      }
      if (input.envReconcileMode === null) {
        if (state.settings) delete state.settings.envReconcileMode
      } else if (input.envReconcileMode !== undefined) {
        state.settings = { ...state.settings, envReconcileMode: normalizeEnvReconcileMode(input.envReconcileMode) }
      }
      // #55：三项时长阈值 + 隐式继承开关；null = 恢复默认（删字段）。
      const durations = [
        ['orchestratorOrphanAfterMs', input.orchestratorOrphanAfterMs, normalizeOrchestratorOrphanAfterMs],
        ['orchestratorProbeIntervalMs', input.orchestratorProbeIntervalMs, normalizeOrchestratorProbeIntervalMs],
        ['dispatchQueueAlertAfterMs', input.dispatchQueueAlertAfterMs, normalizeDispatchQueueAlertAfterMs],
        ['heldReleaseMs', input.heldReleaseMs, normalizeHeldReleaseMs],
      ] as const
      for (const [key, value, normalize] of durations) {
        if (value === null) {
          if (state.settings) delete state.settings[key]
        } else if (value !== undefined) {
          state.settings = { ...state.settings, [key]: normalize(value) }
        }
      }
      if (input.implicitOrchestratorInherit === null || input.implicitOrchestratorInherit === true) {
        if (state.settings) delete state.settings.implicitOrchestratorInherit
      } else if (input.implicitOrchestratorInherit === false) {
        state.settings = { ...state.settings, implicitOrchestratorInherit: false }
      }
      // #80：并发闸门上限；null 恢复默认（删字段）→ worker 每周期读 ?? 6。
      if (input.maxConcurrentDispatches === null) {
        if (state.settings) delete state.settings.maxConcurrentDispatches
      } else if (input.maxConcurrentDispatches !== undefined) {
        state.settings = { ...state.settings, maxConcurrentDispatches: normalizeMaxConcurrentDispatches(input.maxConcurrentDispatches) }
      }
      if (state.settings && Object.keys(state.settings).length === 0) delete state.settings
      settings = state.settings ?? {}
    })
    return settings
  }

  /**
   * 磁盘水位巡检：worktrees/<projectId>/ 各项目占用求和；总占用超过阈值时，每个有占用的项目生成一条
   * disk_usage 事件（同项目已有未读事件则不重复；标记已读后下次巡检可再提醒）。
   * du 可能耗时，只在启动 / 手动「立即检查」时跑，不随状态刷新跑。没有数据目录（纯领域测试）时返回空。
   */
  async scanDisk(options: { now?: number } = {}): Promise<{
    projects: { projectId: string; bytes: number }[]
    totalBytes: number
    thresholdBytes: number
    created: InboxEvent[]
  }> {
    const now = options.now ?? this.now()
    const empty = { projects: [] as { projectId: string; bytes: number }[], totalBytes: 0, thresholdBytes: DEFAULT_DISK_WARN_BYTES, created: [] as InboxEvent[] }
    if (!this.root) return empty
    const { state } = await this.store.snapshot()
    const thresholdBytes = state.settings?.diskWarnBytes ?? DEFAULT_DISK_WARN_BYTES
    // 默认根目录始终扫描，连同项目自定义根目录一起合并：配置迁移后旧目录残留仍会进入水位，
    // 直到实际移动到新根并清掉，避免“配置一改，旧副本从统计里消失”的假降占用。
    const roots = new Set<string>([join(this.root, 'worktrees')])
    for (const project of state.projects) {
      if (project.worktreesRoot) roots.add(project.worktreesRoot)
      else if (project.repoPath) roots.add(join(project.repoPath, '.dsh-worktrees', 'alflow-workbench'))
    }
    const usage: Record<string, number> = {}
    for (const root of roots) {
      const part = await worktreeDiskUsage(root)
      for (const [projectId, bytes] of Object.entries(part)) {
        usage[projectId] = (usage[projectId] ?? 0) + bytes
      }
    }
    const archived = new Set(state.projects.filter((p) => p.archived).map((p) => p.id))
    const projects = Object.entries(usage)
      .filter(([projectId]) => !archived.has(projectId))
      .filter(([, bytes]) => bytes > 0)
      .map(([projectId, bytes]) => ({ projectId, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
    const totalBytes = projects.reduce((sum, p) => sum + p.bytes, 0)
    if (totalBytes <= thresholdBytes) {
      // #130：占用回到阈值以下（或阈值上调）→ 条件关闭 main.disk_usage（disk.cleared），不代用户改 read。
      if ((state.inbox ?? []).some((e) => e.messageType === 'main.disk_usage' && isMainPendingMessage(e))) {
        await this.store.update((current) => {
          for (const e of current.inbox ?? []) {
            if (e.messageType === 'main.disk_usage' && isMainPendingMessage(e)) closeCanonicalMessage(e, 'disk_cleared', now)
          }
        })
      }
      return { projects, totalBytes, thresholdBytes, created: [] }
    }

    const created: InboxEvent[] = []
    await this.store.update((current) => {
      current.inbox ??= []
      // 归档项目不再保留磁盘告警。
      for (const e of current.inbox) {
        if (e.messageType === 'main.disk_usage' && isMainPendingMessage(e) && e.projectId && archived.has(e.projectId)) {
          closeCanonicalMessage(e, 'disk_cleared', now)
        }
      }
      for (const p of projects) {
        const name = current.projects.find((x) => x.id === p.projectId)?.name ?? p.projectId
        const existing = current.inbox.find((e) => e.messageType === 'main.disk_usage' && e.projectId === p.projectId && isMainPendingMessage(e))
        if (existing) continue
        // #130：磁盘告警归 main 队列（main.disk_usage），不再进用户收件箱。
        const event = appendMessageToState(current, {
          messageType: 'main.disk_usage',
          factKey: `project:${p.projectId}:disk-usage`,
          projectId: p.projectId,
          actor: 'host',
          title: 'worktree 占用超过阈值',
          detail: `worktree 总占用 ${formatBytes(totalBytes)} 超过阈值 ${formatBytes(thresholdBytes)}（${name} ${formatBytes(p.bytes)}）`,
          producer: 'scanDisk',
          reopen: true,
        }, now)
        created.push(event)
      }
    })
    return { projects, totalBytes, thresholdBytes, created }
  }

  /** 可清理候选：有 worktree、已终态或已归档、且达到清理天数（默认 7 天）；逐个查目录是否存在 / 工作区是否干净。 */
  async listCleanupCandidates(
    projectId: string,
    options: { now?: number } = {},
  ): Promise<{ ticket: Ticket; missing: boolean; dirty: boolean; idleDays: number }[]> {
    const now = options.now ?? this.now()
    const { state } = await this.store.snapshot()
    const idleMs = cleanupIdleMs(state.settings)
    const out: { ticket: Ticket; missing: boolean; dirty: boolean; idleDays: number }[] = []
    for (const t of state.tickets) {
      if (!t.worktree || t.projectId !== projectId) continue
      if (!isCleanupEligible(t, now, idleMs)) continue
      const status = await worktreeStatus(t.worktree.path)
      out.push({ ticket: t, ...status, idleDays: Math.floor((now - t.updatedAt) / 86_400_000) })
    }
    return out.sort((a, b) => a.ticket.updatedAt - b.ticket.updatedAt)
  }

  /**
   * 清理 worktree：规则在 service 层强制（终态 / 归档 + 清理天数无活动），脏工作区默认跳过，
   * 只有 force=true（用户在确认框勾选「放弃未提交改动」）才连改动一起删。
   */
  async cleanupWorktrees(input: {
    ticketIds: string[]
    force?: boolean
    actor?: string
  }): Promise<{ cleaned: Ticket[]; skipped: { ticketId: string; reason: string }[] }> {
    const cleaned: Ticket[] = []
    const skipped: { ticketId: string; reason: string }[] = []
    const idleMs = cleanupIdleMs((await this.store.snapshot()).state.settings)
    for (const ticketId of new Set(input.ticketIds)) {
      const { state } = await this.store.snapshot()
      const t = state.tickets.find((x) => x.id === ticketId)
      if (!t?.worktree) {
        skipped.push({ ticketId, reason: 'no_worktree' })
        continue
      }
      if (!isCleanupEligible(t, this.now(), idleMs)) {
        skipped.push({ ticketId, reason: 'not_eligible' })
        continue
      }
      const project = state.projects.find((p) => p.id === t.projectId)
      const status = await worktreeStatus(t.worktree.path)
      if (status.dirty && !input.force) {
        skipped.push({ ticketId, reason: 'dirty' })
        continue
      }
      if (!project?.repoPath && !status.missing) {
        skipped.push({ ticketId, reason: 'repo_not_set' })
        continue
      }
      if (project?.repoPath) {
        try {
          // 目录还在：worktree remove + 删分支；目录已不在：prune 登记 + 删分支。
          if (status.missing) await pruneWorktree(project.repoPath, t.worktree.branch)
          else await removeWorktree(project.repoPath, t.worktree.path, t.worktree.branch, input.force ?? false)
        } catch (error) {
          skipped.push({ ticketId, reason: (error as Error).message })
          continue
        }
      }
      const { path, branch } = t.worktree
      await this.store.update((current) => {
        const cur = current.tickets.find((x) => x.id === ticketId)
        if (!cur?.worktree) return
        delete cur.worktree
        cur.updatedAt = this.now()
        this.pushActivity(current, {
          ticketId,
          type: 'worktree',
          actor: input.actor ?? 'user',
          text: `清理 worktree ${path}（分支 ${branch}）${status.dirty ? '，已放弃未提交改动' : status.missing ? '，目录已不存在' : ''}`,
        })
        cleaned.push(cur)
      })
    }
    return { cleaned, skipped }
  }

  /** 清理当前（或全部）项目所有可清理的 worktree；脏工作区仍然跳过，除非 force。 */
  async cleanupAllWorktrees(input: { projectId?: string; force?: boolean; actor?: string } = {}): Promise<{
    cleaned: Ticket[]
    skipped: { ticketId: string; reason: string }[]
  }> {
    const { state } = await this.store.snapshot()
    const idleMs = cleanupIdleMs(state.settings)
    const ticketIds = state.tickets
      .filter((t) => t.worktree && (!input.projectId || t.projectId === input.projectId))
      .filter((t) => isCleanupEligible(t, this.now(), idleMs))
      .map((t) => t.id)
    return this.cleanupWorktrees({ ticketIds, force: input.force, actor: input.actor ?? 'user' })
  }

  // ── M13：测试环境租约（01 §20） ──

  private envRuntime?: EnvRuntime
  /** 本次自动检测结果；用于环境排队判断在线状态，但不会自动写入用户交付设备表。 */
  private discoveredLocalDevices: LocalDeviceCandidate[] = []
  private discoveredLocalDevicesAt = 0

  /** 宿主要注入运行期（端口探测 / 命令 / 进程）；headless 测试注入假实现。 */
  setEnvRuntime(runtime: EnvRuntime): void {
    this.envRuntime = runtime
  }

  private requireEnvRuntime(): EnvRuntime {
    if (!this.envRuntime) throw new ServiceError('宿主没有配置测试环境运行时。', 503, 'service_unavailable')
    return this.envRuntime
  }

  private envVars(ticket: Ticket, project: Project): TemplateVars {
    const vars: TemplateVars = {
      TICKET_NUMBER: ticket.number,
      TICKET_ID: ticket.id,
      PROJECT_ID: project.id,
      WORKTREE: ticket.worktree?.path ?? '',
    }
    for (const repository of project.repositories ?? []) {
      const path = ticket.repositoryWorktrees?.[repository.id]?.path
      if (path) vars[repositoryWorktreeVar(repository.relativePath)] = path
    }
    return vars
  }

  /**
   * 当前任务实际使用的环境模板。
   *
   * 任务覆盖按顶层字段替换项目模板；例如只覆盖 services 时，端口池、设备、
   * 数据库和线上环境仍沿用项目默认值。envOverride 是本机字段，只保存在当前
   * 环境，因此每个环境可以为同一个任务配置自己的预览命令。
   */
  private envTemplateFor(ticket: Ticket | undefined, project: Project | undefined): EnvTemplate | undefined {
    if (!ticket?.envOverride && !project?.envTemplate) return undefined
    return {
      ...(project?.envTemplate ?? {}),
      ...(ticket?.envOverride ?? {}),
    }
  }

  /**
   * #42 C1：#74 C 段：当前任务所有仓库（主仓 + 全部 repositoryWorktrees）的分支 HEAD 快照。
   * 读不到任一仓库 HEAD 时返回 undefined（宁可回退旧行为，也不记一份不完整的快照）。
   *
   * #118 SR-1：关联仓库 id 若是保留键（primary / __proto__ / constructor / prototype），
   * 绝不能让它覆盖主仓 HEAD 或被普通对象静默丢键——这类历史 / 外部数据一律 fail-closed：
   * 不生成快照（moveTicket / merge_check 会因此判当前 HEAD 未验证），而不是带病放行。
   * 快照本身用无原型对象承载，键赋值不触发原型 setter。
   */
  private async repositoryHeads(ticket: Ticket): Promise<RepositoryCommits | undefined> {
    if (!ticket.worktree?.path) return undefined
    const primary = await runGit(ticket.worktree.path, ['rev-parse', 'HEAD']).catch(() => undefined)
    if (!primary) return undefined
    const commits: RepositoryCommits = Object.create(null) as RepositoryCommits
    commits[PRIMARY_REPOSITORY_ID] = primary
    for (const [id, worktree] of Object.entries(ticket.repositoryWorktrees ?? {})) {
      if (isReservedRepositoryId(id)) return undefined
      if (!worktree?.path) return undefined
      const head = await runGit(worktree.path, ['rev-parse', 'HEAD']).catch(() => undefined)
      if (!head) return undefined
      commits[id] = head
    }
    return commits
  }

  /** 其它任务租约占用的端口。 */
  private takenPorts(state: Store, exceptTicketId: string): Set<number> {
    const out = new Set<number>()
    for (const t of state.tickets) {
      if (t.id === exceptTicketId) continue
      const lease = t.env
      if (!lease || !HOLDING_STATUSES.includes(lease.status)) continue
      for (const service of lease.services ?? []) out.add(service.port)
    }
    return out
  }

  /** 刷新已确认设备的在线状态；新检测设备只进入候选列表，等待用户确认。 */
  private async refreshDevices(_adbPath?: string, now = this.now()): Promise<DeviceRecord[]> {
    if (!this.envRuntime || !this.devices) return this.devices?.list() ?? []
    try {
      const discovered = await this.probeLocalDevices(false, now)
      await this.devices.syncPresence(discovered.candidates, now)
    } catch (error) {
      if (!this.deviceProbeWarned) {
        this.deviceProbeWarned = true
        console.error('[alflow-workbench] 刷新本机设备列表失败：', error)
      }
    }
    return this.devices.list()
  }

  private async preferredProjectAdbPaths(projectId?: string): Promise<string[]> {
    if (!projectId) return []
    const { state } = await this.store.snapshot()
    const repoPath = state.projects.find((project) => project.id === projectId)?.repoPath
    if (!repoPath) return []
    const raw = await readFile(join(repoPath, 'android', 'local.properties'), 'utf8').catch(() => undefined)
    const sdkDir = raw ? androidSdkDirFromProperties(raw) : undefined
    if (!sdkDir) return []
    return [join(sdkDir, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb')]
  }

  private async probeLocalDevices(
    force: boolean,
    now = this.now(),
    preferredAdbPaths: readonly string[] = [],
  ): Promise<{ candidates: LocalDeviceCandidate[]; diagnostics: LocalDeviceDiscoveryDiagnostic[] }> {
    if (!force && this.discoveredLocalDevicesAt && now - this.discoveredLocalDevicesAt < 10_000) {
      return { candidates: this.discoveredLocalDevices, diagnostics: [] }
    }
    const discovered = this.envRuntime
      ? await discoverLocalDevicesDetailed(this.envRuntime, { preferredAdbPaths })
      : { candidates: [], diagnostics: [] }
    this.discoveredLocalDevices = discovered.candidates
    this.discoveredLocalDevicesAt = now
    return discovered
  }

  /** 把模板里的 device 与设备注册表合并；deviceId 命中时以注册表补齐缺的字段。 */
  private resolveDeviceDef(def: EnvDeviceDef | undefined): EnvDeviceDef | undefined {
    if (!def) return undefined
    const record = def.deviceId ? this.devices?.find(def.deviceId) : undefined
    if (!record) return def
    return {
      ...def,
      kind: def.kind === 'none' ? record.kind : def.kind,
      ...(record.label && !def.label ? { label: record.label } : {}),
      ...(record.serial && !def.serial ? { serial: record.serial } : {}),
      ...(record.udid && !def.udid ? { udid: record.udid } : {}),
      ...(record.instanceIndex !== undefined && def.baseIndex === undefined ? { baseIndex: record.instanceIndex } : {}),
      ...(record.avdName && !def.avdName ? { avdName: record.avdName } : {}),
      ...(record.adbPort !== undefined && def.adbPort === undefined ? { adbPort: record.adbPort } : {}),
      ...(record.shared !== undefined && def.shared === undefined ? { shared: record.shared } : {}),
      ...(record.packageName && !def.packageName ? { packageName: record.packageName } : {}),
      ...(record.apk && !def.apk ? { apk: record.apk } : {}),
      ...(record.appPath && !def.appPath ? { appPath: record.appPath } : {}),
      ...(record.bundleId && !def.bundleId ? { bundleId: record.bundleId } : {}),
    }
  }

  /** 测试环境设备从设备表按类型取；模板里的 device 只作为旧配置兜底。 */
  private resolveDeviceForRequest(template: EnvTemplate, kind: EnvDeviceDef['kind']): EnvDeviceDef | undefined {
    if (kind === 'none') return undefined
    const record = this.devices?.list().find((d) => d.kind === kind)
    if (record) {
      return {
        kind: record.kind,
        ...(record.label ? { label: record.label } : {}),
        ...(record.serial ? { serial: record.serial } : {}),
        ...(record.udid ? { udid: record.udid } : {}),
        ...(record.instanceIndex !== undefined ? { baseIndex: record.instanceIndex } : {}),
        ...(record.avdName ? { avdName: record.avdName } : {}),
        ...(record.adbPort !== undefined ? { adbPort: record.adbPort } : {}),
        ...(record.shared !== undefined ? { shared: record.shared } : {}),
        ...(record.packageName ? { packageName: record.packageName } : {}),
        ...(record.apk ? { apk: record.apk } : {}),
        ...(record.appPath ? { appPath: record.appPath } : {}),
        ...(record.bundleId ? { bundleId: record.bundleId } : {}),
      }
    }
    const legacy = this.resolveDeviceDef(template.device)
    // 模板配了设备但类型不同（MuMu 模板要真机 / 真机模板要 MuMu）时允许按票切换：
    // 连接参数按请求的类型重新解析，模板里的 serial / baseIndex 只作为同类型时的兜底。
    return legacy && legacy.kind !== 'none' ? { ...legacy, kind } : undefined
  }

  async listDevices(): Promise<DeviceRecord[]> {
    await this.devices?.load()
    return this.devices?.list() ?? []
  }

  /** 自动检测本机真机 / MuMu / AVD / iOS 模拟器；候选必须由用户确认后才写入设备表。 */
  async discoverDevices(projectId?: string): Promise<{
    devices: DeviceRecord[]
    candidates: Array<DeviceInput & {
      candidateId: string
      online: boolean
      registeredDeviceId?: string
    }>
    diagnostics: LocalDeviceDiscoveryDiagnostic[]
  }> {
    if (!this.devices) return { devices: [], candidates: [], diagnostics: [] }
    await this.devices.load()
    const preferredAdbPaths = await this.preferredProjectAdbPaths(projectId)
    const discovered = await this.probeLocalDevices(true, this.now(), preferredAdbPaths)
    if (this.envRuntime && discovered.candidates.length) {
      await this.devices.syncPresence(discovered.candidates, this.now())
    }
    const devices = this.devices.list()
    return {
      devices,
      diagnostics: discovered.diagnostics,
      candidates: discovered.candidates.map((candidate) => {
        const existing = devices.find((device) => sameDeviceIdentity(device, candidate))
        return {
          ...candidate,
          ...(existing ? { registeredDeviceId: existing.id } : {}),
        }
      }),
    }
  }

  async registerDevice(input: DeviceInput): Promise<DeviceRecord> {
    if (!this.devices) throw new ServiceError('数据目录未初始化。', 503, 'service_unavailable')
    return await this.devices.upsert(input, this.now())
  }

  async removeDevice(id: string): Promise<{ removed: boolean }> {
    if (!this.devices) throw new ServiceError('数据目录未初始化。', 503, 'service_unavailable')
    return { removed: await this.devices.remove(id) }
  }

  /** 这次申请被哪些独占资源挡住（真机 / 线上）。 */
  private blockedResources(state: Store, ticketId: string, request: EnvRequest): EnvExclusiveResource[] {
    const out: EnvExclusiveResource[] = []
    if (request.device === 'real') {
      if (holderOf(state.tickets, 'real-device', ticketId)) out.push('real-device')
      else {
        // 连接不等于占用：已检测到的在线真机可用于环境，但未经过用户确认，
        // 不会因此出现在交付设备表里。
        const ticket = state.tickets.find((t) => t.id === ticketId)
        const project = state.projects.find((p) => p.id === ticket?.projectId)
        const template = this.envTemplateFor(ticket, project)
        const deviceDef = template ? this.resolveDeviceForRequest(template, 'real') : undefined
        const detectedOnline = this.discoveredLocalDevices.some((device) => (
          device.kind === 'real'
          && device.online === true
          && (!deviceDef?.serial || device.serial === deviceDef.serial)
        ))
        if (!detectedOnline && !this.devices?.isOnline(deviceDef?.serial)) out.push('real-device')
      }
    }
    if (request.online && holderOf(state.tickets, 'online', ticketId)) out.push('online')
    return out
  }

  /**
   * M30：按调用会话解析收件箱事件的 actor / nodeId（PRD §5.5），解析不到记 'agent'。
   * 顺序：该票编排会话 → 项目 main 会话 → 节点子代理会话 → 历史轮次 → 匿名。
   */
  private resolveInboxActor(state: Store, ticket: Ticket, sessionId?: string): { actor: string; nodeId?: string } {
    if (!sessionId) return { actor: 'agent' }
    if (ticket.sessionId === sessionId) return { actor: 'main' }
    // #114 审查 P2-2：项目 main 判定走统一口径（认同一对话的别名 / 租约持有者，且租约到期不算）。
    if (this.isProjectMain(state.projects.find((p) => p.id === ticket.projectId), sessionId)) return { actor: 'main' }
    for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
      if (ref.sessionId === sessionId) return { actor: ref.agentName, nodeId }
    }
    for (const round of ticket.nodeHistory ?? []) {
      if (round.sessionId === sessionId) return { actor: round.agentName, nodeId: round.nodeId }
    }
    return { actor: 'agent' }
  }

  /**
   * #130 唯一消息写入口：recipient / legacy / resolveCondition / 默认 action 只由注册表解析。
   * 未登记 messageType、user 缺 whatUserMustDo/action 时抛 MessageWriteError（不写库）。
   */
  async pushMessage(input: MessageRecordInput): Promise<InboxEvent> {
    let created!: InboxEvent
    await this.store.update((state) => {
      created = appendMessageToState(state, input, this.now())
    })
    return created
  }

  /**
   * #130 审查 F6：按实时 git HEAD 计算当前处于用户验收 gate 的各票是否可操作。
   * 与 decideUserAcceptance 同一口径（previewIsCurrent / functionalTestIsCurrent / 集成兜底）；
   * 没有 worktree 或读不到 HEAD 的票不返回结果，由纯函数按 commit/merge 活动时间线兜底。
   */
  private async acceptanceGateStatuses(state: Store): Promise<Record<string, AcceptanceGateStatus>> {
    const statuses: Record<string, AcceptanceGateStatus> = {}
    const projects = new Map(state.projects.map((p) => [p.id, p]))
    for (const ticket of state.tickets) {
      if (ticket.archived) continue
      const step = ticket.workflowSteps.find((s) => s.id === ticket.status)
      if (!step || step.approvalBy !== 'user' || step.approvalKind === 'release') continue
      if (isFinalStatus(ticket.status)) continue
      const project = projects.get(ticket.projectId)
      if (!project || project.archived) continue
      // 环境未就绪时不读 git：纯函数会给出 acceptance_not_actionable（既有 F4 行为）。
      if ((step.requiresPreview === true || step.requiresEnv === true) && ticket.env?.status !== 'active') continue
      if (!ticket.worktree?.path) continue
      const heads = await this.repositoryHeads(ticket)
      if (!heads) continue
      statuses[ticket.id] = acceptanceGateStatus(ticket, step, {
        heads,
        project,
        children: unarchivedChildren(state.tickets, ticket.id),
        activities: state.activities,
      })
    }
    return statuses
  }

  /**
   * #130 统一条件解析 + 兜底巡检：按当前票/环境/发布/effect 事实关闭或重开消息。
   * 幂等：无变化不落盘（不增加 revision / 同步流量）；失败不影响主流程（可重试）。
   */
  async reconcileMessages(options: ReconcileOptions = {}): Promise<ReconcileResult> {
    let result: ReconcileResult = { generated: 0, resolved: 0, expired: 0, changed: 0, generatedIds: [] }
    // #130 审查 F6：验收 gate 的可操作性以实时 HEAD 为准（新 commit 会关闭 / 不重开 stale 待办）。
    let acceptance = options.acceptance
    if (!acceptance) {
      try {
        const { state } = await this.store.snapshot()
        acceptance = await this.acceptanceGateStatuses(state)
      } catch (error) {
        console.warn('[alflow-workbench] 验收 gate 时效检查失败，按活动时间线兜底：', error instanceof Error ? error.message : String(error))
      }
    }
    await this.store.update((state) => {
      result = reconcileMessagesInState(state, {
        now: options.now ?? this.now(),
        ...options,
        ...(acceptance ? { acceptance } : {}),
      })
      return result
    }, { shouldCommit: (value) => ((value as ReconcileResult).changed ?? 0) > 0 })
    return result
  }

  /**
   * #130：宿主把 runtime 里未委派/委派失败的 unknown effect 事实交给消息层。
   * 传入当前未结清的 effects：存在的生成/重开 user.effect_confirm，已消失的关闭；
   * 不传 = 当前没有未结清 effect（关闭全部 pending 的 effect 确认消息）。幂等、不改主流程。
   */
  async syncUnknownEffectFacts(effects: import('./message-lifecycle').UnknownEffectFact[] = []): Promise<ReconcileResult> {
    return this.reconcileMessages({ unknownEffects: effects })
  }

  /** 在已有 store.update 内同步 reconcile（失败只记录，不阻断主流程）。 */
  private reconcileInState(state: Store, options: Omit<ReconcileOptions, 'now'> = {}): void {
    try {
      reconcileMessagesInState(state, { now: this.now(), ...options })
    } catch (error) {
      console.error('[alflow-workbench] reconcileMessages failed:', error)
    }
  }

  /**
   * 内部 legacy producer 适配：所有现有 pushInbox 调用点经统一分类/注册表落到 user/main/log，
   * 不再直接往 state.inbox 写。log 只留痕（已关闭），main 进队列，user 必须带 registry 默认字段。
   */
  private pushInbox(state: Store, event: Omit<InboxEvent, 'id' | 'createdAt' | 'read'> & { createdAt?: number }): InboxEvent {
    const now = event.createdAt ?? this.now()
    const ticket = event.ticketId ? state.tickets.find((t) => t.id === event.ticketId) : undefined
    const project = state.projects.find((p) => p.id === (ticket?.projectId ?? event.projectId))
    const step = ticket?.workflowSteps.find((s) => s.id === ticket.status)
    const openQuestion = !!ticket?.openQuestions?.some((q) => !q.resolvedAt && !q.repliedAt)
    let gateKind: 'acceptance' | 'release_approval' | undefined
    if (step?.approvalBy === 'user') gateKind = step.approvalKind === 'release' ? 'release_approval' : 'acceptance'
    const actor = event.actor ?? 'host'
    const cls = classifyLegacyInbox({
      type: event.type,
      detail: event.detail,
      ...(event.kind ? { kind: event.kind } : {}),
      ...(event.reason ? { reason: event.reason } : {}),
      ...(event.dedupeKey ? { dedupeKey: event.dedupeKey } : {}),
      ...(event.title ? { title: event.title } : {}),
      actor,
      ...(event.degradedFrom ? { degradedFrom: event.degradedFrom } : {}),
      ...(event.ticketId ? { ticketId: event.ticketId } : {}),
      ...(event.projectId ? { projectId: event.projectId } : {}),
    }, {
      ticketExists: ticket ? true : event.ticketId ? false : undefined,
      ticketFinal: ticket ? isFinalStatus(ticket.status) : undefined,
      ticketArchived: ticket?.archived === true,
      projectArchived: project?.archived === true,
      hasOpenQuestion: ticket ? openQuestion : undefined,
      ...(gateKind ? { gateKind } : {}),
      isLatestReview: true,
      hasPendingReleasePlan: !!ticket?.release?.plan,
      nonMainActor: actor !== 'main' && actor !== 'host',
    })
    const nodeId = event.nodeId ?? ticket?.status
    const ticketId = event.ticketId
    const projectId = event.projectId ?? ticket?.projectId ?? project?.id
    let factKey: string
    if (cls.recipient === 'log') {
      // 日志事件逐条留痕（已关闭），唯一 factKey 避免互相合并；不进入任何用户/main 待办队列。
      factKey = `log:${cls.messageType}:${ticketId ?? projectId ?? 'global'}:${now}:${Math.random().toString(36).slice(2, 10)}`
    } else if (cls.messageType === 'user.acceptance' && ticketId) {
      factKey = ACCEPTANCE_FACT(ticketId)
    } else if (cls.messageType === 'user.release_approval' && ticketId) {
      factKey = RELEASE_APPROVAL_FACT(ticketId, ticket?.release?.plan?.id ?? '')
    } else if (cls.messageType === 'user.review' && ticketId) {
      factKey = `ticket:${ticketId}:review:${nodeId ?? 'current'}`
    } else if (cls.messageType === 'user.confirm' && ticketId) {
      factKey = `ticket:${ticketId}:confirm:${nodeId ?? 'current'}`
    } else if (cls.messageType === 'main.child_question' && ticketId) {
      factKey = event.dedupeKey ?? `ticket:${ticketId}:child-question:${nodeId ?? 'current'}`
    } else if (cls.messageType === 'main.result_missing' && ticketId) {
      factKey = event.dedupeKey ?? `ticket:${ticketId}:result-missing:${nodeId ?? 'current'}:${event.round ?? 'latest'}:${event.reason ?? 'missing_result'}`
    } else if (cls.messageType === 'main.env_failed' && ticketId) {
      factKey = `ticket:${ticketId}:env-failed`
    } else if (cls.messageType === 'main.env_contention' && ticketId) {
      factKey = `ticket:${ticketId}:env-contention`
    } else if (cls.messageType === 'main.disk_usage') {
      factKey = `project:${projectId ?? 'global'}:disk-usage`
    } else if (cls.messageType === 'main.status_conflict' && ticketId) {
      factKey = event.dedupeKey ?? `ticket:${ticketId}:status-conflict`
    } else if (cls.messageType === 'main.effect_confirm' && ticketId) {
      factKey = `ticket:${ticketId}:effect-confirm`
    } else if (cls.messageType === 'main.resume_blocked' && ticketId) {
      factKey = `ticket:${ticketId}:resume-blocked:${nodeId ?? 'current'}`
    } else if (cls.messageType === 'main.env_template_hint' && ticketId) {
      factKey = event.dedupeKey ?? `ticket:${ticketId}:env-template-hint`
    } else if (cls.recipient === 'user' && cls.messageType === 'user.question' && ticketId) {
      factKey = event.dedupeKey ?? `ticket:${ticketId}:question:${randomUUID()}`
    } else {
      factKey = event.dedupeKey ?? `ticket:${ticketId ?? projectId ?? 'global'}:${cls.messageType}:${nodeId ?? 'current'}`
    }
    const raw = event as InboxEvent & { whatUserMustDo?: unknown; action?: unknown }
    // #130 审查 F1：命中用户验收 / 发布审批 gate 时，权威字段（whatUserMustDo / action）只来自 host 事实，
    // 调用方（main 的 review/feedback）传入的字段不得参与校验/写入，否则 fixed actionPolicy 会拒绝并整笔回滚。
    const hostGate = cls.messageType === 'user.acceptance' || cls.messageType === 'user.release_approval'
    // #141：host gate 事实的 whatUserMustDo 也走权威文案（main 合并留言不能把行上必做文案冲成默认占位）。
    const hostGateWhat = hostGate && ticket
      ? cls.messageType === 'user.acceptance'
        ? acceptanceHostCopy(ticket).whatUserMustDo
        : releaseApprovalHostCopy(ticket, ticket.release?.plan?.id ?? '', ticket.release?.plan?.commit ?? '').whatUserMustDo
      : undefined
    const userWhitelist = cls.recipient !== 'user'
      ? undefined
      : cls.messageType === 'user.review'
        ? { whatUserMustDo: '查看交付物并回复', action: { label: '回复', focus: 'reply' } }
        : cls.messageType === 'user.confirm'
          ? { whatUserMustDo: '确认是否按此继续', action: { label: '去确认', focus: 'confirm' } }
          : undefined
    const created = appendMessageToState(state, {
      messageType: cls.messageType,
      factKey,
      ...(ticketId ? { ticketId } : {}),
      ...(event.ticketNumber !== undefined ? { ticketNumber: event.ticketNumber } : {}),
      ...(projectId ? { projectId } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(event.round !== undefined ? { round: event.round } : {}),
      ...(event.title !== undefined ? { title: event.title } : {}),
      detail: event.detail,
      actor,
      producer: `legacy:${event.type}`,
      ...(cls.recipient === 'user' && !hostGate && raw.whatUserMustDo !== undefined
        ? { whatUserMustDo: raw.whatUserMustDo }
        : hostGateWhat
          ? { whatUserMustDo: hostGateWhat }
          : userWhitelist ? { whatUserMustDo: userWhitelist.whatUserMustDo } : {}),
      ...(cls.recipient === 'user' && !hostGate && raw.action !== undefined ? { action: raw.action } : userWhitelist ? { action: userWhitelist.action } : {}),
      // #130 审查 N6：上下文已关闭（终态/归档/过期）的 legacy 提醒不得被 reopen 重新打开；只在仍有效时允许重开。
      reopen: cls.recipient !== 'log' && cls.messageType !== 'user.question' && cls.status === 'pending',
      createdAt: now,
    } as MessageRecordInput, now)
    if (cls.recipient === 'user' && cls.status !== 'pending') {
      // 上下文已关闭（终态/归档等）时不留下 pending 用户待办。
      // 审查 N6：pending → 关闭必须递增 revision（否则同 revision 内容冲突，同步侧无法收敛到关闭态）。
      if ((created.status ?? 'pending') === 'pending') {
        created.status = cls.status
        created.resolvedAt = now
        created.resolutionReason = 'legacy_context_closed'
        created.updatedAt = now
        created.revision = (created.revision ?? 1) + 1
      }
    }
    return created
  }

  /**
   * #77 R2-1 / R2-2：main 实际变更 → 1 条项目级活动（type main）；仅替换已有 main 时发项目级收件箱
   * main_changed。同项目 30 分钟窗口内已有 main_changed（不论已读）→ 不新增，只把 detail 改为最新一次
   * 变更并置回未读，createdAt 保持首次时间。按 type + projectId + 时间窗口找，不用 dedupeKey
   * （非 user_action_required 的 dedupeKey 不在 sanitizeStore 白名单，重启即丢）。
   */
  private recordMainSessionChange(
    state: Store,
    project: Project,
    previous: string | undefined,
    next: string,
  ): void {
    const from = previous ? shortSessionId(previous) : '无'
    const to = shortSessionId(next)
    this.pushActivity(state, {
      projectId: project.id,
      type: 'main',
      actor: 'user',
      text: `项目「${project.name}」的 main 会话由 ${from} 变更为 ${to}（来源：工作台面板）`,
    })
    if (!previous) return
    const now = this.now()
    const detail = `项目「${project.name}」的 main 会话由 ${from} 变更为 ${to}。如果不是你的操作，请在面板里改回。`
    state.inbox ??= []
    const existing = [...state.inbox].reverse().find((event) =>
      event.type === 'main_changed'
      && event.projectId === project.id
      && now - event.createdAt <= MAIN_CHANGED_DEDUPE_WINDOW_MS,
    )
    if (existing) {
      existing.detail = detail
      existing.read = false
      return
    }
    this.pushInbox(state, { type: 'main_changed', projectId: project.id, actor: 'host', detail, createdAt: now })
  }

  /**
   * #42 D3：票的「预览类 main override」达到阈值（默认 2）→ 写一条 host info 收件箱留言。
   * dedupeKey = `${ticketId}:env_override_hint`，同票只写一条（已读后也不重写）。
   * 只提示，不改变任何门禁结果、不自动改模板。
   */
  private maybeHintEnvTemplateMisconfigured(state: Store, ticket: Ticket): void {
    const summary = previewOverrideSummary(state.activities, ticket.id)
    if (summary.count < ENV_OVERRIDE_HINT_THRESHOLD) return
    const dedupeKey = `${ticket.id}:env_override_hint`
    state.inbox ??= []
    if (state.inbox.some((event) => event.dedupeKey === dedupeKey)) return
    this.pushInbox(state, {
      type: 'agent_message',
      ticketId: ticket.id,
      ticketNumber: ticket.number,
      projectId: ticket.projectId,
      actor: 'host',
      kind: 'info',
      title: '环境模板可能配置错误',
      detail:
        `本票已 ${summary.count} 次绕过预览门禁（${summary.codes.join(' / ')}）。请核对环境模板是否配错：` +
        '无验收预览的票可在任务级环境模板声明 { services: [], device: { kind: "none" } }；若宿主尚未发布 #42，这是已知的临时做法。',
      dedupeKey,
    })
  }

  /**
   * 测试环境开通失败的收件箱提醒按票去重（#30 代码审查 L7）：同票已有 env_failed 就重开（置未读、更新原因），不新增第二条，
   * 与 decision 提醒同策略。父任务集成预览开通失败后 settleParentDelivery 每 5 分钟自动重试，不去重会每小时刷十几条、
   * 把 INBOX_MAX 里的其它提醒挤掉。按 type + ticketId 找而不靠 dedupeKey：env_failed 的 dedupeKey 不在 sanitize 白名单里，重启即丢。
   */
  private reopenEnvFailed(state: Store, ticketId: string, detail: string): void {
    const current = this.getTicket(state, ticketId)
    state.inbox ??= []
    // #130 审查 N3：改走统一写入（main.env_failed 同 fact）：已关闭的记录显式重开（status=pending、
    // revision++、read=false、mergedCount++），不再只改 read/detail 导致「失败→释放→再失败」时 main 丢提醒。
    const existing = [...state.inbox].reverse().find((event) => event.messageType === 'main.env_failed' && event.ticketId === ticketId)
    const factKey = existing?.factKey ?? `ticket:${ticketId}:env-failed`
    const record = appendMessageToState(state, {
      messageType: 'main.env_failed',
      factKey,
      ticketId,
      ticketNumber: current.number,
      projectId: current.projectId,
      detail,
      actor: 'host',
      producer: 'reopenEnvFailed',
      reopen: true,
      createdAt: this.now(),
    }, this.now())
    // 已读后再次失败：旧语义是「置未读、更新原因」，不因内容相同就吞掉新提醒（main 的 read 只是本地记账）。
    if ((record.status ?? 'pending') === 'pending') record.read = false
  }

  /** 有活动就刷新租约的 lastActiveAt（避免被空闲回收误杀）。 */
  private touchEnv(ticket: Ticket): void {
    if (ticket.env && HOLDING_STATUSES.includes(ticket.env.status)) ticket.env.lastActiveAt = this.now()
  }

  /** 设置项目测试环境模板（会在本机执行 shell，调用方负责让用户确认）。 */
  async setProjectEnvTemplate(projectId: string, raw: unknown, actor = 'user'): Promise<Project> {
    const { template, errors } = parseEnvTemplate(raw)
    if (errors.length) throw new ServiceError(`测试环境模板不合法：${errors.join('；')}`, 422, 'invalid_env_template')
    // #74 代码审查 r1 整改：`services: []` 只允许任务级覆盖用来盖掉项目模板的 services（无验收预览声明）。
    // 项目级模板若保留空数组，整个项目的票都会被 envTemplateIsNoPreview 判成「无预览」，门禁整体放宽；
    // #74 之前 parseEnvTemplate 会丢掉空数组（等于清空整份模板）。项目级一律拒绝，清空请显式传 {}。
    const rawRecord = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
    if (rawRecord && Array.isArray(rawRecord.services) && rawRecord.services.length === 0) {
      throw new ServiceError(
        '项目级测试环境模板不支持显式 services: []（只有任务级覆盖可用它声明无验收预览）；要清空项目模板请显式传 {}。',
        422,
        'invalid_env_template',
      )
    }
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      current.envTemplate = Object.keys(template).length ? template : undefined
      this.pushActivity(state, {
        projectId,
        type: 'env',
        actor,
        text: current.envTemplate ? `更新测试环境模板（${describeTemplate(template)}）` : '清空测试环境模板',
      })
      // 审查 N2：环境模板更新后按条件关闭 main.env_template_hint（env_template.updated）。
      this.reconcileInState(state)
      project = current
    })
    return project
  }

  /**
   * 设置当前设备上的任务级环境覆盖。
   *
   * 用于同一项目里的不同任务需要不同验收服务时，例如官网、同步服务、
   * 移动端分别使用自己的工作目录和启动命令。正在持有环境时禁止修改，
   * 必须先释放旧租约，避免释放流程按另一份模板拆错资源。
   */
  async setTicketEnvTemplate(
    ticketId: string,
    raw: unknown,
    actor = 'user',
    options: { projectId?: string } = {},
  ): Promise<Ticket> {
    const { template, errors } = parseEnvTemplate(raw)
    if (errors.length) throw new ServiceError(`测试环境模板不合法：${errors.join('；')}`, 422, 'invalid_env_template')
    // #9 P3-2 / R2-F7：调用方确实传了字段、解析后却没有任何有效字段（例如 `{ services: [] }`）——
    // 语义既不是「继承项目模板」也不是「清空覆盖」，旧实现会静默清空整份覆盖并回退项目模板，
    // 界面仍提示保存成功。要继承请省略该字段，要清空请显式传 {}。
    const rawKeys = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw as Record<string, unknown>) : []
    const parsedKeys = Object.keys(template)
    // #42 F4：`services: []` 现在会被保留（A1 用来盖掉项目模板的 services），但**单独** `{services: []}`
    // 仍按 #9 P3-2 拒绝（既不是继承也不是清空）；带其它有效字段（如 device:{kind:'none'}）时才是
    // 声明「无验收预览」的标准写法。
    const onlyExplicitEmptyServices = parsedKeys.length === 1 && parsedKeys[0] === 'services'
      && Array.isArray(template.services) && template.services.length === 0
    if (rawKeys.length && (!parsedKeys.length || onlyExplicitEmptyServices)) {
      throw new ServiceError(
        '模板解析后没有任何有效字段（只传 services: [] 不算声明无预览）：要继承项目模板请省略该字段，要清空任务级覆盖请显式传 {}；' +
          '要声明无验收预览请带其它字段，例如 { services: [], device: { kind: "none" } }。',
        422,
        'empty_env_override',
      )
    }
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      // #9 P3-2：工具层带 projectId 时校验归属（别项目的票不能写）；归档票不再可写。
      if (options.projectId && current.projectId !== options.projectId) {
        throw new ServiceError('任务不属于该项目，不能写任务级环境覆盖。', 422, 'ticket_project_mismatch')
      }
      if (current.archived) throw new ServiceError('任务已归档，不能修改任务级环境覆盖。', 422, 'ticket_archived')
      if (current.env && HOLDING_STATUSES.includes(current.env.status)) {
        throw new ServiceError('当前任务正在使用测试环境，请先释放环境再修改任务级模板。', 409, 'env_template_locked')
      }
      current.envOverride = Object.keys(template).length ? template : undefined
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'env',
        actor,
        text: current.envOverride
          ? `更新任务级测试环境覆盖（${describeTemplate(template)}）`
          : '清空任务级测试环境覆盖',
      })
      // 审查 N2：任务级模板更新后按条件关闭 main.env_template_hint（env_template.updated）。
      this.reconcileInState(state)
      ticket = current
    })
    return ticket
  }

  /** 设置项目交付配置（项目类型 / 部署目标 / 构建）；secret 只存引用名。 */
  async setProjectDelivery(projectId: string, raw: unknown, actor = 'user'): Promise<Project> {
    const { config, errors } = parseProjectDelivery(raw)
    if (errors.length) throw new ServiceError(`交付配置不合法：${errors.join('；')}`, 422, 'invalid_delivery_config')
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      current.delivery = config
      this.pushActivity(state, {
        projectId,
        type: 'delivery',
        actor,
        text: config ? `更新交付配置（${describeDeliveryConfig(config)}）` : '清空交付配置',
      })
      project = current
    })
    return project
  }

  /**
   * 机器验证任务交付状态：代码是否合入主干、各部署目标健康 / 版本、设备安装包版本。
   * 只读取证，不改工作区；结果写回 ticket.delivery，作为详情交付条的依据。
   */
  async verifyTicketDelivery(ticketId: string, options: { actor?: string; quiet?: boolean } = {}): Promise<Ticket> {
    const actor = options.actor ?? 'main'
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket0.projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const config = project.delivery
    if (!config) throw new ServiceError('项目还没有配置交付目标（环境 → 交付与部署）。', 422, 'delivery_not_configured')

    const now = this.now()
    const worktreePath = ticket0.worktree?.path
    const repoPath = worktreePath || project.repoPath
    const commandCwd = repoPath || process.cwd()
    const manifestPath = config.build?.manifestPath ?? DEFAULT_BUILD_MANIFEST
    // 同一个 APK 可能是在别的 worktree 构建后装到设备上的，按 hash 扫所有 worktree 的清单。
    const manifest = repoPath ? await readAllBuildManifests(repoPath, manifestPath) : await readBuildManifest(commandCwd, manifestPath)
    const code: NonNullable<Ticket['delivery']>['code'] = { ...(ticket0.delivery?.code ?? {}) }
    const mainBranch = mainBranchOf(project)
    // 任务自己的提交：已合并 / 已部署记录 → worktree HEAD → 已标记合并但 worktree 已删时用上次记录。
    // 绝不退回项目 HEAD：需求评审阶段的票没有自己的代码，否则会误显示「已合入主干」。
    const recordedCommit = ticket0.revertedAt
      ? ticket0.revertRev || ticket0.mergedRev || ''
      : ticket0.mergedRev || ticket0.deployedRev || ''
    let taskCommit = recordedCommit
    // 记录来源：只有「worktree HEAD」才允许在 HEAD === main 时判定为「分支还没有任务提交」。
    // deployedRev / mergedRev / 上次记录的 commit 不能被这个分支清掉，否则已部署票会丢任务 commit。
    let taskCommitSource: 'recorded' | 'worktree' | 'recorded-code' = recordedCommit ? 'recorded' : 'worktree'
    if (!taskCommit && worktreePath) {
      taskCommit = await runGit(worktreePath, ['rev-parse', 'HEAD']).catch(() => '')
      taskCommitSource = 'worktree'
    }
    if (!taskCommit && ticket0.mergedAt) {
      taskCommit = code.commit || ''
      taskCommitSource = 'recorded-code'
    }
    let targetCommit = taskCommit
    // 只有真正的 linked worktree 才用 merge-base 判断“分支有没有任务提交”；
    // 直接指向仓库目录的旧数据仍按 HEAD 验证，避免把已有构建误判成未提交。
    const linkedWorktree = worktreePath && project.repoPath ? await isWorktree(project.repoPath, worktreePath).catch(() => false) : false

    if (!taskCommit) {
      code.branch = undefined
      code.commit = undefined
      code.dirty = undefined
      code.mergedMain = undefined
      code.verifiedAt = now
      code.evidence = ticket0.mergedAt ? '任务已标记合并，但找不到可验证的提交记录' : '任务还没有可验证的提交（未进入开发/合并）'
    } else if (repoPath) {
      try {
        if (worktreePath) {
          code.branch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
          code.dirty = (await runGit(worktreePath, ['status', '--porcelain'])) !== ''
        } else {
          code.branch = undefined
          code.dirty = undefined
        }
        const head = worktreePath ? await runGit(worktreePath, ['rev-parse', 'HEAD']) : ''
        let onMain: boolean | undefined = ticket0.mergedAt ? !ticket0.revertedAt : undefined
        if (!ticket0.mergedAt) {
          if (worktreePath) {
            if (linkedWorktree) {
              // worktree 可能只是从 main 检出、还没有任何任务提交；HEAD 与 merge-base 相同不算任务代码。
              const mergeBase = await runGit(worktreePath, ['merge-base', 'HEAD', mainBranch]).catch(() => '')
              if (mergeBase && head && mergeBase === head && taskCommitSource === 'worktree') {
                onMain = undefined
                // 分支只是从 main 检出、还没有任务提交：交付目标也不能把 main HEAD 当成任务代码。
                taskCommit = ''
                targetCommit = ''
                code.evidence = `任务分支还没有提交（HEAD 与 ${mainBranch} 相同）`
              } else {
                onMain = (await checkCommitOnMain({ repoPath: worktreePath, commit: taskCommit, mainBranch, fetchRemote: false }).catch(() => ({ ok: false }))).ok
                code.evidence = `commit ${taskCommit.slice(0, 12)} · ${
                  ticket0.deployedAt
                    ? '任务已部署'
                    : ticket0.mergedAt
                      ? '任务已标记合并'
                      : onMain
                        ? `已在 ${mainBranch} 祖先链`
                        : `未在 ${mainBranch} 祖先链`
                }`
              }
            } else {
              onMain = (await checkCommitOnMain({ repoPath: worktreePath, commit: taskCommit, mainBranch, fetchRemote: false }).catch(() => ({ ok: false }))).ok
              code.evidence = `HEAD ${head.slice(0, 12)} · ${onMain ? `已在 ${mainBranch} 祖先链` : `未在 ${mainBranch} 祖先链`}`
            }
          } else {
            onMain = (await checkCommitOnMain({ repoPath, commit: taskCommit, mainBranch, fetchRemote: false }).catch(() => ({ ok: false }))).ok
            code.evidence = `commit ${taskCommit.slice(0, 12)} · ${onMain ? `已在 ${mainBranch} 祖先链` : `未在 ${mainBranch} 祖先链`}`
          }
        } else {
          code.evidence = ticket0.revertedAt
            ? `commit ${taskCommit.slice(0, 12)} · 任务合并已由 git revert 撤销${ticket0.revertReason ? `：${ticket0.revertReason}` : ''}`
            : `commit ${taskCommit.slice(0, 12)} · 任务已标记合并`
        }
        if (code.dirty) code.evidence = `${code.evidence} · 工作区有未提交改动`
        code.commit = taskCommit || undefined
        code.mergedMain = onMain
        code.verifiedAt = now
      } catch (error) {
        code.verifiedAt = now
        code.evidence = `读取 git 状态失败：${(error as Error).message}`.slice(0, 1000)
      }
    } else {
      code.verifiedAt = now
      code.evidence = '项目未绑定仓库路径，无法验证代码状态'
    }

    // 手配目标（Web / 线上 / 自定义 Android/iOS）+ 设备表自动生成的目标（MuMu / AVD / 真机 / iOS）。
    const devices = await this.listDevices()
    const deviceTargets = devices
      .map((device) => this.deviceDeliveryTarget(device, config))
      .filter((target): target is DeliveryTarget => !!target)
      // 手配目标里已经有同 serial 的，优先手配，避免同一台设备出现两行。
      .filter((target) => !config.targets.some((manual) => manual.deviceSerial && manual.deviceSerial === target.deviceSerial))
    // 只去掉和已登记设备指向同一 serial / UDID 的手配行；不同设备仍并存。
    const deviceSerials = new Set(deviceTargets.map((target) => target.deviceSerial).filter(Boolean))
    const manualTargets = config.targets.filter((target) => (
      !target.deviceSerial || !deviceSerials.has(target.deviceSerial)
    ))
    const allTargets = [...manualTargets, ...deviceTargets]
    const targets: Record<string, DeliveryTargetState> = {}
    for (const target of allTargets) {
      targets[target.id] =
        process.env.VITEST && target.id.startsWith('device:')
          ? { status: 'unverified', verifiedAt: now, evidence: 'test: skip adb' }
          : await this.verifyDeliveryTarget(target, {
              repoPath,
              commandCwd,
              taskCommit: targetCommit,
              now,
              manifest,
              buildArtifact: config.build?.artifact,
            })
    }

    const summary = allTargets
      .map((target) => `${target.label || target.id}=${targets[target.id]?.status ?? 'unverified'}`)
      .join('；')
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      current.delivery = { code, targets }
      // 自动验证不改 updatedAt，避免只因为打开详情就让票在看板里跳到最前面。
      if (!options.quiet) current.updatedAt = now
      // 自动验证（quiet）不写活动，避免每次打开详情都刷一条「验证交付状态」。
      if (!options.quiet) {
        this.pushActivity(state, {
          ticketId,
          type: 'delivery',
          actor,
          text: `验证交付状态：代码 ${
            code.mergedMain === true ? '已合入主干' : code.mergedMain === false ? '未合入主干' : '未提交代码'
          }${summary ? `；${summary}` : ''}`,
        })
      }
      ticket = current
    })
    return ticket
  }

  private async verifyDeliveryTarget(
    target: DeliveryTarget,
    context: { repoPath?: string; commandCwd: string; taskCommit: string; now: number; manifest: BuildManifestEntry[]; buildArtifact?: string },
  ): Promise<DeliveryTargetState> {
    const base: DeliveryTargetState = { status: 'unverified', verifiedAt: context.now }
    const label = target.label || target.id

    if (target.kind === 'android' || target.kind === 'ios') {
      if (target.kind === 'android') {
        const byHash = await verifyInstalledApkHash(target, context)
        if (byHash) return byHash
      }
      if (!target.versionCommand) return { ...base, evidence: `${label}：未配置版本读取命令，无法确认设备上的包` }
      try {
        const output = await runShell(context.commandCwd, target.versionCommand)
        const versionLine = output.split('\n').map((line) => line.trim()).find(Boolean) || 'unknown'
        // dumpsys 输出的是 `versionName=1.0.1`，清单里存的是 `1.0.1`；取 = 后面的值再做匹配。
        const version = versionLine.replace(/^versionName\s*=\s*/i, '').trim().slice(0, 200) || 'unknown'
        const commitFromOutput = output.match(/\b[0-9a-f]{7,40}\b/i)?.[0]
        const versionCode = output.match(/versionCode\s*[=:]\s*(\d+)/i)?.[1]
        const commit = manifestCommitFor(context.manifest, version, commitFromOutput, versionCode)
        const includesTask = commit && context.taskCommit && context.repoPath ? await commitIsAncestor(context.repoPath, context.taskCommit, commit) : undefined
        return {
          ...base,
          status: 'verified',
          version,
          ...(commit ? { commit } : {}),
          ...(includesTask !== undefined ? { includesTask } : {}),
          evidence: `${label}：${output.slice(0, 500)}${!commitFromOutput && commit ? ' · 由构建清单反查 commit' : ''}`,
        }
      } catch (error) {
        return { ...base, status: 'failed', evidence: `${label}：版本读取失败：${(error as Error).message}`.slice(0, 1000) }
      }
    }

    if (!target.url) return { ...base, evidence: `${label}：未配置目标地址` }
    const healthUrl = joinUrl(target.url, target.healthPath)
    const versionUrl = joinUrl(target.url, target.versionPath)
    let health: DeliveryTargetState['health'] = 'unknown'
    let version: string | undefined
    let commit: string | undefined
    let commitFromVersion: string | undefined
    const details: string[] = []
    if (target.healthPath) {
      try {
        const result = await fetchText(healthUrl)
        health = result.ok ? 'ok' : 'fail'
        details.push(`health ${result.status}`)
      } catch (error) {
        health = 'fail'
        details.push(`health 失败：${(error as Error).message}`)
      }
    }
    if (target.versionPath) {
      try {
        const result = await fetchText(versionUrl)
        if (result.ok) {
          const parsed = versionFromJson(result.text)
          version = parsed.version
          commitFromVersion = parsed.commit
          details.push(version ? `version ${version}` : 'version 无 JSON')
        } else {
          details.push(`version ${result.status}`)
        }
      } catch (error) {
        details.push(`version 失败：${(error as Error).message}`)
      }
    }
    commit = manifestCommitFor(context.manifest, version ?? '', commitFromVersion)
    const includesTask = commit && context.taskCommit && context.repoPath ? await commitIsAncestor(context.repoPath, context.taskCommit, commit) : undefined
    const failed = health === 'fail'
    const verified = !failed && (health === 'ok' || !!version)
    return {
      ...base,
      status: failed ? 'failed' : verified ? 'verified' : 'unverified',
      health,
      ...(version ? { version } : {}),
      ...(commit ? { commit } : {}),
      ...(includesTask !== undefined ? { includesTask } : {}),
      evidence: `${label}：${details.join(' · ') || '未配置健康检查 / 版本接口'}`.slice(0, 1000),
    }
  }

  /**
   * 申请测试环境：三段式——预留（原子写）→ 开通（建库 / clone 设备 / 起服务）→ 定稿。
   * 独占资源（真机 / 线上）被占时进入 FIFO 排队，不占端口也不建库。
   */
  /**
   * 为当前工单分支部署一套验收预览。
   * 同一个 commit 已就绪时复用环境；分支前进后先释放旧运行，再从新 HEAD 重建。
   */
  async deployPreview(
    ticketId: string,
    options: {
      actor?: string
      device?: 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none'
      /** B 端验收必须证明构建前后业务源码没有 tracked 修改。 */
      requireCleanSource?: boolean
      /** 远程验收固定输入：worktree HEAD 必须严格等于 A 指定的 commit。 */
      expectedCommit?: string
    } = {},
  ): Promise<{
    ticket: Ticket
    run?: NonNullable<Ticket['previewRuns']>[number]
    reused: boolean
    waiting: boolean
    queue?: { resource: EnvExclusiveResource; position?: number }[]
    /** P2-13：复用现成预览时 HEAD 已前进 → stale=true；#42 C2 带 staleRepositories。 */
    stale?: { runId: string; previewCommit: string; headCommit: string; stale: boolean; staleRepositories: string[] }
  }> {
    const actor = options.actor ?? 'main'
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket0.projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const template = this.envTemplateFor(ticket0, project)
    if (!template) throw new ServiceError('项目和当前任务都没有配置验收环境模板。', 422, 'env_template_missing')
    // #42 A2：声明无验收预览（有效模板无服务 / 库 / 设备 / 线上）时不部署、不写失败预览记录。
    if (envTemplateIsNoPreview(template)) {
      throw new ServiceError(
        '本票声明无验收预览：有效模板没有服务 / 库 / 设备 / 线上，不会部署验收预览；请做替代验证并用 alflow_record_node_result(evidence.kind="alternative") 回写。',
        422,
        'env_no_preview_declared',
      )
    }
    if (!ticket0.worktree) throw new ServiceError('先准备工单 worktree，再部署分支预览。', 422, 'worktree_missing')

    // #42 C1：部署前对主仓 + 全部 repositoryWorktrees 各取一次 HEAD；任一个读不到就拒绝，
    // 不落一份不完整的 commit 快照（否则多仓 staleness 会失去意义）。
    const heads = await this.repositoryHeads(ticket0)
    const commit = heads?.primary
    if (!commit) {
      throw new ServiceError('无法读取工单 worktree 的 HEAD，不能部署预览。', 422, 'preview_commit_unavailable')
    }
    if (options.expectedCommit && commit.toLowerCase() !== options.expectedCommit.trim().toLowerCase()) {
      throw new ServiceError(
        `验收 worktree HEAD 是 ${commit.slice(0, 12)}，不是 A 指定的固定 commit ${options.expectedCommit.slice(0, 12)}；拒绝用修改后的代码生成验收结果。`,
        409,
        'expected_commit_mismatch',
      )
    }
    const branch = ticket0.worktree.branch
    // C2：复用 / 排队中的预览也要逐仓库与当前 HEAD 比较；关联仓前进后主仓不变时不能复用旧预览。
    const previewMatchesHeads = (preview: NonNullable<EnvLease['preview']>): boolean =>
      preview.branch === branch && staleRepositoryIds(preview.commits, heads, preview.commit).length === 0
    const ready = ticket0.env?.status === 'active' && !!ticket0.env.preview && previewMatchesHeads(ticket0.env.preview)
    if (ready && ticket0.env?.preview) {
      const run = ticket0.previewRuns?.find((r) => r.id === ticket0.env!.preview!.runId)
      // P2-13：复用现成预览时顺带报告 HEAD 是否已前进（stale=true 表示预览滞后）。
      const stale = await this.previewStaleness({ ...ticket0, env: ticket0.env }, project)
      return { ticket: ticket0, run, reused: true, waiting: false, ...(stale ? { stale: stale.preview } : {}) }
    }
    if (
      (ticket0.env?.status === 'waiting' || ticket0.env?.status === 'provisioning')
      && !!ticket0.env.preview && previewMatchesHeads(ticket0.env.preview)
    ) {
      return { ticket: ticket0, run: ticket0.previewRuns?.find((r) => r.id === ticket0.env!.preview!.runId), reused: false, waiting: true }
    }

    const build = project.delivery?.build
    let artifactHash: string | undefined
    try {
      if (options.requireCleanSource) {
        const dirty = await runGit(ticket0.worktree.path, ['status', '--porcelain', '--untracked-files=no'])
        if (dirty) {
          throw new Error(`验收 worktree 在构建前含有未提交的 tracked 修改，实际输入不再等于固定 commit：${dirty.slice(0, 300)}`)
        }
      }
      if (build?.command?.trim()) await runShell(ticket0.worktree.path, build.command.trim(), 600_000)
      // #42 C1：构建后对全部仓库再取一次 HEAD，任一仓库变了都不能拿这份产物当固定 commit 的验收。
      const afterHeads = await this.repositoryHeads(ticket0)
      if (!afterHeads) throw new Error('构建后无法读取全部仓库的 HEAD，不能确认构建产物对应的 commit。')
      const changedRepos = staleRepositoryIds(heads, afterHeads)
      if (changedRepos.length) {
        const detail = changedRepos
          .map((id) => `${id}: ${heads[id]?.slice(0, 12) ?? '?'} → ${afterHeads[id]?.slice(0, 12) ?? '?'}`)
          .join('；')
        throw new Error(`构建期间分支 commit 发生变化（${detail}），请重新提交固定版本。`)
      }
      if (build?.artifact?.trim()) {
        const artifactPath = absolutePath(build.artifact) ? build.artifact : join(ticket0.worktree.path, build.artifact)
        const bytes = await readFile(artifactPath)
        artifactHash = createHash('sha256').update(bytes).digest('hex')
      }
      if (options.requireCleanSource) {
        const dirty = await runGit(ticket0.worktree.path, ['status', '--porcelain', '--untracked-files=no'])
        if (dirty) {
          throw new Error(`验收构建修改了 tracked 源码，B 不能把这份产物当作 A 的固定 commit 验收：${dirty.slice(0, 300)}`)
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const startedAt = this.now()
      let failedTicket!: Ticket
      await this.store.update((s) => {
        const current = this.getTicket(s, ticketId)
        current.previewRuns = [
          ...(current.previewRuns ?? []),
          { id: randomUUID(), branch, commit, ...(heads ? { commits: heads } : {}), status: 'failed' as const, startedAt, error: message.slice(0, 1000) },
        ].slice(-20)
        current.updatedAt = startedAt
        this.pushActivity(s, { ticketId, type: 'env', actor, text: `验收预览构建失败（${commit.slice(0, 12)}）：${message}` })
        failedTicket = current
      })
      return { ticket: failedTicket, run: failedTicket.previewRuns?.at(-1), reused: false, waiting: false }
    }

    if (ticket0.env && HOLDING_STATUSES.includes(ticket0.env.status)) {
      await this.releaseEnv(ticketId, { actor, reason: '分支 commit 已变化，重建验收预览' })
    }

    const configured = this.resolveDeviceDef(template.device)?.kind
    const device = options.device ?? (configured && configured !== 'none' ? configured : undefined)
    const acquired = await this.acquireEnv(ticketId, {
      actor,
      ...(device ? { device } : {}),
      ...(artifactHash ? { artifactHash } : {}),
    })
    let { ticket } = acquired
    const resolvedDevice = this.resolveDeviceDef(template.device)
    if (
      acquired.lease.status === 'active' &&
      acquired.lease.device?.kind === 'real' &&
      acquired.lease.device.serial &&
      resolvedDevice?.apk
    ) {
      const apkPath = absolutePath(resolvedDevice.apk)
        ? resolvedDevice.apk
        : join(ticket0.worktree.path, resolvedDevice.apk)
      try {
        const installedArtifactHash =
          artifactHash ?? createHash('sha256').update(await readFile(apkPath)).digest('hex')
        await adbInstall(
          this.requireEnvRuntime(),
          resolvedDevice.adbPath ?? defaultAdbPath(),
          acquired.lease.device.serial,
          apkPath,
        )
        await this.store.update((s) => {
          const current = this.getTicket(s, ticketId)
          const run = current.previewRuns?.find((r) => r.id === current.env?.preview?.runId)
          if (run) {
            run.artifactHash = installedArtifactHash
            if (current.env?.preview) current.env.preview.artifactHash = installedArtifactHash
          }
          this.pushActivity(s, {
            ticketId,
            type: 'env',
            actor,
            text: `真机 ${acquired.lease.device!.serial} 已安装分支验证包 ${resolvedDevice.apk}`,
          })
          ticket = current
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await this.store.update((s) => {
          const current = this.getTicket(s, ticketId)
          const run = current.previewRuns?.find((r) => r.id === current.env?.preview?.runId)
          if (run) {
            run.status = 'failed'
            run.error = `真机安装失败：${message}`.slice(0, 1000)
          }
          this.pushActivity(s, { ticketId, type: 'error', actor, text: `分支验证包安装到真机失败：${message}` })
          ticket = current
        })
        throw new ServiceError(`预览环境已启动，但分支 App 安装到真机失败：${message}`, 502, 'preview_device_install_failed')
      }
    }
    if (acquired.waiting && acquired.lease.preview) {
      await this.store.update((s) => {
        const current = this.getTicket(s, ticketId)
        if (!current.previewRuns?.some((r) => r.id === acquired.lease.preview!.runId)) {
          current.previewRuns = [
            ...(current.previewRuns ?? []),
            {
              id: acquired.lease.preview!.runId,
              branch,
              commit,
              ...(acquired.lease.preview!.commits ? { commits: acquired.lease.preview!.commits } : {}),
              status: 'waiting' as const,
              startedAt: acquired.lease.preview!.startedAt,
            },
          ].slice(-20)
        }
        ticket = current
      })
    }
    return {
      ticket,
      run: ticket.previewRuns?.find((r) => r.id === ticket.env?.preview?.runId) ?? ticket.previewRuns?.at(-1),
      reused: false,
      waiting: acquired.waiting,
      ...(acquired.queue ? { queue: acquired.queue } : {}),
    }
  }

  async acquireEnv(
    ticketId: string,
    options: {
      device?: 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none'
      online?: boolean
      actor?: string
      artifactHash?: string
    } = {},
  ): Promise<{ ticket: Ticket; lease: EnvLease; waiting: boolean; queue?: { resource: EnvExclusiveResource; position?: number }[] }> {
    const rt = this.requireEnvRuntime()
    const actor = options.actor ?? 'main'
    const now = this.now()
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    if (ticket0.archived) throw new ServiceError('任务已归档，不能申请测试环境。', 422, 'ticket_archived')
    const project0 = state.projects.find((p) => p.id === ticket0.projectId)
    const template = this.envTemplateFor(ticket0, project0)
    if (!project0 || !template) {
      throw new ServiceError('项目或当前任务还没有配置测试环境模板（环境 tab → 测试环境）。', 422, 'env_template_missing')
    }
    const existing = ticket0.env
    if (existing && (existing.status === 'active' || existing.status === 'provisioning' || existing.status === 'releasing')) {
      return { ticket: ticket0, lease: existing, waiting: false }
    }
    // 建库 / 起服务的命令相对 worktree 执行；没有 worktree 时直接拒绝，
    // 不能让命令退回宿主进程的 cwd（那里没有项目的 .env）。
    if ((template.services?.length || template.db?.kind === 'command') && !ticket0.worktree) {
      throw new ServiceError(
        '任务还没有 worktree，测试环境无法开通：建库 / 起服务需要在 worktree 里执行。先 alflow_prepare_worktree，再申请。',
        422,
        'worktree_missing',
      )
    }
    const requestedKind = options.device ?? existing?.request?.device ?? this.resolveDeviceDef(template.device)?.kind ?? 'none'
    const deviceDef = this.resolveDeviceForRequest(template, requestedKind)
    const request: EnvRequest = {
      device: requestedKind,
      online: options.online ?? existing?.request?.online ?? false,
    }
    // 预览门禁以 worktree 的真实 HEAD 为准，不能只信分支名或用户填的版本号。
    // #42 C1：对主仓 + 全部 repositoryWorktrees 各取一次 HEAD 写入 commits（commit 仍是主仓 HEAD）。
    const previewCommits = ticket0.worktree ? await this.repositoryHeads(ticket0) : undefined
    const previewCommit = previewCommits?.primary
    const previewBranch = ticket0.worktree?.branch
    const reuseQueuedPreview =
      existing?.status === 'waiting' &&
      !!previewCommit &&
      !!existing.preview &&
      existing.preview.branch === previewBranch &&
      staleRepositoryIds(existing.preview.commits, previewCommits, existing.preview.commit).length === 0
    const previewRunId = previewCommit && previewBranch
      ? reuseQueuedPreview
        ? existing!.preview!.runId
        : randomUUID()
      : undefined
    const previewArtifactHash = options.artifactHash ?? (reuseQueuedPreview ? existing!.preview!.artifactHash : undefined)
    const requestedPreview =
      previewCommit && previewBranch && previewRunId
        ? {
            runId: previewRunId,
            branch: previewBranch,
            commit: previewCommit,
            ...(previewCommits ? { commits: previewCommits } : {}),
            startedAt: now,
            ...(previewArtifactHash ? { artifactHash: previewArtifactHash } : {}),
          }
        : undefined
    if (!template.services?.length && !template.db && request.device === 'none' && !request.online) {
      throw new ServiceError('模板里既没有服务 / 库，这次也没要设备或线上，没什么可申请的。', 422, 'env_nothing_to_acquire')
    }
    if (request.online && !template.online) throw new ServiceError('项目模板没有配线上环境（online）。', 422, 'env_online_not_configured')
    // 模板只要配了设备（mumu / real），任务就能在两者之间选：默认按模板，个别票要真机时不必改模板。
    if (request.device !== 'none' && (!deviceDef || deviceDef.kind === 'none')) {
      throw new ServiceError('项目模板没有配设备（device.kind），不能申请设备。', 422, 'env_device_not_configured')
    }

    // 已经被别的票占着时直接排队，不用再探一次设备。
    const held: EnvExclusiveResource[] = []
    if (request.device === 'real' && holderOf(state.tickets, 'real-device', ticketId)) held.push('real-device')
    if (request.online && holderOf(state.tickets, 'online', ticketId)) held.push('online')
    if (held.length) return await this.writeWaiting(ticketId, request, held, actor, now, existing?.keep, requestedPreview)

    if (request.device === 'real') await this.refreshDevices(deviceDef?.adbPath)
    const blocked0 = this.blockedResources(state, ticketId, request)
    if (blocked0.length) return await this.writeWaiting(ticketId, request, blocked0, actor, now, existing?.keep, requestedPreview)

    // 端口：锁外探测（可能慢），进锁后复核是否被别人抢走。
    const alloc = await allocatePorts({
      pool: portPoolOf(template),
      services: template.services ?? [],
      taken: this.takenPorts(state, ticketId),
      isFree: (port) => rt.portFree(port),
    })
    if (!alloc.ok) throw new ServiceError(alloc.message, 422, alloc.code)

    let realSerial: string | undefined
    if (request.device === 'real') {
      realSerial = deviceDef?.serial
      if (!realSerial) {
        const devices = (await adbDevices(rt, deviceDef?.adbPath ?? defaultAdbPath())).filter(isRealAdbDevice)
        realSerial = (devices.find((d) => d.usb) ?? devices[0])?.serial
      }
      if (!realSerial) throw new ServiceError('没有在线的真机（adb devices 为空）。', 422, 'env_no_real_device')
    }

    const vars = this.envVars(ticket0, project0)
    const dbName = template.db ? dbNameFor(template.db, vars) : ''
    const wasWaiting = existing?.status === 'waiting'

    // ── 阶段 1：预留（原子写） ──
    let reserved!: { ticket: Ticket; lease: EnvLease; waiting: boolean; reused?: boolean; queue?: { resource: EnvExclusiveResource; position?: number }[] }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      // 锁内复查：并发调用（派发自动分配 / 详情按钮 / 工具）只能有一个真正开通，
      // 其余直接返回已有租约，避免重复占端口、重复起服务。
      const existingNow = current.env
      if (existingNow && (existingNow.status === 'active' || existingNow.status === 'provisioning' || existingNow.status === 'releasing')) {
        reserved = { ticket: current, lease: existingNow, waiting: false, reused: true }
        return
      }
      const blockedNow = this.blockedResources(state2, ticketId, request)
      if (blockedNow.length) {
        reserved = this.writeWaitingInState(state2, current, request, blockedNow, actor, now, existing?.keep, requestedPreview)
        return
      }
      const takenNow = this.takenPorts(state2, ticketId)
      for (const [name, port] of Object.entries(alloc.ports)) {
        if (takenNow.has(port)) throw new ServiceError(`端口 ${port}（${name}）刚被别的任务占用，请重试。`, 409, 'env_port_conflict')
      }
      if (dbName && state2.tickets.some((t) => t.id !== ticketId && t.env && HOLDING_STATUSES.includes(t.env.status) && t.env.db?.name === dbName)) {
        throw new ServiceError(`库 ${dbName} 已被别的任务占用。`, 409, 'env_db_conflict')
      }
      const lease: EnvLease = {
        status: 'provisioning',
        requestedAt: now,
        request,
        lastActiveAt: now,
        ...(existing?.keep ? { keep: true } : {}),
        services: Object.entries(alloc.ports).map(([name, port]) => ({ name, port })),
        ...(dbName && template.db ? { db: { kind: template.db.kind, name: dbName } } : {}),
        ...(request.device !== 'none' && deviceDef
          ? {
              device: {
                kind: request.device,
                ...(request.device === 'real' && realSerial ? { serial: realSerial } : deviceDef.serial ? { serial: deviceDef.serial } : {}),
                ...(deviceDef.udid ? { udid: deviceDef.udid } : {}),
                ...(deviceDef.avdName ? { avdName: deviceDef.avdName } : {}),
                ...(deviceDef.shared !== undefined ? { shared: deviceDef.shared } : {}),
                ...(deviceDef.packageName ? { packageName: deviceDef.packageName } : {}),
                ...(deviceDef.bundleId ? { bundleId: deviceDef.bundleId } : {}),
              },
            }
          : {}),
        ...(request.online
          ? { online: { name: template.online?.name ?? 'production', ...(template.online?.baseUrl ? { baseUrl: template.online.baseUrl } : {}), heldAt: now } }
          : {}),
        steps: [],
        ...(previewCommit && previewBranch && previewRunId
          ? {
              preview: {
                runId: previewRunId,
                branch: previewBranch,
                commit: previewCommit,
                ...(previewCommits ? { commits: previewCommits } : {}),
                startedAt: now,
                ...(previewArtifactHash ? { artifactHash: previewArtifactHash } : {}),
              },
            }
          : {}),
      }
      current.env = lease
      if (lease.preview) {
        const existingRun = current.previewRuns?.find((r) => r.id === lease.preview!.runId)
        if (existingRun) {
          existingRun.status = 'provisioning'
          existingRun.startedAt = now
          existingRun.error = undefined
          if (lease.preview.commits) existingRun.commits = lease.preview.commits
        } else {
          current.previewRuns = [
            ...(current.previewRuns ?? []),
            {
            id: lease.preview.runId,
            branch: lease.preview.branch,
            commit: lease.preview.commit,
            ...(lease.preview.commits ? { commits: lease.preview.commits } : {}),
            status: 'provisioning' as const,
            startedAt: now,
            ...(lease.preview.artifactHash ? { artifactHash: lease.preview.artifactHash } : {}),
            },
          ].slice(-20)
        }
      }
      // P0-2：只有 requiresPreview / requiresEnv 的当前节点才因环境申请进入 waiting_env。
      if (stepRequiresEnv(findStep(current.workflowSteps, current.status))) current.waitReason = 'waiting_env'
      current.updatedAt = now
      this.pushActivity(state2, { ticketId, type: 'env', actor, text: `申请测试环境：${describeLease(lease)}` })
      reserved = { ticket: current, lease, waiting: false }
    })
    if (reserved.waiting || reserved.reused) return reserved

    // ── 阶段 2：开通（锁外，有副作用） ──
    const secrets = (this.secrets ? ((await this.secrets.get(project0.id).catch(() => ({}))) ?? {}) : {}) as Record<string, string>
    const result = await provisionEnv({
      runtime: rt,
      root: this.root ?? '',
      ticketId,
      template,
      vars,
      ports: alloc.ports,
      dbName,
      worktreePath: ticket0.worktree?.path,
      secrets,
      baseEnv: process.env,
      ...(request.device !== 'none' && deviceDef
        ? { device: { ...deviceDef, kind: request.device, ...(request.device === 'real' && realSerial ? { serial: realSerial } : {}) } }
        : {}),
      ...(request.online ? { online: { name: template.online?.name ?? 'production', ...(template.online?.baseUrl ? { baseUrl: template.online.baseUrl } : {}) } } : {}),
    })

    // ── 阶段 3：定稿 ──
    let ticket!: Ticket
    let lease!: EnvLease
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env ?? reserved.lease
      l.steps = [...(l.steps ?? []), ...result.steps].slice(-50)
      if (result.ok) {
        l.status = 'active'
        current.waitReason = undefined
        for (const item of state2.obligations ?? []) {
          if (item.ticketId === ticketId && item.manualOnly) delete item.manualOnly
        }
        l.acquiredAt = this.now()
        l.lastActiveAt = this.now()
        if (result.services.length) l.services = result.services
        if (result.db) l.db = result.db
        if (result.device) l.device = result.device
        if (result.online) l.online = result.online
        l.queue = undefined
        l.error = undefined
        if (l.preview) {
          l.preview.readyAt = this.now()
          const run = current.previewRuns?.find((r) => r.id === l.preview!.runId)
          if (run) {
            run.status = 'ready'
            run.readyAt = this.now()
            run.services = l.services
            run.db = l.db
            run.device = l.device
            run.artifactHash = l.preview.artifactHash
          }
        }
        this.pushActivity(state2, { ticketId, type: 'env', actor, text: `测试环境就绪：${describeLease(l)}` })
        if (wasWaiting) {
          this.pushInbox(state2, {
            type: 'env_ready',
            ticketId,
            ticketNumber: current.number,
            actor: 'host',
            detail: `排队等到的测试环境已就绪：${describeLease(l)}`,
          })
        }
      } else {
        l.status = 'failed'
        // 失败后停在“等待环境”：本节点需要环境时由用户 / agent 修复后显式重试，清掉标记会让
        // work-obligation worker 在下一轮立刻再次申请，形成失败重试死循环。
        // 例外（#30 N2）：父任务自动推进的集成预览记了 integration.previewRetryAt，到期后由 settleParentDelivery 自动重试，不依赖显式重试。
        // P0-2：只有需要环境的当前节点才进入 waiting_env；其它节点只留 lease.error + env_failed，
        // 不让一次环境失败拖住开发 / 评审。
        const envGated = stepRequiresEnv(findStep(current.workflowSteps, current.status))
        if (envGated) current.waitReason = 'waiting_env'
        l.error = result.error ?? '开通失败'
        if (l.preview) {
          const run = current.previewRuns?.find((r) => r.id === l.preview!.runId)
          if (run) {
            run.status = 'failed'
            run.error = l.error
          }
        }
        // 释放独占占位，让排队的人能上；已建资源由 provisionEnv 内部回滚。
        // P1-6：已停进程的 pid 保留在 stoppedServices 里供审计 / 对账，不再直接丢弃。
        if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
        l.services = undefined
        l.db = undefined
        l.device = undefined
        l.online = undefined
        l.queue = undefined
        this.pushActivity(state2, { ticketId, type: 'env', actor, text: `测试环境开通失败：${l.error}` })
        this.reopenEnvFailed(state2, ticketId, `测试环境开通失败：${l.error}`)
      }
      current.updatedAt = this.now()
      ticket = current
      lease = l
    })
    return { ticket, lease, waiting: false }
  }

  private writeWaitingInState(
    state: Store,
    current: Ticket,
    request: EnvRequest,
    blocked: EnvExclusiveResource[],
    actor: string,
    now: number,
    keep?: boolean,
    requestedPreview?: EnvLease['preview'],
  ): { ticket: Ticket; lease: EnvLease; waiting: true; queue: { resource: EnvExclusiveResource; position?: number }[] } {
    const prev = current.env
    const entries = blocked.map((resource) => ({
      resource,
      requestedAt: prev?.queue?.find((q) => q.resource === resource)?.requestedAt ?? now,
    }))
    const lease: EnvLease = {
      status: 'waiting',
      requestedAt: prev?.status === 'waiting' ? prev.requestedAt : now,
      request,
      ...(keep ? { keep: true } : {}),
      queue: entries,
      steps: prev?.steps ?? [],
      ...(requestedPreview ?? prev?.preview ? { preview: requestedPreview ?? prev?.preview } : {}),
    }
    current.env = lease
    if (lease.preview && !current.previewRuns?.some((r) => r.id === lease.preview!.runId)) {
      current.previewRuns = [
        ...(current.previewRuns ?? []),
        {
          id: lease.preview.runId,
          branch: lease.preview.branch,
          commit: lease.preview.commit,
          ...(lease.preview.commits ? { commits: lease.preview.commits } : {}),
          status: 'waiting' as const,
          startedAt: lease.preview.startedAt,
          ...(lease.preview.artifactHash ? { artifactHash: lease.preview.artifactHash } : {}),
        },
      ].slice(-20)
    }
    current.updatedAt = now
    const queue = entries.map((e) => ({ resource: e.resource, position: queuePosition(state.tickets, current.id, e.resource) }))
    this.pushActivity(state, {
      ticketId: current.id,
      type: 'env',
      actor,
      text: `排队等待${entries.map((e) => resourceLabel(e.resource)).join('、')}（${queue.map((q) => `第 ${q.position ?? '?'} 位`).join('，')}）`,
    })
    return { ticket: current, lease, waiting: true, queue }
  }

  private async writeWaiting(
    ticketId: string,
    request: EnvRequest,
    blocked: EnvExclusiveResource[],
    actor: string,
    now: number,
    keep?: boolean,
    requestedPreview?: EnvLease['preview'],
  ): Promise<{ ticket: Ticket; lease: EnvLease; waiting: true; queue: { resource: EnvExclusiveResource; position?: number }[] }> {
    let out!: { ticket: Ticket; lease: EnvLease; waiting: true; queue: { resource: EnvExclusiveResource; position?: number }[] }
    await this.store.update((state) => {
      out = this.writeWaitingInState(state, this.getTicket(state, ticketId), request, blocked, actor, now, keep, requestedPreview)
    })
    return out
  }

  /** 释放测试环境：停服务 → 清 reverse / 删 clone 实例 → 删库。幂等。 */
  async releaseEnv(
    ticketId: string,
    options: { actor?: string; reason?: string } = {},
  ): Promise<{ ticket: Ticket; lease?: EnvLease; released: boolean; steps: EnvStep[]; ok: boolean; error?: string }> {
    const actor = options.actor ?? 'main'
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    const snapshot = ticket0.env
    if (!snapshot || snapshot.status === 'released' || snapshot.status === 'releasing') {
      return { ticket: ticket0, lease: snapshot, released: false, steps: [], ok: true }
    }
    const project = state.projects.find((p) => p.id === ticket0.projectId)
    const template = this.envTemplateFor(ticket0, project)
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      if (current.env) current.env.status = 'releasing'
      current.updatedAt = this.now()
    })

    const rt = this.envRuntime
    let steps: EnvStep[] = []
    let ok = true
    let error: string | undefined
    if (rt) {
      const secrets = (this.secrets && project ? ((await this.secrets.get(project.id).catch(() => ({}))) ?? {}) : {}) as Record<string, string>
      const result = await teardownEnv({
        runtime: rt,
        root: this.root ?? '',
        ticketId,
        template,
        vars: project ? this.envVars(ticket0, project) : {},
        worktreePath: ticket0.worktree?.path,
        secrets,
        baseEnv: process.env,
        lease: snapshot,
        device: this.resolveDeviceDef(template?.device),
      })
      steps = result.steps
      ok = result.ok
      error = result.error
    } else {
      error = '宿主没有配置测试环境运行时，只改了状态，没有拆资源。'
      ok = false
    }

    let ticket!: Ticket
    let lease: EnvLease | undefined
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env
      if (l) {
        l.status = 'released'
        l.releasedAt = this.now()
        l.keep = false
        // P1-6：已停服务保留在 stoppedServices（审计 / 对账），不丢 pid。
        if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
        l.services = undefined
        l.db = undefined
        l.device = undefined
        l.online = undefined
        l.queue = undefined
        const previewMeta = l.preview
        if (previewMeta) {
          const run = current.previewRuns?.find((r) => r.id === previewMeta.runId)
          if (run) {
            run.status = 'released'
            run.releasedAt = this.now()
          }
        }
        // 保留 preview 元数据用于解释已释放运行的是哪个 commit；运行历史本身留在 previewRuns。
        l.steps = [...(l.steps ?? []), ...steps].slice(-50)
        if (error) l.error = error
      }
      // 租约已释放：不能继续显示「等待环境」，否则看板会一直以为还在排队。
      if (current.waitReason === 'waiting_env') current.waitReason = undefined
      current.updatedAt = this.now()
      this.pushActivity(state2, {
        ticketId,
        type: 'env',
        actor,
        text: `释放测试环境${options.reason ? `（${options.reason}）` : ''}${ok ? '' : `：部分资源没拆干净 → ${error ?? ''}`}`,
      })
      ticket = current
      lease = l
    })
    return { ticket, lease, released: true, steps, ok, ...(error ? { error } : {}) }
  }

  /** 保留 / 取消保留：keep=true 时自动回收跳过，由用户自己负责释放。 */
  async setEnvKeep(ticketId: string, keep: boolean, actor = 'user'): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (!current.env) throw new ServiceError('这张任务还没有测试环境租约。', 404, 'env_not_found')
      current.env.keep = keep
      current.updatedAt = this.now()
      this.pushActivity(state, { ticketId, type: 'env', actor, text: keep ? '测试环境标记为保留（不自动回收）' : '取消保留（恢复自动回收）' })
      ticket = current
    })
    return ticket
  }

  /** 池占用 / 独占资源持有者与排队 / 各票租约概览。 */
  async envStatus(input: { ticketId?: string; projectId?: string } = {}): Promise<{
    template?: Project['envTemplate']
    pool: { from: number; count: number; used: number[] }
    exclusive: Record<EnvExclusiveResource, { holder?: { ticketId: string; number: number; since: number }; waiters: { ticketId: string; number: number; requestedAt: number }[] }>
    devices: DeviceRecord[]
    leases: {
      ticketId: string
      number: number
      title: string
      status: EnvLease['status']
      keep: boolean
      ports: number[]
      db?: string
      device?: { kind: string; serial?: string; udid?: string; avdName?: string }
      online?: string
      queue?: EnvExclusiveResource[]
      error?: string
    }[]
    lease?: EnvLease
    /** P2-13：HEAD 与预览 commit 的对比；HEAD 前进后 stale=true。 #42 C2：带逐仓库 staleRepositories。 */
    preview?: { runId: string; previewCommit: string; headCommit: string; stale: boolean; staleRepositories: string[] }
    /** #42 D2：该票预览类 main override 次数（从 activity.mainOverride.bypassed 派生）。 */
    previewOverrideCount?: number
    /** #42 D1：按票聚合的 override 统计 {count, lastAt, codes}。 */
    previewOverride?: { count: number; lastAt?: number; codes: string[] }
  }> {
    // 先加载并刷新设备表：刚连上的真机 / 刚启动的模拟器要能立刻出现在交付状态里。
    await this.devices?.load()
    if (this.envRuntime) await this.refreshDevices()
    const { state } = await this.store.snapshot()
    const ticket = input.ticketId ? state.tickets.find((t) => t.id === input.ticketId) : undefined
    const project = state.projects.find((p) => p.id === (input.projectId ?? ticket?.projectId))
    const template = ticket ? this.envTemplateFor(ticket, project) : project?.envTemplate
    const pool = portPoolOf(template)
    const used = new Set<number>()
    for (const t of state.tickets) {
      if (project && t.projectId !== project.id) continue
      const lease = t.env
      if (!lease || !HOLDING_STATUSES.includes(lease.status)) continue
      for (const service of lease.services ?? []) used.add(service.port)
    }
    const exclusive = {} as Record<EnvExclusiveResource, { holder?: { ticketId: string; number: number; since: number }; waiters: { ticketId: string; number: number; requestedAt: number }[] }>
    for (const resource of EXCLUSIVE_RESOURCES) {
      const holder = holderOf(state.tickets, resource)
      exclusive[resource] = {
        ...(holder
          ? {
              holder: {
                ticketId: holder.id,
                number: holder.number,
                since: holder.env?.online?.heldAt ?? holder.env?.acquiredAt ?? holder.env?.requestedAt ?? 0,
              },
            }
          : {}),
        waiters: waitingTickets(state.tickets, resource).map((w) => ({ ticketId: w.ticket.id, number: w.ticket.number, requestedAt: w.requestedAt })),
      }
    }
    const leases = state.tickets
      .filter((t) => (project ? t.projectId === project.id : true) && t.env && t.env.status !== 'released')
      .map((t) => {
        const lease = t.env!
        return {
          ticketId: t.id,
          number: t.number,
          title: t.title,
          status: lease.status,
          keep: lease.keep === true,
          ports: (lease.services ?? []).map((s) => s.port),
          ...(lease.db ? { db: lease.db.name } : {}),
          ...(lease.device
            ? {
                device: {
                  kind: lease.device.kind,
                  ...(lease.device.serial ? { serial: lease.device.serial } : {}),
                  ...(lease.device.udid ? { udid: lease.device.udid } : {}),
                  ...(lease.device.avdName ? { avdName: lease.device.avdName } : {}),
                },
              }
            : {}),
          ...(lease.online ? { online: lease.online.name } : {}),
          ...(lease.queue?.length ? { queue: lease.queue.map((q) => q.resource) } : {}),
          ...(lease.error ? { error: lease.error } : {}),
        }
      })
    return {
      ...(template ? { template } : {}),
      pool: { from: pool.from, count: pool.count, used: [...used].sort((a, b) => a - b) },
      exclusive,
      devices: this.devices?.list() ?? [],
      leases,
      ...(ticket?.env ? { lease: ticket.env } : {}),
      // P2-13：预览绑定部署时的 commit 是正确设计；这里只把「HEAD 已前进」做成可见、可判定的信号。
      ...(await this.previewStaleness(ticket, project)),
      // #42 D2：只读字段，任何调用方读到的都是同一个从活动流派生的计数（无权限差异）。
      ...(ticket
        ? (() => {
            const previewOverride = previewOverrideSummary(state.activities, ticket.id)
            return { previewOverrideCount: previewOverride.count, previewOverride }
          })()
        : {}),
    }
  }

  /**
   * HEAD 与预览 commit 是否不一致（P2-13）；#42 C2 改为逐仓库比较（主仓 + 全部 repositoryWorktrees）。
   * 返回的 staleRepositories 是不一致的 repositoryId 列表（primary 在前）。
   * 无 commits 的旧记录回落只比主仓 commit，与改动前一致；没有预览 / 读不到 HEAD 时返回 undefined。
   */
  async previewStaleness(
    ticket: Ticket | undefined,
    _project?: Pick<Project, 'repoPath'> | undefined,
  ): Promise<{ preview: { runId: string; previewCommit: string; headCommit: string; stale: boolean; staleRepositories: string[] } } | undefined> {
    const preview = ticket?.env?.status === 'active' ? ticket.env.preview : undefined
    if (!ticket || !preview) return undefined
    const heads = await this.repositoryHeads(ticket)
    if (!heads?.primary) return undefined
    const staleRepositories = staleRepositoryIds(preview.commits, heads, preview.commit)
    return {
      preview: {
        runId: preview.runId,
        previewCommit: preview.commit,
        headCommit: heads.primary,
        stale: staleRepositories.length > 0,
        staleRepositories,
      },
    }
  }

  /**
   * 巡检回收 + 放行排队（host 每 60s）：
   * - 终态 / 归档 / 空闲 24h（keep 除外）→ 释放；
   * - provisioning 卡 15 分钟 → 判失败并拆掉已建资源；
   * - 独占资源持有者 30 分钟无活动且有人在排队 → user_action_required 提醒（去重）；
   * - 资源空出来了 → 按 FIFO 放行最早等待的票。
   */
  async scanEnv(options: { now?: number } = {}): Promise<{
    released: string[]
    failed: string[]
    promoted: string[]
    events: InboxEvent[]
    /** P1-6 孤儿进程对账结果（运行时不支持 listListeners 时为 undefined）。 */
    orphans?: import('../env/reconcile').ReconcileResult
  }> {
    const now = options.now ?? this.now()
    const out: { released: string[]; failed: string[]; promoted: string[]; events: InboxEvent[]; orphans?: import('../env/reconcile').ReconcileResult } = {
      released: [],
      failed: [],
      promoted: [],
      events: [],
    }
    if (!this.envRuntime) return out
    // 每次巡检都刷新真机注册表：设备连上就自动登记，即使当前还没有项目用真机。
    await this.refreshDevices(undefined, now)
    const { state } = await this.store.snapshot()
    // 修复历史陈旧状态：租约已经 active/released，但 waitReason 还留着 waiting_env。
    // failed 不能在这里清除，否则 worker 会立即重新申请并无限重复失败。
    const staleWaiting = state.tickets.filter(
      (t) => t.waitReason === 'waiting_env' && (!t.env || ['active', 'released'].includes(t.env.status)),
    )
    if (staleWaiting.length) {
      await this.store.update((state2) => {
        for (const t of staleWaiting) {
          const current = this.getTicket(state2, t.id)
          if (current.waitReason === 'waiting_env' && (!current.env || ['active', 'released'].includes(current.env.status))) {
            current.waitReason = undefined
            current.updatedAt = now
          }
        }
      })
    }
    const toRelease: string[] = []
    const toFail: string[] = []
    for (const t of state.tickets) {
      const lease = t.env
      if (!lease || lease.status === 'released' || lease.status === 'releasing' || lease.status === 'failed') continue
      const idle = now - (lease.lastActiveAt ?? lease.requestedAt)
      if (lease.status === 'provisioning' && now - lease.requestedAt > ENV_PROVISION_TIMEOUT_MS) {
        toFail.push(t.id)
        continue
      }
      const terminal = t.archived || isFinalStatus(t.status)
      if (!lease.keep && (terminal || idle > ENV_IDLE_RECLAIM_MS)) toRelease.push(t.id)
    }
    for (const id of toRelease) {
      const r = await this.releaseEnv(id, { actor: 'host', reason: terminalReason(state, id) })
      if (r.released) out.released.push(id)
    }
    for (const id of toFail) {
      await this.failStuckProvisioning(id)
      out.failed.push(id)
    }

    // 持有者无活动 + 有人排队 → 提醒（去重：同票已有未读的同类提醒就跳过）。
    const warns: { ticketId: string; number: number; detail: string }[] = []
    for (const resource of EXCLUSIVE_RESOURCES) {
      const holder = holderOf(state.tickets, resource)
      const waiters = waitingTickets(state.tickets, resource)
      if (!holder || waiters.length === 0) continue
      const lease = holder.env!
      const idle = now - (lease.lastActiveAt ?? lease.requestedAt)
      if (idle <= ENV_HOLDER_IDLE_WARN_MS) continue
      warns.push({
        ticketId: holder.id,
        number: holder.number,
        detail: `测试环境：${resourceLabel(resource)}被 #${holder.number} 占用，已 ${Math.round(idle / 60_000)} 分钟无活动，${waiters.length} 张票在排队（#${waiters.map((w) => w.ticket.number).join('、#')}）`,
      })
    }
    if (warns.length) {
      await this.store.update((state2) => {
        for (const w of warns) {
          const dup = (state2.inbox ?? []).some((e) => e.ticketId === w.ticketId && e.recipient === 'main' && (e.status ?? 'pending') === 'pending' && e.messageType === 'main.env_contention')
          if (dup) continue
          out.events.push(
            this.pushInbox(state2, { type: 'user_action_required', ticketId: w.ticketId, ticketNumber: w.number, actor: 'host', detail: w.detail }),
          )
        }
      })
    }

    // 放行：资源空了就把最早等待的票开通（acquireEnv 内部会重新判定）。
    const { state: fresh } = await this.store.snapshot()
    const waiting = fresh.tickets
      .filter((t) => t.env?.status === 'waiting')
      .sort((a, b) => (a.env?.requestedAt ?? 0) - (b.env?.requestedAt ?? 0) || a.number - b.number)
    for (const t of waiting) {
      const request = t.env?.request
      if (!request) continue
      const project = fresh.projects.find((p) => p.id === t.projectId)
      const template = this.envTemplateFor(t, project)
      // 没有 worktree 的模板命令无法开通；等 worktree 准备好后下次扫描再放行。
      if (envTemplateNeedsWorktree(template) && !t.worktree) continue
      if (this.blockedResources(fresh, t.id, request).length) continue
      try {
        const r = await this.acquireEnv(t.id, { device: request.device, online: request.online, actor: 'host' })
        if (!r.waiting) out.promoted.push(t.id)
      } catch (error) {
        console.error('[alflow-workbench] 放行排队测试环境失败：', error)
      }
    }
    // P1-6：同一巡检周期里对账端口池 LISTEN ↔ 租约，回收 cwd 在管理目录下的孤儿进程。
    out.orphans = await this.reconcileOrphanEnv({ now }).catch((error) => {
      console.error('[alflow-workbench] 端口对账失败：', error)
      return undefined
    })
    return out
  }

  /** provisioning 卡住：按租约里记的资源拆掉，再判失败。 */
  private async failStuckProvisioning(ticketId: string): Promise<void> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    const lease = ticket?.env
    if (!ticket || !lease || lease.status !== 'provisioning') return
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const template = this.envTemplateFor(ticket, project)
    const rt = this.envRuntime
    let steps: EnvStep[] = []
    if (rt) {
      const secrets = (this.secrets && project ? ((await this.secrets.get(project.id).catch(() => ({}))) ?? {}) : {}) as Record<string, string>
      const result = await teardownEnv({
        runtime: rt,
        root: this.root ?? '',
        ticketId,
        template,
        vars: project ? this.envVars(ticket, project) : {},
        worktreePath: ticket.worktree?.path,
        secrets,
        baseEnv: process.env,
        lease,
        device: this.resolveDeviceDef(template?.device),
      })
      steps = result.steps
    }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env
      if (!l) return
      l.status = 'failed'
      l.error = `开通超过 ${Math.round(ENV_PROVISION_TIMEOUT_MS / 60_000)} 分钟没有完成，已判失败并清理。`
      if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
      l.services = undefined
      l.db = undefined
      l.device = undefined
      l.online = undefined
      l.queue = undefined
      l.steps = [...(l.steps ?? []), ...steps].slice(-50)
      if (stepRequiresEnv(findStep(current.workflowSteps, current.status))) current.waitReason = 'waiting_env'
      current.updatedAt = this.now()
      this.pushActivity(state2, { ticketId, type: 'env', actor: 'host', text: `测试环境开通超时，已判失败：${l.error}` })
      this.reopenEnvFailed(state2, ticketId, l.error)
    })
  }

  private mergeContext(state: Store, ticketId: string): { ticket: Ticket; repoPath: string } {
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径。', 422, 'repo_not_set')
    if (!ticket.worktree) throw new ServiceError('任务还没有 worktree，先 prepareWorktree。', 422, 'no_worktree')
    return { ticket, repoPath: project.repoPath }
  }

  /** 任务涉及的仓库列表（主仓库 + 已建 worktree 的关联仓库），合并 / 提交按此逐个处理。 */
  private taskRepositories(state: Store, ticket: Ticket): Array<{
    id: string
    name: string
    primary?: boolean
    repoPath: string
    worktree: NonNullable<Ticket['worktree']>
    targetBranch: string
  }> {
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const out: Array<{ id: string; name: string; primary?: boolean; repoPath: string; worktree: NonNullable<Ticket['worktree']>; targetBranch: string }> = []
    if (project?.repoPath && ticket.worktree) {
      out.push({ id: 'primary', name: project.name, primary: true, repoPath: project.repoPath, worktree: ticket.worktree, targetBranch: mainBranchOf(project) })
    }
    for (const [id, worktree] of Object.entries(ticket.repositoryWorktrees ?? {})) {
      const binding = project?.repositories?.find((item) => item.id === id)
      if (!binding?.repoPath) continue
      out.push({
        id,
        name: binding.name,
        repoPath: binding.repoPath,
        worktree,
        targetBranch: binding.baseBranch ?? project?.baseBranch ?? 'main',
      })
    }
    return out
  }

  /**
   * 合并前置检查（只读，不动工作区）；P1-7 逐仓库返回。
   * #30：子任务一律拒绝（subtask_merge_via_parent）；父任务另返回子任务清单 children[]（状态 / 分支 / 是否已并入 / 是否已在主干 /
   * QA 结论 / worktree 脏 / 与父分支的 merge-tree 预演冲突），子任务未全部完成 → children_not_finished，
   * 集成冲突 / 待集成 → integration_conflict / integration_not_ready（节点门禁仍是 reasons 里的原有文案）。
   */
  async mergeCheck(
    ticketId: string,
  ): Promise<MergeCheckResult & { ticket: Ticket; repositories: RepositoryMergeCheck[]; children: MergeChildCheck[] }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    assertNotSubtaskForMerge(state, ticket)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const ticketReasons: string[] = []
    const currentStep = findStep(ticket.workflowSteps, ticket.status)
    if (ticket.status !== 'done' && !isMergeStep(currentStep)) {
      ticketReasons.unshift(`任务未进入合并节点或未完成（status=${ticket.status}），请在代码合并节点或 done 后合并。`)
    }
    if (ticket.mergedAt) ticketReasons.unshift('任务已经合并过。')
    if (!project?.repoPath) ticketReasons.unshift('项目还没有绑定仓库路径。')
    if (!ticket.worktree) ticketReasons.unshift('任务还没有 worktree。')
    const trunk = mainBranchOf(project)
    const repositories = this.taskRepositories(state, ticket)

    // #30 子任务清单：对未包含的子分支做 merge-tree 预演（子分支 vs 父分支），冲突文件列入该子任务条目并汇入 warnings。
    const children = unarchivedChildren(state.tickets, ticket.id)
    const integration = ticket.integration
    const childChecks: MergeChildCheck[] = []
    if (children.length) {
      const qaNodeId = orderedFromEntry(ticket).find((id) => isQaStep(findStep(ticket.workflowSteps, id)))
      const unfinished = children.filter((child) => !isFinalStatus(child.status))
      if (unfinished.length) {
        ticketReasons.push(`子任务未全部完成（${unfinished.map((child) => `#${child.number}`).join(' ')}），父任务不能合并；先完成或取消它们。`)
      }
      if (integration?.status === 'conflict' && integration.conflict) {
        const repositoryId = integration.conflict.repositoryId ?? 'primary'
        const repoSuffix = repositoryId === 'primary' ? '' : `（${repoDisplayName(project, repositoryId)}，收尾传 repositoryId=${repositoryId}）`
        ticketReasons.push(`集成冲突未解决：子任务 #${integration.conflict.number}${repoSuffix}（${integration.conflict.files.join(', ') || integration.conflict.branch}）${integration.conflict.aborted ? '；上次合并已中止、主干不变，宿主会重新集成并留置' : ''}`)
      }
      if (integration?.status === 'deferred') {
        ticketReasons.push(`子任务分支尚未并入父任务分支：${integration.deferredReason ?? '父任务 worktree 有未提交改动'}`)
      }
      for (const child of children) {
        const branch = child.worktree?.branch
        let contained = false
        let onMain = false
        let conflictFiles: string[] = []
        let worktreeDirty = false
        if (project?.repoPath && ticket.worktree?.path && branch) {
          const childHead = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).catch(() => '')
          if (childHead) {
            const parentHead = await runGit(ticket.worktree.path, ['rev-parse', 'HEAD']).catch(() => '')
            contained = !!parentHead
              && await runGit(project.repoPath, ['merge-base', '--is-ancestor', childHead, parentHead]).then(() => true).catch(() => false)
            onMain = await runGit(project.repoPath, ['merge-base', '--is-ancestor', childHead, `refs/heads/${trunk}`]).then(() => true).catch(() => false)
            if (!contained) conflictFiles = (await mergeTreeConflicts(project.repoPath, ticket.worktree.branch, branch)) ?? []
          }
          if (child.worktree?.path) {
            worktreeDirty = !!(await runGit(child.worktree.path, ['status', '--porcelain', '--untracked-files=no']).catch(() => ''))
          }
        }
        childChecks.push({
          ticketId: child.id,
          number: child.number,
          status: child.status,
          ...(branch ? { branch } : {}),
          contained,
          onMain,
          ...(qaNodeId && child.nodeSessions?.[qaNodeId]?.verdict ? { qaVerdict: child.nodeSessions[qaNodeId]!.verdict } : {}),
          worktreeDirty,
          conflictFiles,
          ...(integration?.status === 'conflict' && integration.conflict?.ticketId === child.id
            ? { conflictRepositoryId: integration.conflict.repositoryId ?? 'primary' }
            : {}),
        })
      }
    }

    if (!project?.repoPath || !ticket.worktree || !repositories.length) {
      return {
        ok: false,
        reasons: ticketReasons,
        warnings: [],
        targetBranch: trunk,
        diffStat: '',
        commits: [],
        conflictFiles: [],
        behind: 0,
        ahead: 0,
        targetUntracked: [],
        mergeTreeOid: undefined,
        ticket,
        repositories: [],
        children: childChecks,
      }
    }
    const needsAcceptance = ticket.workflowSteps.some(
      (s) => s.requiresAcceptedCommit || (s.approvalBy === 'user' && s.approvalKind !== 'release'),
    )
    if (needsAcceptance) {
      const acceptance = ticket.acceptance
      const preview = ticket.env?.status === 'active' ? ticket.env.preview : undefined
      // #42 C3：merge_check 的「预览 current」也逐仓库比较当前 HEAD（主仓 + 全部 repositoryWorktrees）。
      const heads = await this.repositoryHeads(ticket)
      const head = heads?.primary ?? ''
      const noPreviewDeclared = envTemplateIsNoPreview(this.envTemplateFor(ticket, project))
      if (acceptance?.decision !== 'accepted') ticketReasons.unshift('还没有用户验收通过记录，不能合并。')
      if (!noPreviewDeclared) {
        const stalePreviewRepos = preview ? staleRepositoryIds(preview.commits, heads, preview.commit) : []
        if (!preview || !head || stalePreviewRepos.length) {
          ticketReasons.unshift(
            `当前分支 HEAD 与已部署的验收预览不一致${stalePreviewRepos.length ? `（${stalePreviewRepos.join('、')}）` : ''}；代码有过新提交，必须重新测试并由用户确认。`,
          )
        }
      }
      if (acceptance && acceptance.commit !== head) {
        ticketReasons.unshift(`用户确认的是 ${acceptance.commit.slice(0, 12)}，当前分支 HEAD 是 ${head ? head.slice(0, 12) : '未知'}，确认已经过期。`)
      }
      if (acceptance?.commits && heads) {
        // C3：用户验收快照里的关联仓库 commit 也要与当前 HEAD 一致（主仓不变、关联仓前进也算过期）。
        const staleAcceptance = staleRepositoryIds(acceptance.commits, heads, acceptance.commit)
        if (staleAcceptance.length) {
          ticketReasons.unshift(`用户确认的仓库 commit 已过期（${staleAcceptance.join('、')}）；代码有过新提交，必须重新测试并由用户确认。`)
        }
      }
      // #74 审查整改：无预览票没有「当前预览运行」可比——残留的 active 旧预览 / artifactHash 不参与门禁（与 moveTicket 同口径）。
      if (!noPreviewDeclared && acceptance && preview && acceptance.runId !== preview.runId) {
        ticketReasons.unshift('用户确认的预览运行不是当前环境，请重新部署并确认。')
      }
      if (!noPreviewDeclared && acceptance?.artifactHash && preview?.artifactHash && acceptance.artifactHash !== preview.artifactHash) {
        ticketReasons.unshift('当前构建产物与用户确认的产物 hash 不一致。')
      }
      const ft = ticket.functionalTest
      // #30 §3.5：父任务的集成记录可替代功能测试记录（无 QA 节点的兜底流程）；有 QA 记录时仍以记录为准。
      // #74 审查整改：无预览票同样保留这个兜底，无预览时把当前 HEAD 当作绑定 commit。
      const integrationTestOk = integrationSatisfiesTest({
        ticket,
        children,
        previewCommit: noPreviewDeclared ? (head || undefined) : preview?.commit,
        head: head || undefined,
      })
      if (noPreviewDeclared) {
        // #42 A4/A5：无预览票凭 QA 的 functionalTest 绑定当前 HEAD 判定，不再要求 preview。
        const ftCurrent = !!ft && ft.verdict === 'pass' && ft.commit === head
          && (!ft.commits || (!!heads && commitsMatchHeads(ft.commits, heads)))
        if (!ftCurrent && !integrationTestOk) ticketReasons.unshift('当前 HEAD 没有对应的功能测试通过记录。')
      } else {
        const ftCurrent = !!ft && ft.verdict === 'pass' && !!preview && ft.runId === preview.runId
          && (ft.commits ? !!heads && commitsMatchHeads(ft.commits, heads) : ft.commit === preview.commit)
        if (!integrationTestOk && !ftCurrent) {
          ticketReasons.unshift('当前验收预览没有对应的功能测试通过记录。')
        }
      }
    }
    // 逐仓库预演：主仓库的 reasons 前置票级门禁；关联仓库只看自己的 git 状态。
    const perRepo: RepositoryMergeCheck[] = []
    for (const repo of repositories) {
      let result: MergeCheckResult
      try {
        result = await mergeCheck({
          repoPath: repo.repoPath,
          branch: repo.worktree.branch,
          worktreePath: repo.worktree.path,
          targetBranch: repo.targetBranch,
        })
      } catch (error) {
        throw error instanceof MergeError ? new ServiceError(error.message, error.status, error.code) : error
      }
      const reasons = [...(repo.primary ? ticketReasons : []), ...result.reasons]
      perRepo.push({ repositoryId: repo.id, name: repo.name, ...(repo.primary ? { primary: true } : {}), ...result, reasons, ok: reasons.length === 0 && result.warnings.length === 0 })
    }
    const primary = perRepo[0]!
    // #30：未包含子分支的预演冲突作为警告汇总到主仓库条目（有子任务非终态等硬原因仍在 reasons）。
    const childConflicts = childChecks.filter((child) => child.conflictFiles.length)
    if (childConflicts.length) {
      primary.warnings = [
        ...primary.warnings,
        ...childConflicts.map((child) => `子任务 #${child.number} 分支 ${child.branch} 并入父分支预演有冲突：${child.conflictFiles.join(', ')}`),
      ]
      primary.ok = primary.reasons.length === 0 && primary.warnings.length === 0
    }
    return {
      ...primary,
      reasons: primary.reasons,
      ok: perRepo.every((entry) => entry.ok),
      ticket,
      repositories: perRepo,
      children: childChecks,
    }
  }

  /**
   * 执行合并：必须 check.ok。成功记 mergedAt + 活动；冲突立即 abort，记 error 活动。
   * P1-7：逐仓库按顺序合并（主仓库优先），第 k 个失败即停止；前 k-1 个已合并的事实保留、逐仓库列出，不自动回滚。
   * #30 两阶段：先把尚未包含的子任务分支并入父分支（正常为空操作；冲突 → abort 本次、整体失败 integration_conflict，主干不变），
   * 再把父分支合入主干——一个合并提交、一个回滚点；返回 integration: { merged, skipped }。
   */
  async merge(
    ticketId: string,
    mode: 'no-ff' | 'squash' = 'no-ff',
    options: { force?: boolean; mainOverrideReason?: string } = {},
  ): Promise<MergeResult & { ticket: Ticket; repositories: RepositoryMergeOutcome[]; allMerged: boolean; partial?: true; integration?: { merged: TicketIntegration['merged']; skipped: TicketIntegration['skipped'] } }> {
    const mainOverrideReason = normalizeMainOverrideReason('main', options.mainOverrideReason)
    // #30 第一阶段：集成尚未包含的子任务分支（必须在 mergeCheck 之前，否则预演树会因父分支 HEAD 变化而不一致）。
    {
      const { state } = await this.store.snapshot()
      assertNotSubtaskForMerge(state, this.getTicket(state, ticketId))
      if (state.tickets.some((child) => child.parentId === ticketId && !child.archived)) {
        const integration = await this.integrateChildren(ticketId, { abortOnConflict: true })
        if (integration.status !== 'integrated') {
          throw new ServiceError(
            integration.status === 'conflict'
              ? integration.ticket.integration?.conflict?.aborted
                ? '子任务分支并入父任务分支存在未解决的集成冲突（上次合并已中止、主干不变），不能合并；宿主会重新集成并留置冲突，留置后在父任务 worktree 解决并用 alflow_commit_worktree(concludeMerge=true) 收尾。'
                : '子任务分支并入父任务分支存在未解决的集成冲突，不能合并；请先在父任务上解决（alflow_commit_worktree concludeMerge=true 收尾）。'
              : `子任务分支尚未并入父任务分支：${integration.ticket.integration?.deferredReason ?? '父任务 worktree 有未提交改动'}`,
            409,
            integration.status === 'conflict' ? 'integration_conflict' : 'integration_not_ready',
          )
        }
      }
    }
    const check = await this.mergeCheck(ticketId)
    if (mainOverrideReason) {
      const { state } = await this.store.snapshot()
      const ctx = this.mergeContext(state, ticketId)
      if (ctx.ticket.mergedAt) throw new ServiceError('任务已经合并过。', 409, 'already_merged')
    }
    if (check.reasons.length > 0 && !mainOverrideReason) {
      throw new ServiceError(`不能合并：${check.reasons.join('；')}`, 422, 'merge_precondition')
    }
    // 默认要求 check.ok（含 behind/预演冲突）；force=true 才允许带警告合并。
    if (!check.ok && !options.force && !mainOverrideReason) {
      const warnings = check.repositories.flatMap((entry) => entry.warnings.map((w) => `${entry.name}：${w}`))
      throw new ServiceError(`不能合并：${warnings.join('；')}（确认要带警告合并请传 force=true）`, 422, 'merge_warnings')
    }
    let result!: MergeResult
    let ticket!: Ticket
    const outcomes: RepositoryMergeOutcome[] = []
    await this.store.update(async (state) => {
      const ctx = this.mergeContext(state, ticketId)
      const repos = this.taskRepositories(state, ctx.ticket)
      let primaryResult: MergeResult | undefined
      for (const repo of repos) {
        let outcome: MergeResult
        try {
          outcome = await mergeBranch({
            repoPath: repo.repoPath,
            branch: repo.worktree.branch,
            targetBranch: repo.targetBranch,
            ticketNumber: ctx.ticket.number,
            mode,
            expectedTree: check.repositories.find((entry) => entry.repositoryId === repo.id)?.mergeTreeOid,
          })
        } catch (error) {
          if (error instanceof MergeError) throw new ServiceError(error.message, error.status, error.code)
          throw error
        }
        outcomes.push({
          repositoryId: repo.id,
          name: repo.name,
          ...(repo.primary ? { primary: true } : {}),
          merged: outcome.merged,
          targetBranch: outcome.targetBranch,
          backupRef: outcome.backupRef,
          conflictFiles: outcome.conflictFiles,
          pushed: outcome.pushed === true,
          ...(outcome.mergedCommit ? { mergedCommit: outcome.mergedCommit } : {}),
          summary: outcome.summary,
        })
        if (repo.primary) primaryResult = outcome
        if (outcome.merged) {
          const record = {
            mergedRev: outcome.mergedCommit ?? '',
            mergedAt: this.now(),
            pushed: outcome.pushed === true,
            ...(outcome.backupRef ? { backupRef: outcome.backupRef } : {}),
          }
          if (repo.primary) {
            // 主仓库继续写 mergedRev / mergedAt（兼容既有门禁与门禁校验）。
            ctx.ticket.mergedAt = record.mergedAt
            ctx.ticket.mergedRev = record.mergedRev
          } else {
            ctx.ticket.repositoryMerges ??= {}
            ctx.ticket.repositoryMerges[repo.id] = record
          }
          const override = overrideAudit(mainOverrideReason, check.reasons)
          this.pushActivity(state, {
            ticketId,
            type: 'merge',
            actor: 'host',
            text: `${repo.primary ? '' : `仓库 ${repo.name}：`}合并 ${repo.worktree.branch} → ${repo.targetBranch}${outcome.pushed ? ` 并推送 origin/${repo.targetBranch}` : ''}（${outcome.mode}），备份 ${outcome.backupRef}${override ? `；main 授权覆盖：${override.reason}（绕过：${override.bypassed.join('；') || '无'}）` : ''}`,
            ...(override ? { mainOverride: override } : {}),
          })
        } else {
          this.pushActivity(state, {
            ticketId,
            type: 'error',
            actor: 'host',
            text: `${repo.primary ? '' : `仓库 ${repo.name}：`}合并中止：${outcome.summary}${outcome.conflictFiles.length ? `；冲突文件：${outcome.conflictFiles.join(', ')}` : ''}`,
          })
          // 第 k 个仓库失败：停止，不继续合并后面的仓库，也不回滚前面已合并的（不可逆决策交给 main / 用户）。
          break
        }
      }
      result = primaryResult ?? {
        merged: false,
        mode,
        targetBranch: check.targetBranch,
        backupRef: outcomes.at(-1)?.backupRef ?? '',
        conflictFiles: outcomes.at(-1)?.conflictFiles ?? [],
        aborted: true,
        summary: '没有可合并的主仓库 worktree。',
      }
      ctx.ticket.updatedAt = this.now()
      ticket = ctx.ticket
    })
    // 审查 F10：顶层 merged 只代表主仓库；多仓库时调用方要看 allMerged / partial，别把「主仓库成功、子仓库失败」当成全部完成。
    const allMerged = outcomes.length > 0 && outcomes.every((outcome) => outcome.merged)
    const partial = !allMerged && outcomes.some((outcome) => outcome.merged)
    const integration = ticket.integration
    return {
      ...result,
      ticket,
      repositories: outcomes,
      allMerged,
      ...(partial ? { partial: true as const } : {}),
      ...(integration && (integration.merged.length || integration.skipped.length)
        ? { integration: { merged: integration.merged, skipped: integration.skipped } }
        : {}),
    }
  }

  /** 回滚到该票最近一次合并的备份 ref。 */
  async mergeAbort(ticketId: string): Promise<{ ticket: Ticket; summary: string; preAbortBackupRef?: string }> {
    let ticket!: Ticket
    let summary = ''
    let preAbortBackupRef: string | undefined
    {
      const { state } = await this.store.snapshot()
      assertNotSubtaskForMerge(state, this.getTicket(state, ticketId))
    }
    await this.store.update(async (state) => {
      const ctx = this.mergeContext(state, ticketId)
      const refs = (await import('node:child_process')).execFileSync
      const list = refs('git', ['for-each-ref', '--sort=-creatordate', '--count=1', '--format=%(refname)', `refs/alflow/pre-merge/t-${ctx.ticket.number}-*`], { cwd: ctx.repoPath, encoding: 'utf8' }).trim()
      if (!list) throw new ServiceError('没有找到该任务的合并备份 ref。', 404, 'no_backup_ref')
      // reset 前先备份当前 HEAD：合并后产生的提交不会因为回滚变成孤儿。
      preAbortBackupRef = `refs/alflow/pre-abort/t-${ctx.ticket.number}-${Date.now()}`
      refs('git', ['update-ref', preAbortBackupRef, 'HEAD'], { cwd: ctx.repoPath, encoding: 'utf8' })
      summary = await rollbackToRef(ctx.repoPath, list, { preResetBackupRef: preAbortBackupRef })
      ctx.ticket.mergedAt = undefined
      ctx.ticket.mergedRev = undefined
      this.pushActivity(state, { ticketId, type: 'merge', actor: 'host', text: `回滚：${summary}` })
      ctx.ticket.updatedAt = this.now()
      ticket = ctx.ticket
    })
    return { ticket, summary, ...(preAbortBackupRef ? { preAbortBackupRef } : {}) }
  }

  /**
   * 补录手工合并：agent 没走 alflow_merge、直接 git merge 时，把实际合入主干的 commit
   * 记录到票上。校验 commit 在主干上且包含任务分支 tip，防止把别的票的 commit 记到本票。
   * P1-7：repositoryId 指定关联仓库（缺省 primary，主仓库继续写 mergedRev / mergedAt）。
   * #30：子任务拒绝（subtask_merge_via_parent）；父任务还必须包含全部子任务分支（缺一条就拒绝 merge_missing_child_commit）。
   */
  async recordMerge(ticketId: string, commit: string, summary?: string, repositoryId = 'primary'): Promise<Ticket> {
    const rev = String(commit ?? '').trim()
    if (!rev) throw new ServiceError('补录合并必须提供实际合入主干的 commit。', 422, 'merge_rev_required')
    const repoId = repositoryId.trim() || 'primary'
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    assertNotSubtaskForMerge(state, ticket)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const binding = repoId === 'primary' ? undefined : project?.repositories?.find((item) => item.id === repoId)
    if (repoId !== 'primary' && !binding) throw new ServiceError(`项目没有登记仓库 ${repoId}。`, 404, 'repository_not_found')
    const repoPath = repoId === 'primary' ? project?.repoPath : binding!.repoPath
    if (!repoPath) throw new ServiceError(repoId === 'primary' ? '项目还没有绑定仓库路径。' : `仓库 ${repoId} 还没有绑定本机路径。`, 422, 'repo_not_set')
    const worktree = repoId === 'primary' ? ticket.worktree : ticket.repositoryWorktrees?.[repoId]
    if (!worktree?.branch) {
      throw new ServiceError(repoId === 'primary'
        ? '补录合并需要任务分支（worktree.branch）；没有分支的票请走正常合并节点。'
        : `补录合并需要仓库 ${repoId} 的任务分支；先 alflow_prepare_worktree。`, 422, 'merge_branch_missing')
    }
    const trunk = repoId === 'primary' ? mainBranchOf(project) : (binding!.baseBranch ?? project?.baseBranch ?? 'main')
    const onMain = await checkCommitOnMain({ repoPath, commit: rev, mainBranch: trunk, fetchRemote: true })
    if (!onMain.ok) {
      throw new ServiceError(`补录合并失败：${onMain.reason}`, 422, 'merge_not_on_main')
    }
    const resolved = onMain.resolvedCommit ?? rev
    const branchHead = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${worktree.branch}`]).catch(() => undefined)
    if (branchHead) {
      const contains = await runGit(repoPath, ['merge-base', '--is-ancestor', branchHead, resolved])
        .then(() => true)
        .catch(() => false)
      if (!contains) {
        throw new ServiceError(
          `补录合并失败：${resolved.slice(0, 12)} 不包含任务分支 ${worktree.branch}（${branchHead.slice(0, 12)}）的提交。`,
          422,
          'merge_missing_ticket_commit',
        )
      }
    }
    // #30：父任务的合并 commit 必须包含全部未归档子任务分支（子任务分支先并入父分支，再一起进主干）。
    for (const child of unarchivedChildren(state.tickets, ticketId)) {
      const childWorktree = repoId === 'primary' ? child.worktree : child.repositoryWorktrees?.[repoId]
      if (!childWorktree?.branch) continue
      const childHead = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${childWorktree.branch}`]).catch(() => undefined)
      if (!childHead) continue
      const containsChild = await runGit(repoPath, ['merge-base', '--is-ancestor', childHead, resolved])
        .then(() => true)
        .catch(() => false)
      if (!containsChild) {
        throw new ServiceError(
          `补录合并失败：${resolved.slice(0, 12)} 不包含子任务 #${child.number} 分支 ${childWorktree.branch}（${childHead.slice(0, 12)}）；父任务合并必须带上全部子任务分支。`,
          422,
          'merge_missing_child_commit',
        )
      }
    }
    let ticketOut!: Ticket
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const at = this.now()
      if (repoId === 'primary') {
        current.mergedAt = at
        current.mergedRev = resolved
      } else {
        current.repositoryMerges ??= {}
        // 审查 F3：手工补录没有备份 ref，不写空串（sanitizer 会丢弃含空 backupRef 的整条记录，重载即丢）。
        current.repositoryMerges[repoId] = { mergedRev: resolved, mergedAt: at, pushed: true }
      }
      current.updatedAt = at
      this.pushActivity(state2, {
        ticketId,
        type: 'merge',
        actor: 'main',
        text: `补录合并记录${repoId === 'primary' ? '' : `（仓库 ${binding!.name}）`}：commit ${resolved.slice(0, 12)}${summary ? `；${summary}` : ''}`,
      })
      ticketOut = current
    })
    return ticketOut
  }

  /**
   * 派发：当前会话成为该票的编排会话，为节点开新一轮，返回给子代理的 TaskEnvelope。
   * 真实 host 用返回的稳定 agentName 直接 startActivation，避免 main 再二次派发。
   */
  async dispatch(input: {
    ticketId: string
    nodeId: string
    orchestratorSessionId?: string
    actor?: string
    extraBrief?: string
    /** 本次派发由 Agent 显式选择的执行模式；不传则沿用任务当前模式。 */
    execMode?: ExecMode
    /** execMode=goal 时由 Agent 写的目标。 */
    execObjective?: string
    force?: boolean
    reuseChild?: boolean
    /** 宿主派发崩溃重试：复用尚未绑定 child 的同一逻辑轮次。 */
    recoverUnbound?: boolean
  }): Promise<{
    ticket: Ticket
    task: import('./types').TaskEnvelope
    agentName: string
    /** 给 subagent 工具原样使用的 persona / prompt（D10：角色说明开头 + 任务）。 */
    launch: LaunchSpec
    /** 复用/新开建议：最终由 main 决定。 */
    reuseHint?: {
      action: 'reuse' | 'fresh'
      reason: string
      briefChanged: boolean
      previousSessionId?: string
      previousRound?: number
      roundBrief?: string
    }
  }> {
    if (input.execMode !== undefined && !['default', 'plan', 'goal'].includes(input.execMode)) {
      throw new ServiceError('execMode 只能是 default / plan / goal。', 422, 'invalid_mode')
    }
    if (input.execObjective?.trim() && input.execMode !== 'goal') {
      throw new ServiceError('goalObjective 只能和 execMode=goal 一起使用。', 422, 'goal_objective_requires_goal')
    }
    let ticket!: Ticket
    let task!: import('./types').TaskEnvelope
    let launch!: LaunchSpec
    let agentName = ''
    let reuseHint: {
      action: 'reuse' | 'fresh'
      reason: string
      briefChanged: boolean
      previousSessionId?: string
      previousRound?: number
      roundBrief?: string
    } | undefined
    // P1-5：force 重开一轮时上一轮被取代；事务外中断其子代理。
    const supersededToInterrupt: Array<{ sessionId: string; nodeId: string; round: number }> = []
    if (this.root && this.diskProbe) {
      const free = await this.diskProbe(this.root).catch(() => undefined)
      if (free !== undefined && free < MIN_FREE_BYTES) {
        throw new ServiceError(
          `磁盘可用空间不足（${formatBytes(free)}，低于 ${formatBytes(MIN_FREE_BYTES)}）；先清理 worktree / 构建产物再派发。`,
          507,
          'disk_low',
        )
      }
    }
    await this.store.update(async (state) => {
      const current = this.getTicket(state, input.ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能派发。', 422, 'ticket_archived')
      if (isFinalStatus(current.status)) throw new ServiceError('任务已处于终态，不能派发。', 422, 'final_status')
      // #80 限流熔断解除：main 显式 force 重派视同解除熔断（回到 blockedFrom、清零连续 429 计数）。
      if (input.force === true) this.liftRateLimitCircuitInState(state, current, input.nodeId, input.actor ?? 'main')
      if (current.worktree?.setupFailed) {
        throw new ServiceError('环境初始化失败，不能派发；修复 setupCommands 后重新「准备环境」。', 422, 'setup_failed')
      }
      const step = findStep(current.workflowSteps, input.nodeId)
      if (!step) throw new ServiceError(`节点不存在：${input.nodeId}`, 404, 'node_not_found')
      const brief = ensureTaskBrief(current)
      if (step.requiredRoles?.length && step.assigneeRole && !step.requiredRoles.includes(step.assigneeRole)) {
        throw new ServiceError(
          `节点 ${input.nodeId} 的负责角色 ${step.assigneeRole} 不在 requiredRoles（${step.requiredRoles.join('、')}）内。`,
          422,
          'node_role_mismatch',
        )
      }
      if ((step.critical || step.independent) && !step.assigneeRole && !step.requiredRoles?.length) {
        throw new ServiceError(`关键/独立节点 ${input.nodeId} 没有指定执行角色。`, 422, 'node_role_missing')
      }
      const previous = current.nodeSessions?.[input.nodeId]
      const reuseUnboundRound = input.recoverUnbound === true
        && !!previous
        && !previous.finishedAt
        && !previous.interruptedAt
        && !previous.supersededAt
        && !previous.sessionId
      // store 的嵌套对象是“按路径读 live state”的代理；归档后同一个引用会指向新轮次。
      // 先拍一份纯数据快照，后面的 briefChanged / roundBrief / reuseHint 都用快照。
      const previousSnapshot: NodeSessionRef | undefined = previous
        ? {
            agentName: previous.agentName,
            sessionId: previous.sessionId,
            startedAt: previous.startedAt,
            finishedAt: previous.finishedAt,
            round: previous.round,
            state: previous.state,
            summary: previous.summary,
            verdict: previous.verdict,
            briefRevision: previous.briefRevision,
          }
        : undefined
      // M31：host 已把上一轮标成 interruptedAt 时，自动续跑 / 人工正常派发都不需要 force；
      // 新轮次没有 interruptedAt，main 误调第二次仍会命中 node_already_running（天然防并发）。
      if (previous && !previous.finishedAt && !previous.interruptedAt && !input.force) {
        throw new ServiceError(
          `节点 ${input.nodeId} 已有子代理在跑（${previous.agentName}${previous.sessionId ? `，会话 ${shortSessionId(previous.sessionId)}` : ''}）；要补充要求用 alflow_send_message，确实要重开一轮再传 force=true。`,
          409,
          'node_already_running',
        )
      }
      // #112 R2：显式派发成功（不依赖是否走宿主队列）→ 关闭同票同节点存活 held 项，并恢复自动派发。
      for (const item of state.obligations ?? []) {
        if (item.ticketId !== current.id || item.nodeId !== input.nodeId) continue
        if ((item.kind !== 'held' && !item.dedupeKey.startsWith('held:')) || !isActiveObligation(item)) continue
        const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
        state.obligations![state.obligations!.indexOf(item)] = {
          ...rest,
          state: 'done',
          closedReason: 'released_by_main',
          completedAt: this.now(),
          updatedAt: this.now(),
        }
      }
      if (current.autoDispatch === false) delete current.autoDispatch
      // 兼容旧版保存的自动推断结果：只清理，不继续驱动新轮次。
      const legacyMode = current as Ticket & { execModeAuto?: boolean }
      if (legacyMode.execModeAuto !== undefined) {
        if (legacyMode.execModeAuto === true) {
          delete current.execMode
          delete current.execObjective
          delete current.modeApplied
        }
        delete legacyMode.execModeAuto
      }
      // 模式是 Agent 的显式选择；系统不根据节点标题、名称、action 或角色猜测。
      if (input.execMode !== undefined) {
        if (input.execMode === 'default') delete current.execMode
        else current.execMode = input.execMode
        const objective = input.execMode === 'goal'
          ? (input.execObjective?.trim() || (current.execMode === 'goal' ? current.execObjective : ''))?.slice(0, 2_000) || ''
          : ''
        if (input.execMode === 'goal' && !objective) {
          throw new ServiceError('goal 模式必须由 main 明确填写目标。', 422, 'goal_objective_required')
        }
        if (objective) current.execObjective = objective
        else delete current.execObjective
        delete current.modeApplied
        this.pushActivity(state, {
          ticketId: current.id,
          type: 'mode',
          actor: input.actor ?? 'main',
          text: `执行模式：${MODE_LABEL[input.execMode]}${objective ? `；目标：${objective}` : ''}`,
        })
      }
      // PTC 下工具拿不到 exec.agent，编排会话默认就是项目的 main 会话。
      const project0 = state.projects.find((p) => p.id === current.projectId)
      // 中-1（代码审查 r6）：orchestratorSessionId 是调用方传入的候选，不是事实。只有它属于本票项目
      // （项目 main，或绑本项目未归档票的编排会话）才接受；否则丢弃，回落既有绑定 / 项目 main。
      // 别的项目 main / 绑票会话（含归档项目）不能用 dispatch 改写 ticket.sessionId。
      const orchestratorSessionId = input.orchestratorSessionId
        && this.callerBelongsToProjectInState(state, current.projectId, input.orchestratorSessionId)
        ? input.orchestratorSessionId
        : undefined
      current.sessionId = orchestratorSessionId || current.sessionId || project0?.mainSessionId
      current.nodeSessions ??= {}
      current.waitReason = undefined
      // main 已派发目标节点：清掉“等待派发”标记，任务回到运行中。
      if (current.autoAdvance?.toNodeId === input.nodeId) delete current.autoAdvance
      const prev = current.nodeSessions[input.nodeId]
      // 同一节点再次派发：上一轮挪进 nodeHistory，详情里每一轮的输出都还能看。
      if (prev) {
        if (reuseUnboundRound) {
          // 第一次只是生成了稳定 agentName 并在 startActivation 前崩溃。继续使用
          // 同一轮次和同名 child；平台会对同名启动做目录级去重。
        } else {
          if (!prev.finishedAt && !prev.interruptedAt) {
            markRoundSuperseded(prev, this.now())
            if (prev.sessionId) supersededToInterrupt.push({ sessionId: prev.sessionId, nodeId: input.nodeId, round: prev.round })
          } else if (!prev.state) {
            prev.state = prev.finishedAt ? 'settled' : 'interrupted'
          }
          archiveRound(current, input.nodeId, prev)
        }
      }
      const round = reuseUnboundRound ? prev!.round : (prev?.round ?? 0) + 1
      agentName = reuseUnboundRound ? prev!.agentName : `t-${current.number}-${input.nodeId}-${round}`
      // M31：新轮次继承上一轮的中断链计数（status=done），第二次再死就不会无限自动续跑。
      const inheritedResume = prev?.autoResume ? { ...prev.autoResume, status: 'done' as const } : undefined
      const briefChanged = previousSnapshot?.briefRevision !== undefined && previousSnapshot.briefRevision !== brief.revision
      current.nodeSessions[input.nodeId] = {
        agentName,
        sessionId: '',
        startedAt: reuseUnboundRound ? prev!.startedAt : this.now(),
        round,
        state: 'running',
        briefRevision: brief.revision,
        ...(briefChanged ? { briefChanged: true } : {}),
        ...(inheritedResume ? { autoResume: inheritedResume } : {}),
      }
      current.executionState = 'running'
      current.updatedAt = this.now()

      const project = project0
      const upstream = Object.entries(current.nodeSessions)
        .filter(([id, ref]) => id !== input.nodeId && ref.finishedAt && ref.sessionId && !ref.supersededAt)
        .map(([id, ref]) => ({ nodeId: id, summary: ref.summary ?? '' }))
      // 优先从最新流程模板取该节点最新配置的 assigneeRole，确保模板刚改的角色在旧票上也能立刻生效。
      const liveWf = state.workflows.find((w) => w.templateId === current.workflowId)
      const liveStep = liveWf ? findStep(liveWf.steps, input.nodeId) : undefined
      const effectiveRoleId = liveStep?.assigneeRole || step.assigneeRole
      if (liveStep?.assigneeRole && step.assigneeRole !== liveStep.assigneeRole) {
        step.assigneeRole = liveStep.assigneeRole
        if (current.status === input.nodeId) current.assigneeRole = liveStep.assigneeRole
      }
      const role = effectiveRoleId && this.roles ? await this.roles.get(effectiveRoleId) : undefined
      const roundBrief = roundBriefOf(current, input.nodeId, previousSnapshot)
      const newChildDefault = role?.newChildDefault ?? false
      const previousSessionId = previousSnapshot?.sessionId
      const reuseAction: 'reuse' | 'fresh' =
        input.reuseChild === true
          ? 'reuse'
          : input.reuseChild === false
            ? 'fresh'
            : previousSessionId && !newChildDefault
              ? 'reuse'
              : 'fresh'
      reuseHint = {
        action: reuseAction,
        reason: !previousSessionId
          ? '没有可复用的上一轮子代理，建议新开'
          : reuseAction === 'reuse'
            ? '同任务同角色同节点，上一轮子代理可续，建议复用'
            : newChildDefault
              ? '角色默认新开子代理'
              : '建议新开',
        briefChanged,
        ...(previousSessionId ? { previousSessionId } : {}),
        ...(previousSnapshot?.round ? { previousRound: previousSnapshot.round } : {}),
        ...(roundBrief ? { roundBrief } : {}),
      }
      const secrets = this.root && this.secrets ? ((await this.secrets.get(current.projectId).catch(() => ({}))) ?? {}) : {}
      const envKeys = Object.keys(
        partitionHostOnlySecrets(secrets, state.settings?.syncEnabled === true).agent,
      ).sort()
      const cache = this.root ? join(this.root, 'cache', current.projectId) : undefined
      const primaryBaseCommit = current.worktree?.baseCommit
      const repositories = [
        ...(project?.repoPath || current.worktree?.path
          ? [{
              id: 'primary',
              name: project?.name ?? current.projectId,
              primary: true,
              ...(project?.repoPath ? { repoPath: project.repoPath } : {}),
              ...(current.worktree?.path ? { worktreePath: current.worktree.path } : {}),
              ...(current.worktree?.branch ? { branch: current.worktree.branch } : {}),
              ...(current.worktree?.base ? { base: current.worktree.base } : {}),
              ...(primaryBaseCommit ? { baseCommit: primaryBaseCommit } : {}),
            }]
          : []),
        ...Object.entries(current.repositoryWorktrees ?? {}).map(([id, worktree]) => {
          const binding = project?.repositories?.find((item) => item.id === id)
          return {
            id,
            name: binding?.name ?? id,
            ...(binding?.repoPath ? { repoPath: binding.repoPath } : {}),
            ...(worktree.path ? { worktreePath: worktree.path } : {}),
            ...(worktree.branch ? { branch: worktree.branch } : {}),
            ...(worktree.base ? { base: worktree.base } : {}),
            ...(worktree.baseCommit ? { baseCommit: worktree.baseCommit } : {}),
          }
        }),
      ]
      // M13：把测试环境租约摘要交给子代理（不含任何 secret 值）。
      const lease = current.env
      const envSummary =
        lease?.status === 'active'
          ? {
              ...(lease.services?.length ? { services: lease.services } : {}),
              ...(lease.db ? { db: lease.db } : {}),
              ...(lease.device ? { device: lease.device } : {}),
              ...(lease.online ? { online: { name: lease.online.name, ...(lease.online.baseUrl ? { baseUrl: lease.online.baseUrl } : {}) } } : {}),
              ...(lease.preview ? { preview: lease.preview } : {}),
              ...(current.worktree?.path ? { worktree: current.worktree.path } : {}),
            }
          : undefined
      this.touchEnv(current)
      task = {
        ticketId: current.id,
        nodeId: input.nodeId,
        role: step.assigneeRole,
        objective: [step.action, step.description].filter(Boolean).join('；') || `完成节点 ${stepIdOf(step)}`,
        context: {
          ticket: { number: current.number, title: current.title, description: current.description },
          brief: plain(brief),
          previousRounds: plain(previousRoundsOf(current, input.nodeId)),
          openQuestions: plain((current.openQuestions ?? []).filter((q) => !q.resolvedAt)),
          recentFeedback: plain(current.feedbackLog ?? []),
          decisionLog: plain(current.decisionLog ?? []),
          upstreamSessions: plain(
            Object.entries(current.nodeSessions)
              .filter(([id, ref]) => id !== input.nodeId && ref.finishedAt && ref.sessionId && !ref.supersededAt)
              .map(([id, ref]) => ({ nodeId: id, round: ref.round, sessionId: ref.sessionId })),
          ),
          toolHints: TOOL_HINTS,
          relatedTasks: plain([
            ...(current.parentId
              ? (() => {
                  const parent = state.tickets.find((t) => t.id === current.parentId)
                  return parent
                    ? [{ id: parent.id, number: parent.number, title: parent.title, status: parent.status, relation: 'parent' as const }]
                    : []
                })()
              : []),
            ...state.tickets
              .filter((t) => t.parentId === current.id)
              .map((t) => ({ id: t.id, number: t.number, title: t.title, status: t.status, relation: 'child' as const })),
          ]),
          roundBrief,
          upstream,
          ...(role ? { rolePrompt: role.systemPrompt, role: { id: role.role, label: role.label } } : {}),
          ...(role?.model ? { role: { id: role.role, label: role.label, model: role.model } } : {}),
          ...(step.agentPrompt?.trim() ? { nodePrompt: step.agentPrompt.trim() } : {}),
          ...(step.critical ? { critical: true } : {}),
          ...(step.independent ? { independent: true } : {}),
          ...(step.evidence ? { evidence: step.evidence } : {}),
          ...(envKeys.length ? { envKeys, envFile: '.env' } : {}),
          ...(cache ? { sharedCache: cache } : {}),
          ...(repositories.length ? { repositories } : {}),
          ...(envSummary && Object.keys(envSummary).length ? { env: envSummary } : {}),
        },
        constraints: step.constraints ?? [],
        acceptance: outgoingEdges(input.nodeId, current.workflowEdges).map((e) => `${e.label ?? e.to}：${e.rules ?? ''}`.trim()),
        outputContract: { dir: current.worktree?.path ?? project?.repoPath, summaryMax: 2000 },
      }
      launch = buildLaunch(task)
      // P2-12：基线滞后（本地落后 origin N 个提交）或基线只能取本地（无 origin / 拉取失败）时提示子代理先向 main 报告，别在旧代码上开工。
      const behind = current.worktree?.baseBehind ?? 0
      const staleBaseNote = current.worktree && (behind > 0 || (current.worktree.baseSource === 'local' && !!current.worktree.syncWarning))
        ? `\n\n# 基线提示\n\n${behind > 0 ? `本地 ${current.worktree.base} 落后 origin ${behind} 个提交` : `任务 worktree 只能基于本地分支创建（${current.worktree.syncWarning}）`}。先 alflow_notify_user 向 main 报告，再按 main 的决定继续。`
        : ''
      const extra = input.extraBrief?.trim()
      if (extra || staleBaseNote) {
        launch = { ...launch, prompt: `${launch.prompt}${staleBaseNote}${extra ? `\n\n# 补充说明（main）\n\n${extra.slice(0, 8000)}` : ''}` }
      }
      const envTemplate = this.envTemplateFor(current, project)
      const envNeedsWorktree = envTemplateNeedsWorktree(envTemplate)
      const envSkippedNoWorktree = !!envTemplate && envNeedsWorktree && !current.worktree
      // #42 A2：有效模板没有任何可申请资源时就是「本票声明无验收预览」——不自动部署预览、不申请环境。
      const noPreviewDeclared = envTemplateIsNoPreview(envTemplate)
      // P0-2：只有 requiresPreview（验收预览）/ requiresEnv（普通测试环境）的节点才自动申请环境；
      // 其它节点不再占用端口，子代理需要时自己调 alflow_acquire_env。
      const envRequestedHere = !!envTemplate && (step.requiresPreview === true || step.requiresEnv === true)
      if (envRequestedHere && !envSummary) {
        launch = {
          ...launch,
          prompt: `${launch.prompt}\n\n${
            envSkippedNoWorktree
              ? '项目配了测试环境模板，但任务还没有 worktree，本次不自动分配测试环境；不要等待环境，也不要自己另起服务。'
              : noPreviewDeclared && step.requiresPreview === true
                ? '本票声明无验收预览，请做替代验证并用 evidence.kind=alternative 回写（alflow_record_node_result）；不要等待或申请测试环境。'
                : '测试环境正在按项目模板自动分配；需要时用 alflow_env_status 查询，拿到后直接用，不要重复申请。'
          }`,
        }
        if (envSkippedNoWorktree) {
          this.pushActivity(state, {
            ticketId: current.id,
            type: 'env',
            actor: input.actor ?? 'main',
            text: '测试环境未自动分配：任务还没有 worktree，先 alflow_prepare_worktree。',
          })
        }
      }
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'dispatch',
        to: input.nodeId,
        actor: input.actor ?? 'main',
        text: `派发节点 ${stepIdOf(step)} 第 ${round} 轮（${agentName}）`,
      })
      ticket = current
    })
    await this.interruptSupersededSessions(supersededToInterrupt, ticket.id)
    // 测试环境自动分配（用户决策）：功能测试节点直接准备“当前分支 commit”的验收预览；
    // requiresEnv 节点沿用普通测试环境；其它节点不自动占用端口（P0-2）。
    // 预览部署不再占用独立工作流节点，但必须发生在 QA 子代理开始前。
    if (this.envRuntime) {
      const { state } = await this.store.snapshot()
      const project = state.projects.find((p) => p.id === ticket.projectId)
      const envTemplate = this.envTemplateFor(ticket, project)
      const targetStep = ticket.workflowSteps.find((s) => stepIdOf(s) === input.nodeId)
      const noPreviewDeclared = envTemplateIsNoPreview(envTemplate)
      const canAutoAcquire =
        !!envTemplate && (!envTemplateNeedsWorktree(envTemplate) || !!ticket.worktree)
      if (canAutoAcquire && targetStep?.requiresPreview === true && noPreviewDeclared) {
        // #42 A2：声明无预览的票不 deployPreview、不申请环境、不写失败预览记录。
        // 派发时已有 active 环境摘要（envSummary 存在）才会走到这里补提示；没有摘要时上面已写入。
        if (ticket.env?.status === 'active') {
          launch = {
            ...launch,
            prompt: `${launch.prompt}\n\n# 无验收预览（任务级声明）\n\n本票声明无验收预览，请做替代验证并用 evidence.kind=alternative 回写（alflow_record_node_result）。`,
          }
        }
      } else if (canAutoAcquire && targetStep?.requiresPreview === true) {
        const failureTail =
          "用 alflow_env_status 查看原因；没有当前 HEAD 的验收预览时，只能在真实跑过替代验证后用 alflow_record_node_result(evidence.kind='alternative') 回写并写明依据。"
        try {
          const preview = await this.deployPreview(ticket.id, { actor: 'host' })
          // #9 D6：deployPreview 构建失败时不抛错，只返回 run.status='failed'。旧实现不看返回值，
          // 一律写「已自动准备…独立验收环境」，QA 子代理会按已就绪去验收。改为按 run.status 选文案。
          const runStatus = preview.run?.status
          if (runStatus === 'failed') {
            launch = {
              ...launch,
              prompt: `${launch.prompt}\n\n# 验收预览未就绪\n\n工作台尝试自动部署失败：${preview.run?.error ?? '预览构建失败'}。${failureTail}`,
            }
          } else if (preview.waiting || runStatus === 'waiting' || runStatus === 'provisioning') {
            launch = {
              ...launch,
              prompt: `${launch.prompt}\n\n# 验收预览排队中\n\n工作台已为当前分支 HEAD 申请独立验收环境，仍在排队 / 开通中；不要另起服务。需要查看入口、commit 或失败原因时调用 alflow_env_status。`,
            }
          } else {
            launch = {
              ...launch,
              prompt: `${launch.prompt}\n\n# 验收预览\n\n工作台已自动准备当前分支 HEAD 的独立验收环境；不要另起服务。需要查看入口、commit 或失败原因时调用 alflow_env_status。`,
            }
          }
        } catch (error) {
          console.error('[alflow-workbench] 验收预览自动部署失败：', error instanceof Error ? error.message : error)
          launch = {
            ...launch,
            prompt: `${launch.prompt}\n\n# 验收预览未就绪\n\n工作台尝试自动部署失败：${
              error instanceof Error ? error.message : String(error)
            }。${failureTail}`,
          }
        }
      } else if (canAutoAcquire && !noPreviewDeclared && targetStep?.requiresEnv === true
        && (!ticket.env || ticket.env.status === 'released' || ticket.env.status === 'failed')) {
        void this.acquireEnv(ticket.id, { actor: 'host' }).catch((error) =>
          console.error('[alflow-workbench] 测试环境自动分配失败：', error instanceof Error ? error.message : error),
        )
      }
    }
    return { ticket, task, agentName, launch, ...(reuseHint ? { reuseHint } : {}) }
  }

  /** 模型拿到子代理 id 后回填，供回放 / 追问 / 中断使用。 */
  async bindNodeChild(ticketId: string, nodeId: string, childSessionId: string): Promise<Ticket> {
    if (!childSessionId) throw new ServiceError('childSessionId 不能为空。')
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const ref = current.nodeSessions?.[nodeId]
      if (!ref) throw new ServiceError(`节点 ${nodeId} 还没有派发记录。`, 404, 'node_not_dispatched')
      if (isShortAgentName(childSessionId)) {
        // 安全网：工具层应该先解析成真实 sessionId；这里绝不把短名当 sessionId 落盘。
        ref.sessionId = ''
        ref.bindPending = true
        current.updatedAt = this.now()
        ticket = current
        return
      }
      ref.sessionId = childSessionId
      delete ref.bindPending
      // 绑定成功证明新子代理已经真实启动。旧失败轮次可能留下 waiting_human，
      // 若不清掉，运行中的任务会被状态条误报成「等待用户」。绑定是派发恢复的
      // 唯一成功落点，在这里原子恢复执行态，不能依赖稍后的模式应用覆盖时序。
      delete current.waitReason
      current.executionState = 'running'
      resolveBindingInbox(state, ticketId, nodeId, ref.round)
      resolveDispatchFailureInbox(state, ticketId, nodeId)
      // A successful bind settles every overlapping dispatch/recovery intent for
      // this exact ticket+node. Older pending rows must not wake later as if the
      // child had never started.
      for (const item of state.obligations ?? []) {
        if (item.ticketId !== ticketId || item.nodeId !== nodeId || item.state === 'done') continue
        if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
        delete item.leasedBy
        delete item.leaseUntil
        item.state = 'done'
        item.completedAt = this.now()
        item.updatedAt = this.now()
      }
      const reusedRound = [...(current.nodeHistory ?? [])]
        .reverse()
        .find((h) => h.nodeId === nodeId && h.sessionId === childSessionId)
      if (reusedRound) {
        ref.reused = true
        ref.reusedFromSessionId = childSessionId
        ref.reusedFromRound = reusedRound.round
      }
      current.updatedAt = this.now()
      ticket = current
    })
    return ticket
  }

  /**
   * P1-5：调用方会话若绑定在一张票的已取代轮次上，拒绝它继续留言 / 回写 / 提交（错误码 round_superseded）。
   * main 会话与未绑定会话不受影响。返回该会话当前绑定的（票, 节点, 轮次）供工具层做归属判断。
   */
  async sessionRoundBinding(sessionId: string | undefined): Promise<
    | { ticketId: string; nodeId: string; round: number; superseded: boolean; agentName: string }
    | undefined
  > {
    if (!sessionId) return undefined
    const { state } = await this.store.snapshot()
    return this.sessionRoundBindingInState(state, sessionId)
  }

  /** sessionRoundBinding 的同步版本：在 store.update 内使用；工具层同一次快照内判定当前节点子会话时也用它。 */
  sessionRoundBindingInState(
    state: Store,
    sessionId: string | undefined,
  ): { ticketId: string; nodeId: string; round: number; superseded: boolean; agentName: string } | undefined {
    if (!sessionId) return undefined
    for (const ticket of state.tickets) {
      if (ticket.archived) continue
      for (const [nodeId, ref] of Object.entries(ticket.nodeSessions ?? {})) {
        if (ref.sessionId !== sessionId) continue
        return { ticketId: ticket.id, nodeId, round: ref.round, superseded: !!ref.supersededAt, agentName: ref.agentName }
      }
    }
    // 审查 F2：force 重派 / 新一轮派发会把旧轮次归档进 nodeHistory，旧会话在 nodeSessions 里就查不到了。
    // 归档轮次的会话同样视为「已被取代」——不能让它被当成未绑定会话放行，更不能以 main 身份结算新轮次。
    // 先查完所有票的 nodeSessions 再查历史：复用同一子代理开新一轮时，它绑定的是当前轮次，不能误判。
    for (const ticket of state.tickets) {
      if (ticket.archived) continue
      for (const round of ticket.nodeHistory ?? []) {
        if (round.sessionId !== sessionId) continue
        return { ticketId: ticket.id, nodeId: round.nodeId, round: round.round, superseded: true, agentName: round.agentName }
      }
    }
    return undefined
  }

  /**
   * #40 F0：record_* 返回 record_actor_unbound 时留证。不改权限模型与错误码，只把「谁被拒、
   * 调用方 id 从哪解析出来、目标轮次绑的是谁」写进活动流，便于定位错绑还是解析失败。
   * 只记 id 前 8 位；同一轮同一（调用方前缀, 解析来源, 绑定前缀）只记一次。
   */
  async recordUnboundDenial(
    ticketId: string,
    nodeId: string,
    input: { round?: number; callerPrefix: string; callerSource: string; boundPrefix: string; hasBound: boolean; boundPending: boolean },
  ): Promise<{ activity?: Activity; deduped: boolean }> {
    const text =
      `回写被拒（record_actor_unbound）：调用方会话 ${input.callerPrefix}（解析来源 ${input.callerSource}）` +
      `不是节点「${nodeId}」第 ${input.round ?? '?'} 轮绑定的会话 ` +
      (input.hasBound
        ? `${input.boundPrefix}（${input.boundPending ? 'bindPending' : '已绑定'}）。权限模型不变，仅留证。`
        : '（本轮尚未绑定会话）。权限模型不变，仅留证。')
    let activity: Activity | undefined
    let deduped = false
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.nodeSessions?.[nodeId]?.round !== input.round && input.round !== undefined) return
      const exists = state.activities.some(
        (a) => a.ticketId === ticketId && a.type === 'comment' && a.actor === 'host' && a.nodeId === nodeId && a.text === text,
      )
      if (exists) {
        deduped = true
        return
      }
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        ...(input.round !== undefined ? { round: input.round } : {}),
        nodeId,
        text,
      })
    })
    return { activity, deduped }
  }

  /** 工具层用：已取代轮次的会话拒绝写入。 */
  async assertSessionNotSuperseded(sessionId: string | undefined): Promise<void> {
    const binding = await this.sessionRoundBinding(sessionId)
    if (binding?.superseded) {
      throw new ServiceError('本轮已被取代，请立即结束，不要再写文件或留言。', 409, 'round_superseded')
    }
  }

  /**
   * 审查 F2：回写 / 提交前的统一守卫——调用方会话绑定在任一归档 / 已取代轮次上就拒绝（round_superseded），
   * 不区分 source，避免它落到 source='main' 把新轮次结算掉。main 与未绑定会话不受影响。
   */
  private async assertActorRoundActive(actorSessionId: string | undefined): Promise<void> {
    if (!actorSessionId) return
    const binding = await this.sessionRoundBinding(actorSessionId)
    if (binding?.superseded) {
      throw new ServiceError(
        `本轮已被取代（节点 ${binding.nodeId} 第 ${binding.round} 轮已归档），请立即结束，不要再写文件、留言或回写。`,
        409,
        'round_superseded',
      )
    }
  }

  /**
   * 正向归属判定（同步、不抛错）：调用方是该项目的 main 会话（含同一对话旧 id），
   * 或绑定了该项目某张未归档票的编排会话，或 #114 创建过该项目未归档票的会话（creatorSessionId）。
   * 与 callerOriginInState 同口径；供 store.update 内「写 ticket.sessionId 前」的归属校验复用
   * （createTicket / dispatch / autoAdvanceAfterReleaseDeploy）。
   */
  private callerBelongsToProjectInState(state: Store, projectId: string, actorSessionId: string | undefined): boolean {
    if (!actorSessionId) return false
    if (this.isProjectMain(state.projects.find((p) => p.id === projectId), actorSessionId)) return true
    return state.tickets.some((t) =>
      !t.archived
      && t.projectId === projectId
      && (t.sessionId === actorSessionId || t.creatorSessionId === actorSessionId),
    )
  }

  /**
  /**
   * #78（安全审查 H1）：secrets 五件套的调用方前置校验——传了 actorSessionId 才校验（空字符串按未识别拒）；
   * undefined 是宿主可信路径（面板 RPC / handoff 内部调用），保持原行为。异步部分：身份 + 轮次是否仍有效。
   */
  private async assertSecretCallerActive(actorSessionId: string | undefined): Promise<void> {
    if (actorSessionId === undefined) return
    this.assertCallerIdentified(actorSessionId, 'secret')
    await this.assertActorRoundActive(actorSessionId)
  }

  /**
   * #78（安全审查 H1）：secrets 的项目归属判定（在 store.update 事务内或已取快照内使用）。
   * 复用 #18 / #23 的 callerOriginInState 口径（目标项目 main 或绑定目标项目未归档票的编排会话）；
   * 归档项目 / 归档票只在 secrets 路径排除，不改共享 helper 的既有行为。
   */
  private assertSecretCallerInState(state: Store, projectId: string, actorSessionId: string): string {
    const project = state.projects.find((p) => p.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    if (project.archived) throw new ServiceError('项目已归档，不能操作项目 secrets。', 422, 'project_archived')
    return this.callerOriginInState(state, projectId, actorSessionId, 'secret')
  }

  /**
   * 调用方归属（M-S2，同步版，在 store.update 内使用）：认三类会话——
   * ① 目标项目的 main 会话（含同一对话旧 id）；② 绑定了目标项目某张票的编排会话（ticket.sessionId）；
   * ③ #114：创建过目标项目未归档票的会话（ticket.creatorSessionId）——main 被面板换掉后仍能继续
   * 建票 / 写回，避免「越建不了票越没有绑票兜底」的死锁；跨项目占用仍由 create_ticket 拒绝。
   * secrets（#78）与 #105 目标票级工具仅认 ① ②，不因 creator 放宽；creator 只用于建票 / 模板编辑等
   * 项目级入口（#114 的「main 被换掉后仍能继续建票」死锁修复，不扩大为操作任意既有票的权限）。
   * 返回活动里用的来源说明；不满足抛 403，调用方在事务里抛错 = 不写任何东西。
   */
  private callerOriginInState(
    state: Store,
    projectId: string,
    actorSessionId: string,
    scope: CallerScope,
    options: { allowCreator?: boolean } = {},
  ): string {
    const project = state.projects.find((p) => p.id === projectId)
    if (this.isProjectMain(project, actorSessionId)) return `项目 main 会话 ${shortSessionId(actorSessionId)}`
    const bound = state.tickets.find((t) => !t.archived && t.projectId === projectId && t.sessionId === actorSessionId)
    if (bound) return `绑定在 #${bound.number} 的会话 ${shortSessionId(actorSessionId)}`
    // #78 × #114：secrets 只认项目 main / 绑定本项目未归档票的编排会话，不因 creatorSessionId 放宽。
    // #105 × #114：目标票级主工具同样只认 ① ②（换 main 后旧 main 不再能操作既有票），
    // creator 兜底保留给建票 / 模板编辑等项目级入口。
    const created = scope === 'secret' || options.allowCreator === false ? undefined : state.tickets.find(
      (t) => !t.archived && t.projectId === projectId && t.creatorSessionId === actorSessionId,
    )
    if (created) return `创建 #${created.number} 的会话 ${shortSessionId(actorSessionId)}`
    throw new ServiceError(CALLER_MISMATCH_MESSAGE, 403, CALLER_CODES[scope].mismatch)
  }

  /** 模板导入是全局资产、没有目标项目：调用方至少得是某个项目的 main、某张票的编排会话或该票创建者。 */
  private orchestratorOriginInState(state: Store, actorSessionId: string): string {
    // N3-9：归档项目不再算「某个项目的 main」——归档项目的 main 不能导入 / 覆盖全局模板。
    // 绑票分支也必须排除归档项目（否则归档项目的 main 还能借该项目的票通过）。
    const project = state.projects.find((p) => !p.archived && this.isProjectMain(p, actorSessionId))
    if (project) return `项目「${foldAuditText(project.name)}」main 会话 ${shortSessionId(actorSessionId)}`
    const bound = state.tickets.find((t) => {
      if (t.archived || t.sessionId !== actorSessionId) return false
      const owner = state.projects.find((p) => p.id === t.projectId)
      return !owner?.archived
    })
    if (bound) return `绑定在 #${bound.number} 的会话 ${shortSessionId(actorSessionId)}`
    const created = state.tickets.find((t) => {
      if (t.archived || t.creatorSessionId !== actorSessionId) return false
      const owner = state.projects.find((p) => p.id === t.projectId)
      return !owner?.archived
    })
    if (created) return `创建 #${created.number} 的会话 ${shortSessionId(actorSessionId)}`
    throw new ServiceError('只有项目的 main 会话或绑定了任务的编排会话可以导入流程模板。', 403, IMPORT_CALLER_CODES.mismatch)
  }

  /**
   * 工具层入口：解析不出调用会话就直接拒（*_caller_unidentified），不写任何东西。
   * 写工具在动手前调一次；服务层写方法只在 actorSessionId 传了时才做归属校验。
   */
  assertCallerIdentified(actorSessionId: string | undefined, scope: CallerScope | 'import'): void {
    if (actorSessionId) return
    const code = scope === 'import' ? IMPORT_CALLER_CODES.unidentified : CALLER_CODES[scope].unidentified
    throw new ServiceError(CALLER_UNIDENTIFIED_MESSAGE, 403, code)
  }

  /** 工具层只读入口用（alflow_list_automations）：按项目校验调用方，返回来源说明。 */
  async assertProjectCaller(projectId: string, actorSessionId: string | undefined, scope: CallerScope): Promise<string> {
    this.assertCallerIdentified(actorSessionId, scope)
    await this.assertActorRoundActive(actorSessionId)
    const { state } = await this.store.snapshot()
    if (!state.projects.some((p) => p.id === projectId)) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    return this.callerOriginInState(state, projectId, actorSessionId!, scope)
  }

  /**
   * #105 H2（安全审查）：票级主工具的统一归属校验（只读，不写任何东西）。
   *
   * 调用方必须属于票所属项目：该项目 main，或绑定了该项目某张未归档票的编排会话。
   * 解析不出调用会话 → ticket_caller_unidentified；票不存在 → ticket_not_found；
   * 不属于该项目 → ticket_caller_project_mismatch。
   *
   * 唯一豁免是合并三件套的「本票合并节点未取代子会话」（与既有 merge node 工具集同口径）：
   * 只认绑定在本票、节点是合并节点、轮次未被取代的子会话，跨项目子会话不能借用。
   */
  async assertTicketProjectCaller(
    ticketId: string,
    actorSessionId: string | undefined,
    options: { allowMergeNodeOfTicket?: boolean; allowProjectNode?: boolean } = {},
  ): Promise<{ ticket: Ticket; origin: string }> {
    this.assertCallerIdentified(actorSessionId, 'ticket')
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    if (options.allowMergeNodeOfTicket) {
      const binding = this.sessionRoundBindingInState(state, actorSessionId)
      if (binding && binding.ticketId === ticketId && !binding.superseded) {
        const step = ticket.workflowSteps?.find(
          (s) => s.id === binding.nodeId || s.name === binding.nodeId || s.title === binding.nodeId,
        )
        if (isMergeStep(step)) return { ticket, origin: `合并节点子会话 ${shortSessionId(actorSessionId!)}` }
      }
    }
    // #106 × #105：同项目、未归档票上的节点子会话（发版节点 / 任意节点工具）放行到各入口自己的节点 / 轮次校验；
    // 跨项目节点仍走 callerOriginInState 拒绝（ticket_caller_project_mismatch）。被取代轮次由入口的 round_superseded 判定。
    if (options.allowProjectNode) {
      const binding = this.sessionRoundBindingInState(state, actorSessionId)
      if (binding) {
        const boundTicket = state.tickets.find((item) => item.id === binding.ticketId)
        if (boundTicket && boundTicket.projectId === ticket.projectId && !boundTicket.archived) {
          return { ticket, origin: `节点子会话 ${shortSessionId(actorSessionId!)}` }
        }
      }
    }
    return {
      ticket,
      origin: this.callerOriginInState(state, ticket.projectId, actorSessionId!, 'ticket', { allowCreator: false }),
    }
  }

  /**
   * #105 H2：结果回写 / worktree 提交入口的分类判定（保留既有 record_* / commit_* 身份码）。
   *
   * - 'target'：调用方属于票所属项目（项目 main、绑定该项目未归档票，或绑定该项目的节点子会话）；
   * - 'other-project'：调用方属于别的项目，或绑在目标项目已归档票上 —— 应按
   *   ticket_caller_project_mismatch 拒绝，不能落到旧的 record_actor_unbound 留证写入；
   * - 'unrelated'：未绑定、非 main 的会话 —— 保持既有 record_actor_unbound /
   *   record_ticket_mismatch / commit_* 语义，由调用方既有逻辑处理。
   */
  async ticketCallerAssociation(ticketId: string, actorSessionId: string): Promise<'target' | 'other-project' | 'unrelated'> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return 'unrelated'
    const projectId = ticket.projectId
    if (state.projects.find((p) => p.id === projectId)?.mainSessionId === actorSessionId) return 'target'
    if (state.tickets.some((t) => !t.archived && t.projectId === projectId && t.sessionId === actorSessionId)) return 'target'
    const binding = this.sessionRoundBindingInState(state, actorSessionId)
    if (binding) {
      const boundTicket = state.tickets.find((t) => t.id === binding.ticketId)
      if (boundTicket) return boundTicket.projectId === projectId ? 'target' : 'other-project'
    }
    if (state.projects.some((p) => p.mainSessionId === actorSessionId)) return 'other-project'
    if (state.tickets.some((t) => t.projectId !== projectId && t.sessionId === actorSessionId)) return 'other-project'
    // 绑在目标项目已归档票上的会话：不再属于该项目（AC-8），按跨项目口径拒绝。
    if (state.tickets.some((t) => t.archived && t.projectId === projectId && t.sessionId === actorSessionId)) return 'other-project'
    // #105 B1（安全审查 r1）：state 不认、但内存编排集合仍认（换 main 后 resync 前的窗口），
    // 或曾经是项目 main、现已让出 / 被替换的会话 → 按跨项目拒绝，不能落到后续 isOrchestratorCaller 的 main 分支。
    if (this.liveOrchestratorSessions?.has(actorSessionId)) return 'other-project'
    if (this.liveOrchestratorSessions?.wasMain?.(actorSessionId)) return 'other-project'
    return 'unrelated'
  }

  /**
   * P0-3 宿主代提交：把任务 worktree（或关联仓库 worktree）里的改动提交到任务分支。
   * 由宿主进程执行，不受子代理文件沙箱限制；不 push、不 amend。
   * #30：concludeMerge=true 时收尾本票留置的集成冲突 merge（见 concludeIntegrationMerge）；
   * 父任务普通提交成功后顺带重算一次自动推进（子任务可能已全部完成、之前因 worktree 脏而 deferred）。
   */
  async commitWorktree(
    ticketId: string,
    input: { message: string; paths?: string[]; repositoryId?: string; actor?: string; actorSessionId?: string; concludeMerge?: boolean },
  ): Promise<{ ok: true; repositoryId: string; branch: string; commit: string; files: number; pushed: false; activity: Activity }> {
    const actor = input.actor ?? 'main'
    const repositoryId = input.repositoryId?.trim() || 'primary'
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    if (ticket.archived) throw new ServiceError('任务已归档，不能提交。', 422, 'ticket_archived')
    // 审查 F2：归档 / 已取代轮次的会话不能借宿主代提交继续写 worktree。
    await this.assertActorRoundActive(input.actorSessionId)
    if (input.concludeMerge) {
      // M2：按 integration.conflict.repositoryId 定位仓库（主仓库或关联仓库）；调用方显式传了别的仓库时在收尾函数里拒绝。
      const actorLabel = (await this.sessionRoundBinding(input.actorSessionId))?.agentName || actor
      let concluded: Awaited<ReturnType<typeof this.concludeIntegrationMerge>>
      try {
        concluded = await this.concludeIntegrationMerge(ticketId, input.message, input.repositoryId?.trim() || undefined)
      } catch (error) {
        // 密钥 / 嵌套仓库守卫抛的是 CommitWorktreeError，与常规提交一样转成 ServiceError 给工具层。
        throw error instanceof CommitWorktreeError ? new ServiceError(error.message, error.status, error.code) : error
      }
      let activity!: Activity
      await this.store.update((s) => {
        const current = this.getTicket(s, ticketId)
        current.updatedAt = this.now()
        activity = this.pushActivity(s, {
          ticketId,
          type: 'commit',
          actor: actorLabel,
          text: `收尾集成 merge：${concluded.repositoryLabel} ${concluded.branch} ${concluded.commit.slice(0, 12)}（${concluded.files} 个文件）`,
        })
      })
      // #130 审查 F6：合并 / 提交使分支 HEAD 前进 → 立即按最新 HEAD 关闭过期的用户验收待办。
      await this.reconcileMessages().catch((error) =>
        console.warn(`[alflow-workbench] 提交后验收 gate 对账失败：#${ticket.number}：${error instanceof Error ? error.message : String(error)}`),
      )
      return { ok: true as const, repositoryId: concluded.repositoryId, branch: concluded.branch, commit: concluded.commit, files: concluded.files, pushed: false as const, activity }
    }
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const worktree = repositoryId === 'primary'
      ? ticket.worktree
      : ticket.repositoryWorktrees?.[repositoryId]
    if (repositoryId !== 'primary' && !(project?.repositories ?? []).some((binding) => binding.id === repositoryId)) {
      throw new ServiceError(`项目没有登记仓库 ${repositoryId}。`, 404, 'repository_not_found')
    }
    if (!worktree?.path) {
      throw new ServiceError(repositoryId === 'primary' ? '任务还没有 worktree，先 alflow_prepare_worktree。' : `仓库 ${repositoryId} 还没有任务 worktree，先 alflow_prepare_worktree。`, 422, 'no_worktree')
    }
    let result: import('../git/commit-worktree').CommitWorktreeResult
    try {
      result = await runCommitWorktree({ worktreePath: worktree.path, message: input.message, ...(input.paths?.length ? { paths: input.paths } : {}) })
    } catch (error) {
      throw error instanceof CommitWorktreeError
        ? new ServiceError(error.message, error.status, error.code)
        : error
    }
    const actorLabel = (await this.sessionRoundBinding(input.actorSessionId))?.agentName || actor
    let activity!: Activity
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      current.updatedAt = this.now()
      activity = this.pushActivity(s, {
        ticketId,
        type: 'commit',
        actor: actorLabel,
        text: `提交 ${repositoryId === 'primary' ? '主仓库' : `仓库 ${repositoryId}`} ${result.branch} ${result.commit.slice(0, 12)}（${result.files} 个文件）`,
      })
    })
    // #130 审查 F6：新 commit 使预览 / 功能测试过期 → 立即对账（stale 的 user.acceptance 关闭且不重开）。
    await this.reconcileMessages().catch((error) =>
      console.warn(`[alflow-workbench] 提交后验收 gate 对账失败：#${ticket.number}：${error instanceof Error ? error.message : String(error)}`),
    )
    // #30：父任务提交后重算自动推进（之前因 worktree 有未提交改动而 deferred 的集成现在可以继续）。
    if (repositoryId === 'primary' && state.tickets.some((child) => child.parentId === ticketId && !child.archived)) {
      await this.advanceParentIfReady(ticketId, { source: 'commit' }).catch((error) =>
        console.warn(`[alflow-workbench] 提交后父任务自动推进失败：#${ticket.number}：${error instanceof Error ? error.message : String(error)}`),
      )
    }
    return {
      ok: true as const,
      repositoryId,
      branch: result.branch,
      commit: result.commit,
      files: result.files,
      pushed: false as const,
      activity,
    }
  }

  /**
   * ResultEnvelope 回写：记结果、算建议的下一步（pass 走正向边，fail 走打回边）。迁移仍由 moveTicket 决定。
   * source=fallback（D3 兜底）时幂等：节点已回写过就跳过（skipped=true），不覆盖 main 的显式结果。
   */
  async recordResult(
    envelope: import('./types').ResultEnvelope,
    options: {
      source?: 'fallback' | 'main' | 'node'
      actorSessionId?: string
      /** P1-4 main 代签：与 envelope.onBehalfOf / attestation 等价，工具层二选一传入。 */
      onBehalfOf?: { round: number }
      attestation?: string
      /** #80：本轮失败是结构化 429 限流 → 同票同节点计数 + 1、独立退避、连续 3 次熔断。 */
      rateLimit?: boolean
      /** #70 N1：main 显式 overrideReason（仅覆盖 production-smoke 指纹证据），落 result 活动 mainOverride.bypassed。 */
      mainOverrideReason?: string
    } = {},
  ): Promise<{
    ticket: Ticket
    suggestedNext: { forward: string[]; backward: string[]; verdict?: 'pass' | 'fail' }
    skipped?: boolean
    /** 本轮结果来源（node / main / main-attested / fallback），供工具层回显。 */
    resultSource?: NonNullable<NodeSessionRef['resultSource']>
    /** #102：main 对已被取代轮次的回写只结算状态，不写内容（settledAs='superseded'）。 */
    settledAs?: 'superseded'
  }> {
    if (!envelope.summary?.trim()) throw new ServiceError('结果摘要不能为空。')
    // #70 N1：指纹证据 override 只给 main（node 回写带 overrideReason → main_override_forbidden）。
    const mainOverrideReason = normalizeMainOverrideReason(options.source === 'node' ? 'node' : 'main', options.mainOverrideReason)
    const smokeOverrideBypassed: string[] = []
    const allowSmokeOverride = (code: string): boolean => {
      if (!mainOverrideReason) return false
      smokeOverrideBypassed.push(code)
      return true
    }
    // 审查 F2：归档 / 已取代轮次的会话一律 round_superseded（不区分 source）；fallback 兜底不带 actor，不受影响。
    await this.assertActorRoundActive(options.actorSessionId)
    // #102 · A（PRD D1/D2c）：main 对「最新一轮已 superseded」的回写只补结算时间（finishedAt / settledAt），
    // 不写内容、不改 state / resultStatus / verdict / summary，也不要求 onBehalfOf + attestation。
    // source=node 仍走下面的 round_superseded 拒绝（409），source=fallback 仍 skipped。
    if ((options.source ?? 'main') === 'main') {
      const { state: before } = await this.store.snapshot()
      const beforeTicket = before.tickets.find((item) => item.id === envelope.ticketId)
      const beforeRef = beforeTicket?.nodeSessions?.[envelope.nodeId]
      const matchedBefore = !!beforeRef && !!beforeRef.supersededAt
        && (envelope.round === undefined || beforeRef.round === envelope.round)
        && (envelope.sessionId === undefined || beforeRef.sessionId === envelope.sessionId)
      if (matchedBefore) {
        // 幂等：已经补齐 finishedAt / settledAt 的再调不再走 store.update（避免每次空写）。
        if (beforeRef!.finishedAt && beforeRef!.settledAt) {
          return { ticket: beforeTicket!, suggestedNext: { forward: [], backward: [] }, settledAs: 'superseded' }
        }
        let settledTicket: Ticket | undefined
        await this.store.update((state) => {
          const current = state.tickets.find((item) => item.id === envelope.ticketId)
          const ref = current?.nodeSessions?.[envelope.nodeId]
          if (!current || !ref?.supersededAt) return
          if (envelope.round !== undefined && ref.round !== envelope.round) return
          if (envelope.sessionId !== undefined && ref.sessionId !== envelope.sessionId) return
          settleSupersededRound(ref)
          settledTicket = current
        })
        if (settledTicket) {
          return { ticket: settledTicket, suggestedNext: { forward: [], backward: [] }, settledAs: 'superseded' }
        }
      }
    }
    const evidence = envelope.evidence
    const alternativeEvidence = evidence?.kind === 'alternative'
    if (alternativeEvidence && options.source !== 'node') {
      throw new ServiceError('替代证据只能由本轮绑定的 QA 子会话回写；main 不能替 QA 声明替代验证。', 422, 'alternative_evidence_node_only')
    }
    if (alternativeEvidence && !(evidence.reason?.trim() || evidence.detail?.trim())) {
      throw new ServiceError('替代证据必须写明 reason / detail（预览为何不可用、用了什么替代验证）。', 422, 'alternative_evidence_requires_detail')
    }
    // P1-4 main 代签：独立节点允许 main 在指明轮次并附 ≥20 字依据时回写，结果标记 main-attested。
    const onBehalfOf = envelope.onBehalfOf ?? options.onBehalfOf
    const attestation = (envelope.attestation ?? options.attestation ?? '').trim()
    if (onBehalfOf && !attestation) {
      throw new ServiceError('代签必须附 attestation（≥20 字，说明依据）。', 422, 'attestation_required')
    }
    if (attestation && [...attestation].length < 20) {
      throw new ServiceError(`attestation 至少 20 字（当前 ${[...attestation].length} 字）：说明代签依据，例如子代理未绑定、依据其最终回复 / 报告文件。`, 422, 'attestation_too_short')
    }
    const attesting = !!onBehalfOf && !!attestation
    // 部署节点回写通过前：有 git 仓库时必须验证实际部署的 rev 已在主干（origin/<main>）上。
    let verifiedDeployRev: string | undefined
    let verifiedDeployBranch: string | undefined
    let verifiedDeploySha: string | undefined
    let functionalTestToWrite: Ticket['functionalTest']
    let stagingRegressionToWrite: Ticket['stagingRegression']
    if (envelope.status === 'completed' && (envelope.verdict === 'pass' || envelope.verdict === 'fail')) {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, envelope.ticketId)
      const step = current.workflowSteps.find((s) => stepIdOf(s) === envelope.nodeId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (step?.requiresStagingRegression) {
        if (!current.mergedRev) throw new ServiceError('测试服务器回归前必须先记录已合并的 main commit。', 409, 'merge_record_required')
        const stagingTargets = project?.delivery?.targets.filter((t) => t.environment === 'staging') ?? []
        if (!stagingTargets.length) throw new ServiceError('项目没有配置 staging 测试目标，不能记录测试服务器回归。', 422, 'staging_target_missing')
        if (envelope.verdict === 'pass') {
          const verified = await this.verifyTicketDelivery(envelope.ticketId, { actor: 'tester', quiet: true })
          for (const target of stagingTargets) {
            const observed = verified.delivery?.targets?.[target.id]
            if (!observed || observed.status !== 'verified') {
              throw new ServiceError(`测试目标 ${target.label || target.id} 尚未验证健康 / 版本，不能标记回归通过。`, 409, 'staging_target_unverified')
            }
            if (target.versionPath && observed.commit && observed.commit !== current.mergedRev) {
              throw new ServiceError(
                `测试目标 ${target.label || target.id} 实际运行 ${observed.commit.slice(0, 12)}，不是本次 main ${current.mergedRev.slice(0, 12)}。`,
                409,
                'staging_version_mismatch',
              )
            }
          }
        }
        stagingRegressionToWrite = {
          id: randomUUID(),
          commit: current.mergedRev,
          targetIds: stagingTargets.map((t) => t.id),
          verdict: envelope.verdict,
          summary: envelope.summary.slice(0, 4000),
          actor: options.source === 'node' ? 'qa-agent' : 'main',
          testedAt: this.now(),
        }
      }
    }
    if (envelope.status === 'completed' && envelope.verdict !== 'fail') {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, envelope.ticketId)
      const step = current.workflowSteps.find((s) => stepIdOf(s) === envelope.nodeId)
      const project = state.projects.find((p) => p.id === current.projectId)
      // #70 N1（升级 D3）：production-smoke 通过必须带**实际**线上产物 SHA-256，且等于票上 deployedArtifactSha256。
      // 只写 summary 里的 fingerprint:ok 不算数（声明式正则可被无脑满足）；不等 → fingerprint_mismatch。
      // main 可用 overrideReason 显式覆盖（记 mainOverride.bypassed）。
      if ((envelope.nodeId === 'production-smoke' || (step && stepIdOf(step) === 'production-smoke')) && envelope.verdict === 'pass') {
        const rawSha = String(envelope.artifactSha256 ?? '').trim().toLowerCase()
        const shaValid = /^[0-9a-f]{64}$/.test(rawSha)
        const expected = String(current.deployedArtifactSha256 ?? '').trim().toLowerCase()
        if (!shaValid) {
          if (!allowSmokeOverride('fingerprint_evidence_required')) {
            throw new ServiceError(
              'production-smoke 通过必须带实际线上产物 SHA-256（artifactSha256，64 位十六进制）；只写 fingerprint:ok 不算。',
              422,
              'fingerprint_evidence_required',
            )
          }
        } else if (!expected) {
          if (!allowSmokeOverride('fingerprint_evidence_required')) {
            throw new ServiceError(
              '票上没有已登记的 deployedArtifactSha256（未用 alflow_record_deploy 登记实际部署产物指纹），不能声明 production-smoke 通过。',
              422,
              'fingerprint_evidence_required',
            )
          }
        } else if (rawSha !== expected) {
          if (!allowSmokeOverride('fingerprint_mismatch')) {
            throw new ServiceError(
              `线上产物指纹与发版记录登记不一致（登记 ${expected.slice(0, 12)}…，实测 ${rawSha.slice(0, 12)}…），不能判通过；` +
                '请重新部署登记版本，或由 main 用 overrideReason 显式登记差异。',
              422,
              'fingerprint_mismatch',
            )
          }
        }
      }
      if (step?.requiresPreview && project?.repoPath) {
        const preview = current.env?.status === 'active' ? current.env.preview : undefined
        // #42 C3：QA 回写的「预览 current」判定逐仓库比较（主仓 + 全部 repositoryWorktrees）。
        let repoHeads = await this.repositoryHeads(current)
        if (!repoHeads && current.worktree) {
          // 回落：read HEAD 失败时仍按旧行为读主仓分支 ref（保持旧测试 / 旧数据兼容）。
          const primary = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${current.worktree.branch}`]).catch(() => undefined)
          if (primary) repoHeads = { primary }
        }
        const head = repoHeads?.primary
        const previewCurrent = !!preview && !!repoHeads
          && staleRepositoryIds(preview.commits, repoHeads, preview.commit).length === 0
        if (!preview || !head || !previewCurrent) {
          // P0-2：QA 可用替代证据自结算（仅绑定 QA 会话）；否则仍要求当前 HEAD 的已就绪预览。
          if (alternativeEvidence && options.source === 'node' && envelope.verdict === 'pass' && head) {
            functionalTestToWrite = {
              runId: 'alternative',
              commit: head,
              ...(repoHeads ? { commits: repoHeads } : {}),
              verdict: 'pass',
              summary: envelope.summary.slice(0, 4000),
              actor: 'qa-agent',
              testedAt: this.now(),
              evidenceKind: 'alternative',
              evidenceReason: evidence.reason?.trim().slice(0, 1000),
              evidenceDetail: evidence.detail?.trim().slice(0, 2000),
            }
          } else {
            throw new ServiceError(
              `功能测试必须针对当前分支 HEAD 的已就绪验收预览（previewCommit=${preview?.commit?.slice(0, 12) ?? '无'}，headCommit=${head?.slice(0, 12) ?? '未知'}）；代码变化后先重新部署预览，` +
                '或由绑定的 QA 会话用 alflow_record_node_result(evidence={kind:"alternative", reason, detail}) 以替代证据回写。',
              409,
              'preview_not_current',
            )
          }
        }
        if (envelope.verdict === 'pass' && !functionalTestToWrite && preview) {
          functionalTestToWrite = {
            runId: preview.runId,
            commit: preview.commit,
            ...(preview.commits ? { commits: preview.commits } : {}),
            verdict: 'pass',
            summary: envelope.summary.slice(0, 4000),
            actor: options.source === 'node' ? 'qa-agent' : 'main',
            testedAt: this.now(),
            evidenceKind: 'preview',
          }
        }
      }
      // #70 M3-C（v3.2）：record_result 在 deploy 语义节点（evidence:'deploy' / deploymentScope）完成时也会写
      // deployed* 部署事实，必须与 alflow_record_deploy 同一把尺子：审批锚 + D1（rev == plan.commit）+ D2（产物指纹）。
      // 失败时不写 deployed* / 不追加发版记录；审批不可被普通 override 绕过，D1/D2 可被 main 的 overrideReason 显式覆盖留痕。
      if (isDeployStep(step)) {
        // v3.7（M9）：与 recordDeploy 同一把尺子 —— 含「曾在带门禁快照、现已无门禁」的单调标记。
        const governedForDeploy = ticketRequiresReleaseApprovalForDeploy(current, state.workflows)
        const rawArtifactSha256 = String(envelope.artifactSha256 ?? '').trim().toLowerCase()
        if (rawArtifactSha256 && !/^[0-9a-f]{64}$/.test(rawArtifactSha256)) {
          throw new ServiceError('artifactSha256 必须是 64 位十六进制 SHA-256（纯 64 位 hex，不含 0x 前缀）。', 422, 'artifact_sha256_invalid')
        }
        if (governedForDeploy) {
          if (!hasMatchingApprovedReleaseApproval(current)) {
            throw new ServiceError(
              '正式发布计划还没有得到用户批准（或 release.approval 与当前 release.plan 不匹配），部署语义节点不能回写完成；' +
                '请先完成发布审批，或改用 alflow_record_deploy 记录实际部署。',
              403,
              'release_approval_required',
            )
          }
          if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
          if (!rawArtifactSha256) {
            if (!allowSmokeOverride('artifact_sha256_required')) {
              throw new ServiceError(
                '发版票的部署语义节点回写必须提供实际部署产物 SHA-256（artifactSha256，64 位 hex），用于 production-smoke 的指纹闭环校验；' +
                  '确实无法取得时请由 main 填写 overrideReason 显式登记差异。',
                422,
                'artifact_sha256_required',
              )
            }
          }
        }
        verifiedDeploySha = rawArtifactSha256 || undefined
      }
      if (isDeployStep(step) && project?.repoPath) {
        const deployRev = envelope.rev?.trim()
        if (!deployRev) {
          throw new ServiceError('部署节点回写必须提供实际部署的 commit（rev），用于校验是否已合入主干。', 422, 'deploy_rev_required')
        }
        // #86 S5：部署节点回写的 rev 也按 recordDeploy 同一正则校验（非法 → 422 rev_invalid，不写票 / 活动）。
        assertValidDeployRev(deployRev)
        const trunk = mainBranchOf(project)
        const onMain = await checkCommitOnMain({ repoPath: project.repoPath, commit: deployRev, mainBranch: trunk, fetchRemote: true })
        if (!onMain.ok) {
          throw new ServiceError(`部署提交不在主干上，不能标记部署通过：${onMain.reason}`, 422, 'deploy_not_on_main')
        }
        // 若任务分支存在，校验部署的 rev 确实包含本票改动（防止填一个未包含本票的旧 main commit）。
        if (current.worktree?.branch && onMain.resolvedCommit) {
          const branchHead = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${current.worktree.branch}`]).catch(() => undefined)
          if (branchHead) {
            const containsBranch = await runGit(project.repoPath, ['merge-base', '--is-ancestor', branchHead, onMain.resolvedCommit])
              .then(() => true)
              .catch(() => false)
            if (!containsBranch) {
              throw new ServiceError(
                `部署提交 ${onMain.resolvedCommit.slice(0, 12)} 不包含任务分支 ${current.worktree.branch}（${branchHead.slice(0, 12)}）的提交，请先合并后再部署。`,
                422,
                'deploy_missing_ticket_commit',
              )
            }
          }
        }
        const resolvedDeployRev = onMain.resolvedCommit ?? deployRev
        assertValidDeployRev(resolvedDeployRev)
        verifiedDeployRev = resolvedDeployRev
        verifiedDeployBranch = trunk
        // #70 D1：发版票部署语义节点回写的 rev 必须等于发布准备登记的 release.plan.commit（可 override 留痕）。
        const planCommit = current.release?.plan?.commit
        if (ticketRequiresReleaseApprovalForDeploy(current, state.workflows) && planCommit && verifiedDeployRev !== planCommit) {
          if (!allowSmokeOverride('deploy_commit_mismatch')) {
            throw new ServiceError(
              `实际部署 commit 与发布准备登记不一致（登记 ${planCommit.slice(0, 12)}，实际 ${verifiedDeployRev.slice(0, 12)}）；` +
                '请重新走发布准备，或填写 overrideReason 显式登记差异。',
              422,
              'deploy_commit_mismatch',
            )
          }
        }
      }
    }
    let ticket!: Ticket
    let suggestedNext!: { forward: string[]; backward: string[]; verdict?: 'pass' | 'fail' }
    let skipped = false
    let historical = false
    let resultSource: NonNullable<NodeSessionRef['resultSource']> | undefined
    // #80：本次结算命中 429 限流时的计数 / 退避结果（供后续 recover 工作项使用）。
    let rateLimitOutcome: { strikes: number; retryAt: number; blocked: boolean } | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, envelope.ticketId)
      const latest = current.nodeSessions?.[envelope.nodeId]
      const matches = (r: NodeSessionRef | undefined): r is NodeSessionRef =>
        !!r &&
        (envelope.round === undefined || r.round === envelope.round) &&
        (envelope.sessionId === undefined || r.sessionId === envelope.sessionId)
      let ref: NodeSessionRef | undefined
      if (matches(latest)) {
        ref = latest
      } else if (envelope.round !== undefined || envelope.sessionId !== undefined) {
        ref = current.nodeHistory?.find((r) => r.nodeId === envelope.nodeId && matches(r))
        historical = !!ref
      }
      if (!ref) {
        throw new ServiceError(
          envelope.round !== undefined || envelope.sessionId !== undefined
            ? `节点 ${envelope.nodeId} 没有匹配的结果轮次（round=${envelope.round ?? '-'}，sessionId=${envelope.sessionId ?? '-'}）。`
            : `节点 ${envelope.nodeId} 还没有派发记录。`,
          404,
          envelope.round !== undefined || envelope.sessionId !== undefined ? 'round_not_found' : 'node_not_dispatched',
        )
      }
      // #9 SEC-1（服务层二道防线）：source=node 的回写只能落在调用方自己绑定的那一轮。
      //  - 带身份的调用方（工具层是唯一来源，asNode 必然带 actorSessionId）：命中的轮次 sessionId 必须等于调用方会话；
      //  - 不带身份的内部调用（宿主流程 / 历史用例）：只允许回写该节点的最新一轮，
      //    不允许用 envelope.round / envelope.sessionId 指到别的（已归档）轮次。
      // 工具层已按 round / sessionId 两条向量拒绝；这里按实际命中的轮次再兜一次，
      // 免得任何绕过工具层的调用方改写归档轮次的 verdict / summary / finishedAt / resultSource。
      const targetsOtherRound = envelope.round !== undefined || envelope.sessionId !== undefined
      // #9 SEC-1 / P2-2：带身份时必须命中「该节点的当前轮次」（ref === latest、非 historical）且 sessionId 相等。
      // 只比 sessionId 不够：复用同一子代理开新一轮时，归档轮次与当前轮次 sessionId 相同，
      // round=<归档轮次> 会被放行并改写归档轮次的 verdict / summary / finishedAt / resultSource（审计面）。
      const identityMismatch = options.actorSessionId
        ? historical || ref !== latest || ref.sessionId !== options.actorSessionId
        : targetsOtherRound
      if (options.source === 'node' && identityMismatch) {
        throw new ServiceError('绑定会话只能回写自己绑定的那一轮（已归档的轮次不允许改写）。', 409, 'record_round_mismatch')
      }
      const step = current.workflowSteps.find((s) => stepIdOf(s) === envelope.nodeId)
      // P1-4 显式代签：main 指明轮次并附 ≥20 字依据时可替独立节点回写，结果标记 main-attested。
      const attested = attesting && options.source === 'main' && onBehalfOf!.round === ref.round
      if (step?.independent && options.source !== 'fallback') {
        if (attested) {
          // 留痕路径，不是绕过门禁的 override。
        } else if (options.source !== 'main' && !ref.sessionId) {
          throw new ServiceError(`节点 ${envelope.nodeId} 还没有绑定独立执行子会话，不能由 main 代签。`, 422, 'node_actor_unbound')
        } else if (!options.actorSessionId || options.actorSessionId !== ref.sessionId) {
          throw new ServiceError(
            `节点 ${envelope.nodeId} 是独立执行节点，只能由该节点的子会话回写；main/实现者不能代签。` +
              (!ref.sessionId
                ? `（第 ${ref.round} 轮还没有绑定子会话）`
                : onBehalfOf && onBehalfOf.round !== ref.round
                  ? `（代签轮次不匹配：onBehalfOf.round=${onBehalfOf.round}，当前第 ${ref.round} 轮）`
                  : '') +
              '子代理确实无法回写时，main 可传 onBehalfOf.round + attestation（≥20 字依据）显式代签。',
            422,
            'self_review_not_allowed',
          )
        }
      }
      if (options.source === 'fallback' && ref.finishedAt) {
        ticket = current
        suggestedNext = { forward: [], backward: [] }
        skipped = true
        return
      }
      if (!historical && ref.supersededAt) {
        if (options.source === 'node') {
          throw new ServiceError('本轮已被取代，请立即结束，不要再写文件或留言。', 409, 'round_superseded')
        }
        ticket = current
        suggestedNext = { forward: [], backward: [] }
        skipped = true
        return
      }
      ref.finishedAt = this.now()
      ref.settledAt = ref.finishedAt
      ref.state = 'settled'
      delete ref.stuckAt
      delete ref.stuckReason
      ref.summary = envelope.summary.slice(0, 4000)
      ref.resultStatus = envelope.status
      resultSource = attested ? 'main-attested' : (options.source ?? 'main')
      ref.resultSource = resultSource
      if (attested) ref.attestation = attestation.slice(0, 2000)
      if (envelope.verdict) ref.verdict = envelope.verdict
      if (functionalTestToWrite && !historical && options.source !== 'fallback') {
        current.functionalTest = functionalTestToWrite
      }
      if (stagingRegressionToWrite && !historical && options.source !== 'fallback') {
        current.stagingRegression = stagingRegressionToWrite
      }
      const usage = mergeUsage(ref.usage, envelope.usage)
      if (usage) ref.usage = usage
      if (envelope.questions?.length) ref.questions = envelope.questions.slice(0, 20)
      // #21 C1/C7：节点声明的产出落盘——轮次引用（同设备）+ result Activity（随同步跨设备，文档清单 output 层的主载体）。
      const declaredOutputs = normalizeResultOutputs(envelope.outputs)
      if (declaredOutputs) ref.outputs = declaredOutputs
      else delete ref.outputs
      if (isDeployStep(step) && envelope.status === 'completed' && envelope.verdict !== 'fail') {
        // #70 M3-C（v3.2）：事务内复查 —— 预检后若 approval 失效 / plan 被重新准备（或被并发改写），不能写部署事实。
        // v3.7（M9）：事务内同样走部署事实闸门（含 releaseGateSeen 兜底）。
        if (ticketRequiresReleaseApprovalForDeploy(current, state.workflows)) {
          if (!hasMatchingApprovedReleaseApproval(current)) {
            throw new ServiceError(
              '正式发布计划还没有得到用户批准（或 release.approval 在落盘前已失效），部署语义节点不能回写完成。',
              403,
              'release_approval_required',
            )
          }
          const txPlanCommit = current.release?.plan?.commit
          const txDeployRev = verifiedDeployRev ?? envelope.rev?.trim()
          if (txPlanCommit && txDeployRev && txDeployRev !== txPlanCommit && !mainOverrideReason) {
            throw new ServiceError(
              `实际部署 commit 与发布准备登记不一致（登记 ${txPlanCommit.slice(0, 12)}，实际 ${txDeployRev.slice(0, 12)}）；` +
                '请重新走发布准备，或由 main 填写 overrideReason 显式登记差异。',
              422,
              'deploy_commit_mismatch',
            )
          }
          if (!verifiedDeploySha && !mainOverrideReason) {
            throw new ServiceError(
              '发版票的部署语义节点回写必须提供实际部署产物 SHA-256（artifactSha256，64 位 hex）；确实无法取得时请由 main 填写 overrideReason 显式登记差异。',
              422,
              'artifact_sha256_required',
            )
          }
        }
        current.deployedAt = this.now()
        if (verifiedDeployRev ?? envelope.rev) current.deployedRev = verifiedDeployRev ?? envelope.rev
        if (verifiedDeployBranch ?? envelope.branch) current.deployedBranch = verifiedDeployBranch ?? envelope.branch
        if (verifiedDeploySha) current.deployedArtifactSha256 = verifiedDeploySha
      }
      // M31：结果到达 = 中断链结束，清掉自动续跑标记（不再触发 / 不再占计数）。
      delete ref.interruptedAt
      delete ref.autoResume
      if (!historical) {
        current.agentOutput = envelope.summary.slice(0, 20_000)
        current.waitReason = undefined
        current.executionState = Object.values(current.nodeSessions ?? {}).some(
          (other) => !other.finishedAt && !other.interruptedAt && !other.supersededAt,
        )
          ? 'running'
          : 'idle'
        current.updatedAt = this.now()
        this.touchEnv(current)
        // 结果已经回写，之前「子代理结束但没有可解析结果」的提醒就算处理完了。
        // 只解决本节点 / 本轮的提醒；其它节点的提醒不能被这次回写吞掉。
        resolveRoundInbox(state, current.id, envelope.nodeId, ref.round)
      }

      // 打回边 = 当前节点的出边里，目标也有一条边指回当前节点的（双向对）。
      const backward = outgoingEdges(current.status, current.workflowEdges)
        .filter((e) => incomingEdges(current.status, current.workflowEdges).some((i) => i.from === e.to))
        .map((e) => e.to)
      const targets = legalTargets(current)
      suggestedNext = {
        forward: historical ? [] : targets.filter((t) => !backward.includes(t) && !isSystemState(t)),
        backward: historical ? [] : backward,
        verdict: historical ? undefined : envelope.verdict,
      }
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'result',
        from: envelope.nodeId,
        actor: options.source === 'fallback' ? 'host' : ref.agentName,
        round: ref.round,
        text: `${options.source === 'fallback' ? '[兜底] ' : attested ? '[代签] ' : ''}[${envelope.status}${envelope.verdict ? `/${envelope.verdict}` : ''}] ${envelope.summary.slice(0, 300)}${functionalTestToWrite?.evidenceKind === 'alternative' ? '（替代证据）' : ''}`,
        ...(options.source === 'fallback' ? { source: 'fallback' as const } : {}),
        ...(declaredOutputs ? { outputs: declaredOutputs } : {}),
        ...(mainOverrideReason && smokeOverrideBypassed.length
          ? { mainOverride: overrideAudit(mainOverrideReason, smokeOverrideBypassed) }
          : {}),
      })
      // #80：429 限流 → 同票同节点连续计数；达到阈值在同一事务内熔断（blocked + waiting_host）。
      // 非限流结算（completed / failed / blocked）→ 连续计数清零，一次成功或普通失败即打破连续。
      if (!historical && options.rateLimit && envelope.status === 'failed') {
        rateLimitOutcome = this.noteRateLimitStrikeInState(state, current, envelope.nodeId, this.now(), envelope.summary)
        ref.rateLimitedAt = this.now()
      } else if (!historical && current.rateLimit?.nodeId === envelope.nodeId) {
        // #80 审查 r2 m1：「同票同节点」连续口径——别的节点结算不能清掉本节点累计的限流计数。
        // #80 审查 r4 N1 / r5 N1：本轮若已按 429 计过 strike（rateLimitedAt），main 再补写同一轮
        // （工具层没有 rateLimit 参数）不能把连续计数清零，否则「补写一次 → 计数清零」让 3 次熔断被绕过。
        // 只有明确 completed（成功）才清零；其它普通轮次的 failed / blocked 结算仍按原口径清零。
        if (ref.rateLimitedAt === undefined || envelope.status === 'completed') {
          delete current.rateLimit
          delete ref.rateLimitedAt
        }
      }
      ticket = current
    })
    // #70 D2（M3-C）：record_result 在部署语义节点写入部署事实时，与 record_deploy 同一把尺子 ——
    // 带产物指纹时同样把实际部署 commit + SHA-256 追加进 docs/releases/<version>.md 的「上线执行记录」。
    if (verifiedDeploySha && verifiedDeployRev && !skipped && !historical) {
      const { state: afterResult } = await this.store.snapshot()
      const fresh = this.getTicket(afterResult, envelope.ticketId)
      const deployProject = afterResult.projects.find((p) => p.id === fresh.projectId)
      if (deployProject?.repoPath && isDeployStep(findStep(fresh.workflowSteps, envelope.nodeId))) {
        await this.appendReleaseDeployRecord(fresh, deployProject, verifiedDeployRev, verifiedDeploySha)
      }
    }
    // #30 R1 子任务终点：质量门禁通过且后面只剩交付节点 → 宿主直接收口为 done（不调任何工具），
    // 再对其父任务做一次 R3 自动推进评估（集成 + 质量验收）。
    if (!skipped && !historical && ticket.parentId && ticket.status === envelope.nodeId) {
      const { state } = await this.store.snapshot()
      const closeReason = subtaskCloseReason(this.getTicket(state, ticket.id), envelope.nodeId, envelope)
      if (closeReason) {
        try {
          ticket = await this.closeSubtask(ticket.id, closeReason)
          suggestedNext = { forward: [], backward: [] }
          await this.advanceParentIfReady(ticket.parentId!, { source: 'child-close' })
        } catch (error) {
          console.warn(
            `[alflow-workbench] 子任务收口失败：#${ticket.number} ${envelope.nodeId}：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    // 非 gate 节点 pass：自动流转到唯一下一节点；新节点的 dispatch 工作项随流转落盘。
    // 只改状态、不发消息；下一节点的子代理仍由 main 调 alflow_dispatch 创建。
    const passTargets = suggestedNext.forward.filter((target) =>
      outgoingEdges(ticket.status, ticket.workflowEdges).some(
        (edge) => edge.to === target && edge.kind !== 'reject',
      ),
    )
    if (
      envelope.status === 'completed' &&
      envelope.verdict === 'pass' &&
      !historical &&
      !skipped &&
      ticket.status === envelope.nodeId &&
      passTargets.length === 1
    ) {
      const next = passTargets[0]!
      const step = ticket.workflowSteps.find((s) => stepIdOf(s) === envelope.nodeId)
      if (step?.gate !== true) {
        try {
          const moved = await this.moveTicket({
            ticketId: ticket.id,
            to: next,
            actor: 'host',
            reason: '非 gate 节点 pass，自动流转到下一节点，等待宿主派发',
          })
          ticket = moved.ticket
          await this.markAutoAdvanced(ticket.id, {
            fromNodeId: envelope.nodeId,
            toNodeId: next,
            at: this.now(),
            deadlineAt: this.now() + AUTO_ADVANCE_DISPATCH_TIMEOUT_MS,
          })
        } catch (error) {
          console.warn(
            `[alflow-workbench] 自动推进失败：#${ticket.number} ${envelope.nodeId} → ${next}：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    // 门禁 / 多分支结果不会在上面自动 move；在同一结果链的尾部写入持久工作项，
    // 由宿主推进或生成明确决策，不再依赖 main 下一轮恰好记得调用工具。
    if (!skipped && !historical && ticket.status === envelope.nodeId) {
      await this.store.update((state) => {
        const current = this.getTicket(state, ticket.id)
        if (current.status !== envelope.nodeId) return
        const ref = current.nodeSessions?.[envelope.nodeId]
        if (!ref?.finishedAt) return
        const resultKey = `${ref.round}:${ref.finishedAt}`
        const edges = outgoingEdges(envelope.nodeId, current.workflowEdges).filter((edge) =>
          envelope.verdict === 'fail' ? edge.kind === 'reject' : edge.kind !== 'reject')
        const step = findStep(current.workflowSteps, envelope.nodeId)
        const risk = riskyWorkflowNode(current, step ?? undefined)
        if (envelope.verdict && edges.length === 1) {
          const targetNodeId = edges[0]!.to
          const targetStep = findStep(current.workflowSteps, targetNodeId)
          const destinationRisk = targetStep && !isHumanWorkflowGate(current, targetStep)
            ? riskyWorkflowNode(current, targetStep)
            : undefined
          if (destinationRisk) {
            pushWorkObligation(state, {
              ticket: current,
              kind: 'decision',
              nodeId: envelope.nodeId,
              dedupeKey: `decision:${current.id}:${envelope.nodeId}:${resultKey}:destination-risk`,
              reason: destinationRisk,
              now: this.now(),
            })
          } else {
            pushWorkObligation(state, {
              ticket: current,
              kind: 'advance',
              nodeId: envelope.nodeId,
              dedupeKey: `advance:${current.id}:${envelope.nodeId}:${resultKey}:${envelope.verdict}`,
              reason: envelope.verdict === 'pass' ? '当前轮已通过，等待宿主推进' : '当前轮未通过，等待宿主打回',
              targetNodeId,
              verdict: envelope.verdict,
              now: this.now(),
            })
          }
        } else if (!envelope.verdict && (envelope.status === 'failed' || ref.resultSource === 'fallback') && !risk) {
          // #80：429 限流不是「立即可用」的 recover —— 按连续次数走 1 / 2 / 4 / 8 分钟独立退避并带限流标记。
          const rateMark = rateLimitOutcome && !rateLimitOutcome.blocked ? rateLimitOutcome : undefined
          pushWorkObligation(state, {
            ticket: current,
            kind: 'recover',
            nodeId: envelope.nodeId,
            dedupeKey: `recover:${current.id}:${envelope.nodeId}:${resultKey}:failed`,
            reason: `当前轮执行失败：${envelope.summary.slice(0, 180)}`,
            now: this.now(),
            ...(rateMark
              ? {
                  availableAt: rateMark.retryAt,
                  rateLimit: { at: this.now(), strike: rateMark.strikes, retryAt: rateMark.retryAt },
                }
              : {}),
          })
        } else {
          pushWorkObligation(state, {
            ticket: current,
            kind: 'decision',
            nodeId: envelope.nodeId,
            dedupeKey: `decision:${current.id}:${envelope.nodeId}:${resultKey}:${envelope.verdict ?? envelope.status}`,
            reason: envelope.verdict
              ? '当前轮已有结论，但下一步不唯一，需要编排决定'
              : envelope.status === 'blocked' && envelope.questions?.length
                ? '子代理提出问题，等待用户回复'
                : `当前轮结果为 ${envelope.status}，需要编排决定下一步`,
            now: this.now(),
          })
        }
      })
    }
    return { ticket, suggestedNext, ...(skipped ? { skipped: true } : {}), ...(resultSource ? { resultSource } : {}) }
  }

  /**
   * 发布准备：只构建正式产物、生成发布计划，不修改真实服务器，也不发布 App。
   * 计划绑定 main commit、staging 回归、正式目标和全部产物 hash，用户审批后再由 host 执行。
   */
  async prepareReleasePlan(
    ticketId: string,
    actor = 'main',
    options: { mainOverrideReason?: string } = {},
  ): Promise<Ticket> {
    const mainOverrideReason = normalizeMainOverrideReason(actor, options.mainOverrideReason)
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const step = findStep(ticket.workflowSteps, ticket.status)
    if (!step?.requiresReleasePlan) throw new ServiceError('当前节点不是发布准备节点。', 409, 'not_release_plan_node')
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    if (!ticket.mergedRev) throw new ServiceError('还没有已合并的 main commit，不能准备正式发布。', 409, 'merge_record_required')
    const regression = ticket.stagingRegression
    if (!regression || regression.verdict !== 'pass' || regression.commit !== ticket.mergedRev) {
      if (!mainOverrideReason) {
        throw new ServiceError('测试服务器回归尚未针对当前 main commit 通过。', 409, 'staging_regression_required')
      }
    }
    const targets = project.delivery?.targets.filter((t) => t.environment === 'production') ?? []
    if (!targets.length) {
      throw new ServiceError('项目没有配置正式发布目标（environment=production），不能生成发布计划。', 422, 'production_targets_missing')
    }
    if (!ticket.worktree) throw new ServiceError('发布准备需要工单 worktree 来构建正式产物。', 422, 'worktree_missing')

    const planned: import('./types').ReleaseTargetPlan[] = []
    for (const target of targets) {
      const isApp = target.kind === 'android' || target.kind === 'ios'
      let build = target.buildProfile ? project.delivery?.buildProfiles?.[target.buildProfile] : undefined
      if (isApp && !build) {
        throw new ServiceError(
          `App 正式目标 ${target.label || target.id} 缺少独立 release 构建配置（buildProfile=${target.buildProfile || '未设置'}）。禁止复用 debug 测试包正式发版。`,
          422,
          'production_build_profile_missing',
        )
      }
      if (!build && !isApp) build = undefined
      let artifactPath: string | undefined
      let artifactHash: string | undefined
      let versionName: string | undefined
      let versionCode: number | undefined
      let signingFingerprint: string | undefined
      if (build?.command?.trim()) await runShell(ticket.worktree.path, build.command.trim(), 1_200_000)
      const head = await runGit(ticket.worktree.path, ['rev-parse', 'HEAD']).catch(() => '')
      if (head !== ticket.mergedRev) {
        throw new ServiceError(
          `正式构建期间 HEAD ${head.slice(0, 12)} 与待发布 main ${ticket.mergedRev.slice(0, 12)} 不一致。`,
          409,
          'release_commit_changed',
        )
      }
      if (build?.artifact) {
        artifactPath = absolutePath(build.artifact) ? build.artifact : join(ticket.worktree.path, build.artifact)
        artifactHash = createHash('sha256').update(await readFile(artifactPath)).digest('hex')
      }
      const manifestPath = build?.manifestPath
        ? absolutePath(build.manifestPath)
          ? build.manifestPath
          : join(ticket.worktree.path, build.manifestPath)
        : undefined
      if (manifestPath) {
        try {
          const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>
          if (typeof manifest.versionName === 'string') versionName = manifest.versionName
          if (typeof manifest.versionCode === 'number') versionCode = manifest.versionCode
          if (typeof manifest.signingFingerprint === 'string') signingFingerprint = manifest.signingFingerprint
          if (artifactHash && typeof manifest.artifactHash === 'string' && manifest.artifactHash !== artifactHash) {
            throw new ServiceError('构建清单的 artifactHash 与实际产物不一致。', 409, 'release_artifact_mismatch')
          }
          if (typeof manifest.commit === 'string' && manifest.commit && manifest.commit !== ticket.mergedRev) {
            throw new ServiceError(`构建清单 commit ${manifest.commit.slice(0, 12)} 与 main commit 不一致。`, 409, 'release_commit_mismatch')
          }
        } catch (error) {
          if (error instanceof ServiceError) throw error
          throw new ServiceError(`读取正式构建清单失败：${error instanceof Error ? error.message : String(error)}`, 409, 'release_manifest_invalid')
        }
      } else if (build?.versionCommand?.trim()) {
        versionName = (await runShell(ticket.worktree.path, build.versionCommand.trim(), 60_000)).slice(0, 120)
      }
      if (isApp && (!artifactHash || !versionName || !versionCode)) {
        throw new ServiceError(
          `App 正式目标 ${target.label || target.id} 必须提供 artifactHash、versionName、versionCode；当前构建清单不完整。`,
          422,
          'release_metadata_incomplete',
        )
      }
      planned.push({
        targetId: target.id,
        kind: target.kind,
        label: target.label || target.id,
        environment: 'production',
        releaseMode: target.releaseMode || (isApp ? 'manual' : 'immediate'),
        ...(target.channel ? { channel: target.channel } : {}),
        ...(target.buildProfile ? { buildProfile: target.buildProfile } : {}),
        commit: ticket.mergedRev,
        ...(artifactPath ? { artifactPath } : {}),
        ...(artifactHash ? { artifactHash } : {}),
        ...(versionName ? { versionName } : {}),
        ...(versionCode !== undefined ? { versionCode } : {}),
        ...(signingFingerprint ? { signingFingerprint } : {}),
      })
    }
    const planBase = {
      commit: ticket.mergedRev,
      ...(regression ? { stagingRegressionId: regression.id } : {}),
      targets: [...planned].sort((a, b) => a.targetId.localeCompare(b.targetId)),
    }
    const hash = createHash('sha256').update(JSON.stringify(planBase)).digest('hex')
    let updated!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      current.release = {
        ...(current.release?.rollback ? { rollback: current.release.rollback } : {}),
        plan: {
          id: randomUUID(),
          ...planBase,
          createdAt: this.now(),
          hash,
        },
      }
      current.updatedAt = this.now()
      this.pushActivity(s, {
        ticketId,
        type: 'release',
        actor,
        text: `生成正式发布计划：${planned.map((t) => `${t.label}${t.versionName ? ` ${t.versionName}(${t.versionCode})` : ''}`).join('、')}；等待用户审批${mainOverrideReason ? `（main 授权覆盖：${mainOverrideReason}；绕过：staging_regression_required）` : ''}`,
        ...(mainOverrideReason
          ? { mainOverride: { reason: mainOverrideReason, bypassed: ['staging_regression_required'] } }
          : {}),
      })
      updated = current
    })
    return updated
  }

  /** 执行已批准的正式发布计划；main 的代为审批必须留下 overrideReason，Agent 不能伪造不存在的审批。 */
  async executeProductionRelease(
    ticketId: string,
    actor = 'release-broker',
    options: {
      beforeTarget?: (input: {
        ticketId: string
        projectId: string
        planId: string
        planHash: string
        commit: string
        target: DeliveryTarget
      }) => Promise<void>
      afterTarget?: (input: {
        ticketId: string
        targetId: string
        status: 'submitted' | 'waiting_external' | 'live' | 'failed'
        detail?: string
        error?: string
      }) => Promise<void>
    } = {},
  ): Promise<Ticket> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const plan = ticket.release?.plan
    const approval = ticket.release?.approval
    if (!project || !plan) throw new ServiceError('没有正式发布计划。', 409, 'release_plan_missing')
    if (!approval || approval.decision !== 'approved' || approval.planId !== plan.id || approval.planHash !== plan.hash) {
      throw new ServiceError('正式发布计划尚未得到用户批准，不能执行。', 403, 'release_approval_required')
    }
    const projectSecrets = (await this.secrets?.get(project.id).catch(() => ({}))) ?? {}
    const deploymentEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...partitionHostOnlySecrets(projectSecrets, state.settings?.syncEnabled === true).hostOnly,
    }
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      current.release = {
        ...(current.release ?? {}),
        execution: {
          planId: plan.id,
          planHash: plan.hash,
          status: 'running',
          startedAt: this.now(),
          targets: plan.targets.map((t) => ({ targetId: t.targetId, status: 'pending', at: this.now() })),
        },
      }
      this.pushActivity(s, { ticketId, type: 'release', actor, text: `开始执行已批准发布计划 ${plan.id}` })
    })

    const results: NonNullable<NonNullable<Ticket['release']>['execution']>['targets'] = []
    for (const planned of plan.targets) {
      const target = project.delivery?.targets.find((t) => t.id === planned.targetId)
      let status: 'submitted' | 'waiting_external' | 'live' | 'failed' = 'failed'
      let detail: string | undefined
      let error: string | undefined
      let externalStarted = false
      try {
        if (!target) throw new Error('项目里已找不到发布目标')
        const isWeb = target.kind === 'web' || target.kind === 'backend'
        if (isWeb) {
          if (!target.deployCommand?.trim()) throw new Error('正式服务器目标缺少 deployCommand')
          await options.beforeTarget?.({ ticketId, projectId: project.id, planId: plan.id, planHash: plan.hash, commit: plan.commit, target })
          externalStarted = true
          await runShell(ticket.worktree!.path, target.deployCommand.trim(), 1_200_000, deploymentEnv)
          await this.verifyTicketDelivery(ticketId, { actor, quiet: true })
          const after = (await this.store.snapshot()).state.tickets.find((t) => t.id === ticketId)
          const observed = after?.delivery?.targets?.[target.id]
          if (!observed || observed.status !== 'verified') throw new Error('部署后健康 / 版本验证未通过')
          status = 'live'
          detail = observed.evidence || '正式服务器部署并验证通过'
        } else {
          if (!target.publishCommand?.trim()) {
            status = 'waiting_external'
            detail = '等待用户在外部渠道上传 / 发布，并确认目标已 live'
          } else {
            await options.beforeTarget?.({ ticketId, projectId: project.id, planId: plan.id, planHash: plan.hash, commit: plan.commit, target })
            externalStarted = true
            await runShell(ticket.worktree!.path, target.publishCommand.trim(), 1_200_000, deploymentEnv)
            status = target.releaseMode === 'store' ? 'submitted' : 'live'
            detail = target.releaseMode === 'store' ? '已提交应用商店，等待审核 / 上架确认' : '正式分发命令执行成功'
          }
        }
      } catch (e) {
        status = 'failed'
        error = e instanceof Error ? e.message : String(e)
      }
      if (externalStarted) {
        await options.afterTarget?.({
          ticketId,
          targetId: planned.targetId,
          status,
          ...(detail ? { detail } : {}),
          ...(error ? { error } : {}),
        }).catch(() => undefined)
      }
      results.push({ targetId: planned.targetId, status, at: this.now(), ...(detail ? { detail } : {}), ...(error ? { error } : {}) })
    }
    const statuses = results.map((r) => r.status)
    const overall: NonNullable<NonNullable<Ticket['release']>['execution']>['status'] = statuses.includes('failed')
      ? 'failed'
      : statuses.every((s) => s === 'live')
        ? 'live'
        : 'waiting_external'
    let updated!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      const execution = current.release?.execution
      if (!execution) throw new ServiceError('发布执行状态丢失。', 500, 'release_execution_missing')
      execution.status = overall
      execution.targets = results
      if (overall !== 'waiting_external') execution.completedAt = this.now()
      current.updatedAt = this.now()
      this.pushActivity(s, {
        ticketId,
        type: 'release',
        actor,
        text: `正式发布执行结果：${results.map((r) => `${r.targetId}=${r.status}${r.error ? `(${r.error})` : ''}`).join('；')}`,
      })
      // #130：正式发布结果落定（live/failed）→ 生成/更新 user.release_result（staging/测试不生成）。
      this.reconcileInState(s)
      updated = current
    })
    return updated
  }

  /** 合并已进入共享 main 后的安全撤销：使用 git revert，禁止 reset 公共历史。 */
  async revertMergedCommit(
    ticketId: string,
    reason: string,
    actor = 'main',
  ): Promise<{ ticket: Ticket; revertRev: string; pushed: boolean; backupRef: string }> {
    if (this.recoveryInFlight.has(ticketId)) {
      throw new ServiceError('这张票已有恢复操作正在执行，请等待完成。', 409, 'recovery_in_progress')
    }
    this.recoveryInFlight.add(ticketId)
    try {
      return await this.revertMergedCommitUnlocked(ticketId, reason, actor)
    } finally {
      this.recoveryInFlight.delete(ticketId)
    }
  }

  private async revertMergedCommitUnlocked(
    ticketId: string,
    reason: string,
    actor: string,
  ): Promise<{ ticket: Ticket; revertRev: string; pushed: boolean; backupRef: string }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const step = findStep(ticket.workflowSteps, ticket.status)
    if (step?.recoveryKind !== 'merge-revert') {
      throw new ServiceError('当前节点不是“撤销合并”恢复节点。', 409, 'not_merge_revert_node')
    }
    if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库。', 422, 'repo_not_set')
    if (!ticket.mergedRev) throw new ServiceError('这张票没有已合并 commit，无需撤销。', 409, 'merge_record_missing')
    if (ticket.revertedAt) throw new ServiceError('这张票的合并已经撤销过。', 409, 'merge_already_reverted')
    const reasonText = String(reason ?? '').trim().slice(0, 1000)
    if (!reasonText) throw new ServiceError('撤销合并必须填写原因。', 422, 'revert_reason_required')
    const repoStatus = await worktreeStatus(project.repoPath)
    if (repoStatus.dirty) throw new ServiceError('主仓有未提交改动，先清理再撤销共享 main 合并。', 409, 'repo_dirty')
    const trunk = mainBranchOf(project)
    const onMain = await checkCommitOnMain({
      repoPath: project.repoPath,
      commit: ticket.mergedRev,
      mainBranch: trunk,
      fetchRemote: true,
    })
    if (!onMain.ok) {
      throw new ServiceError(`不能撤销：${onMain.reason ?? '合并提交不在共享主干上。'}`, 422, 'merge_not_on_main')
    }
    const parents = (await runGit(project.repoPath, ['rev-list', '--parents', '-n', '1', ticket.mergedRev])).split(/\s+/).slice(1)
    if (parents.length === 0) throw new ServiceError('无法读取合并提交父节点。', 422, 'merge_parent_missing')
    const originalBranch = await runGit(project.repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')
    let backupRef = ''
    let switchedToTrunk = false
    let revertRev = ''
    let pushed = false
    try {
      if (originalBranch !== trunk) {
        await runGit(project.repoPath, ['checkout', '-q', trunk])
        switchedToTrunk = true
      }
      if (onMain.hasOrigin) {
        const counts = (await runGit(project.repoPath, ['rev-list', '--left-right', '--count', `refs/heads/${trunk}...refs/remotes/origin/${trunk}`]))
          .split(/\s+/)
          .map(Number)
        const [localAhead, remoteAhead] = counts
        if ((localAhead ?? 0) > 0) {
          throw new Error(`本地 ${trunk} 有 ${localAhead} 个尚未推送的提交，不能用撤销操作把它们一起推到共享主干`)
        }
        if ((remoteAhead ?? 0) > 0) {
          await runGit(project.repoPath, ['merge', '--ff-only', '--quiet', `refs/remotes/origin/${trunk}`])
        }
      }
      const containsMerged = await runGit(project.repoPath, ['merge-base', '--is-ancestor', ticket.mergedRev, trunk])
        .then(() => true)
        .catch(() => false)
      if (!containsMerged) throw new Error(`合并提交 ${ticket.mergedRev.slice(0, 12)} 不在当前 ${trunk} 历史中`)
      backupRef = `refs/alflow/pre-revert/t-${ticket.number}-${this.now()}`
      await runGit(project.repoPath, ['update-ref', backupRef, 'HEAD'])
      const hasAuthor = await runGit(project.repoPath, ['config', 'user.email']).catch(() => '')
      const identity = hasAuthor ? [] : ['-c', 'user.name=AlFlow', '-c', 'user.email=alflow@local']
      const args = [
        ...identity,
        'revert',
        ...(parents.length > 1 ? ['-m', '1'] : []),
        '--no-edit',
        ticket.mergedRev,
      ]
      await runGit(project.repoPath, args)
      revertRev = await runGit(project.repoPath, ['rev-parse', 'HEAD'])
      if (onMain.hasOrigin) {
        await runGit(project.repoPath, ['push', 'origin', `HEAD:refs/heads/${trunk}`])
        pushed = true
      }
    } catch (error) {
      await runGit(project.repoPath, ['revert', '--abort']).catch(() => undefined)
      if (backupRef) await runGit(project.repoPath, ['reset', '--hard', backupRef]).catch(() => undefined)
      if (switchedToTrunk && originalBranch) await runGit(project.repoPath, ['checkout', '-q', originalBranch]).catch(() => undefined)
      throw new ServiceError(
        `撤销共享 main 合并失败，已恢复本地主仓：${error instanceof Error ? error.message : String(error)}`,
        502,
        'merge_revert_failed',
      )
    }
    let updated!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      current.revertedAt = this.now()
      current.revertedMergeRev = current.mergedRev
      current.revertRev = revertRev
      current.revertReason = reasonText
      current.updatedAt = this.now()
      this.pushActivity(s, {
        ticketId,
        type: 'merge',
        actor,
        text: `撤销合并：revert ${current.mergedRev!.slice(0, 12)} → ${revertRev.slice(0, 12)}${pushed ? `，已推送 origin/${trunk}` : '，仅本地提交'}；原因：${reasonText}`,
      })
      updated = current
    })
    return { ticket: updated, revertRev, pushed, backupRef }
  }

  /** 正式发布失败后的逐目标回滚；App 没有可靠安装回滚时明确标 unsupported。 */
  async rollbackProductionRelease(ticketId: string, reason: string, actor = 'main'): Promise<Ticket> {
    if (this.recoveryInFlight.has(ticketId)) {
      throw new ServiceError('这张票已有恢复操作正在执行，请等待完成。', 409, 'recovery_in_progress')
    }
    this.recoveryInFlight.add(ticketId)
    try {
      return await this.rollbackProductionReleaseUnlocked(ticketId, reason, actor)
    } finally {
      this.recoveryInFlight.delete(ticketId)
    }
  }

  private async rollbackProductionReleaseUnlocked(ticketId: string, reason: string, actor: string): Promise<Ticket> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const step = findStep(ticket.workflowSteps, ticket.status)
    const plan = ticket.release?.plan
    const execution = ticket.release?.execution
    if (step?.recoveryKind !== 'release-rollback') {
      throw new ServiceError('当前节点不是“回滚正式发布”恢复节点。', 409, 'not_release_rollback_node')
    }
    if (!project?.repoPath || !plan || !execution) {
      throw new ServiceError('没有可回滚的正式发布记录。', 409, 'release_execution_missing')
    }
    const reasonText = String(reason ?? '').trim().slice(0, 1000)
    if (!reasonText) throw new ServiceError('回滚正式发布必须填写原因。', 422, 'rollback_reason_required')
    const projectSecrets = (await this.secrets?.get(project.id).catch(() => ({}))) ?? {}
    const deploymentEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...partitionHostOnlySecrets(projectSecrets, state.settings?.syncEnabled === true).hostOnly,
    }
    const startedAt = this.now()
    const results: ReleaseRollbackTarget[] = []
    for (const planned of plan.targets) {
      const target = project.delivery?.targets.find((t) => t.id === planned.targetId)
      const ran = execution.targets.find((t) => t.targetId === planned.targetId && t.status !== 'pending')
      if (!target || !ran) continue
      const isApp = target.kind === 'android' || target.kind === 'ios'
      try {
        if (!target.rollbackCommand?.trim()) {
          results.push({
            targetId: target.id,
            status: isApp ? 'unsupported' : 'failed',
            at: this.now(),
            detail: isApp
              ? 'App 已安装版本通常不能回滚；应暂停商店分发 / 灰度，并使用服务端功能开关或发布新版本修复。'
              : '服务器目标未配置 rollbackCommand',
            ...(!isApp ? { error: 'rollback_command_missing' } : {}),
          })
          continue
        }
        await runShell(ticket.worktree?.path || project.repoPath, target.rollbackCommand.trim(), 1_200_000, deploymentEnv)
        if (!isApp) {
          await this.verifyTicketDelivery(ticketId, { actor, quiet: true })
          const after = (await this.store.snapshot()).state.tickets.find((t) => t.id === ticketId)
          const verified = after?.delivery?.targets?.[target.id]
          if (!verified || verified.status !== 'verified') throw new Error('回滚命令已执行，但健康 / 版本复验未通过')
          if (target.versionPath) {
            if (!verified.commit) throw new Error('回滚后版本接口没有返回可核对的 commit，无法确认实际运行版本')
            if (verified.commit.toLowerCase() === plan.commit.toLowerCase()) {
              throw new Error(`回滚后目标仍报告失败版本 ${plan.commit.slice(0, 12)}`)
            }
          }
        }
        results.push({
          targetId: target.id,
          status: isApp ? 'paused' : 'rolled_back',
          at: this.now(),
          detail: isApp ? '已执行 App 分发暂停 / 降级命令；已安装版本不会自动退回' : '回滚命令和健康 / 版本复验通过',
        })
      } catch (error) {
        results.push({
          targetId: target.id,
          status: 'failed',
          at: this.now(),
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    const statuses = results.map((r) => r.status)
    const overall = statuses.some((s) => s === 'failed')
      ? 'failed'
      : statuses.length > 0 && statuses.every((s) => s === 'rolled_back')
        ? 'rolled_back'
        : 'partial'
    let updated!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      current.release = {
        ...(current.release ?? {}),
        rollback: {
          id: randomUUID(),
          planId: plan.id,
          planHash: plan.hash,
          reason: reasonText,
          status: overall,
          startedAt,
          completedAt: this.now(),
          targets: results,
        },
      }
      current.updatedAt = this.now()
      this.pushActivity(s, {
        ticketId,
        type: 'release',
        actor,
        text: `正式发布回滚：${results.map((r) => `${r.targetId}=${r.status}`).join('；') || '没有已执行目标'}；原因：${reasonText}`,
      })
      updated = current
    })
    return updated
  }

  /** 应用商店审核 / 外部发布完成后，只能由用户确认目标已经 live（或失败）。 */
  async confirmReleaseTarget(
    ticketId: string,
    targetId: string,
    status: 'live' | 'failed',
    evidence = '',
  ): Promise<Ticket> {
    let updated!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      const execution = current.release?.execution
      const step = findStep(current.workflowSteps, current.status)
      const productionRelease = step?.deploymentScope === 'production'
        || step?.requiresReleaseLive === true
        || (step?.evidence === 'release' && step?.requiresReleaseApproval === true)
      if (!productionRelease) {
        throw new ServiceError('当前不在正式发布节点。', 409, 'not_production_release')
      }
      const target = execution?.targets.find((t) => t.targetId === targetId)
      if (!execution || !target) throw new ServiceError('发布目标不存在。', 404, 'release_target_not_found')
      if (target.status !== 'submitted' && target.status !== 'waiting_external') {
        throw new ServiceError('该目标当前不需要人工确认发布结果。', 409, 'release_target_not_waiting')
      }
      target.status = status
      target.at = this.now()
      target.detail = evidence.trim().slice(0, 2000) || (status === 'live' ? '用户确认已正式发布' : '用户确认发布失败')
      if (status === 'failed') target.error = target.detail
      execution.status = execution.targets.some((t) => t.status === 'failed')
        ? 'failed'
        : execution.targets.every((t) => t.status === 'live')
          ? 'live'
          : 'waiting_external'
      if (execution.status !== 'waiting_external') execution.completedAt = this.now()
      current.updatedAt = this.now()
      this.pushActivity(s, {
        ticketId,
        type: 'release',
        actor: 'user',
        text: `用户确认正式发布目标 ${targetId}：${status}${target.detail ? `（${target.detail}）` : ''}`,
      })
      // #130：外部发布结果确认后生成/更新正式发布结果消息。
      this.reconcileInState(s)
      updated = current
    })
    return updated
  }

  /**
   * D3 兜底用：已绑定子会话、还没回写的节点。
   * 默认只返回「当前节点 + 非终态票 + 未 superseded/interrupted」的可处理轮次；
   * includeHistorical / includeFinal 用于排查或清理，不参与提醒。
   */
  async listUnsettledNodeSessions(
    options: { olderThanMs?: number; now?: number; includeHistorical?: boolean; includeFinal?: boolean } = {},
  ): Promise<{ ticketId: string; nodeId: string; ref: NodeSessionRef }[]> {
    const now = options.now ?? this.now()
    const olderThanMs = options.olderThanMs ?? 0
    const { state } = await this.store.snapshot()
    const out: { ticketId: string; nodeId: string; ref: NodeSessionRef }[] = []
    for (const t of state.tickets) {
      if (t.archived) continue
      if (!options.includeFinal && isFinalStatus(t.status)) continue
      for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
        if (!ref.sessionId || ref.finishedAt) continue
        if (!options.includeHistorical && isOrphanNodeRound(t, nodeId, ref, state.activities)) continue
        if (ref.supersededAt || ref.interruptedAt) continue
        if (now - ref.startedAt >= olderThanMs) out.push({ ticketId: t.id, nodeId, ref })
      }
    }
    return out
  }

  /**
   * 孤儿轮次：open round 但票已终态、或节点已不是当前节点。用于清理，不产生用户提醒。
   * 未绑定（sessionId 为空）的轮次单独走 startup recovery 的 bind 通道，这里不列。
   */
  async listOrphanNodeSessions(
    options: { olderThanMs?: number; now?: number } = {},
  ): Promise<{ ticketId: string; nodeId: string; ref: NodeSessionRef }[]> {
    const now = options.now ?? this.now()
    const olderThanMs = options.olderThanMs ?? 0
    const { state } = await this.store.snapshot()
    const out: { ticketId: string; nodeId: string; ref: NodeSessionRef }[] = []
    for (const t of state.tickets) {
      if (t.archived) continue
      const final = isFinalStatus(t.status)
      for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
        if (!ref.sessionId || ref.finishedAt) continue
        if (ref.supersededAt || ref.interruptedAt) continue
        if (!final && !isOrphanNodeRound(t, nodeId, ref, state.activities)) continue
        if (now - ref.startedAt >= olderThanMs) out.push({ ticketId: t.id, nodeId, ref })
      }
    }
    return out
  }

  /**
   * #40 F4：该节点当前轮在「中断 / 无结果」时，本次进入内是否已有更早的已结算轮次（与 syncWorkObligations 同一口径）。
   * worker 在执行已入队的 recover（stopped / bind 类）前用它做二道防线，避免绕过 F4 重派。
   */
  async earlierSettledRoundThisVisit(ticketId: string, nodeId: string): Promise<{ round: number } | undefined> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    const current = ticket?.nodeSessions?.[nodeId]
    if (!ticket || !current) return undefined
    let enteredAt = ticket.createdAt
    for (const activity of state.activities) {
      if (activity.type !== 'transition' || activity.ticketId !== ticketId || activity.to !== nodeId) continue
      enteredAt = Math.max(enteredAt, activity.at)
    }
    const earlier = settledEarlierRoundThisVisit(ticket, nodeId, current, enteredAt)
    return earlier ? { round: earlier.round } : undefined
  }

  /** 已派发但还没绑定真实 session id 的轮次（sessionId 为空或 bindPending）。 */
  async listUnboundNodeSessions(
    options: { olderThanMs?: number; now?: number } = {},
  ): Promise<{ ticketId: string; nodeId: string; ref: NodeSessionRef }[]> {
    const now = options.now ?? this.now()
    const olderThanMs = options.olderThanMs ?? 0
    const { state } = await this.store.snapshot()
    const out: { ticketId: string; nodeId: string; ref: NodeSessionRef }[] = []
    for (const t of state.tickets) {
      if (t.archived || isFinalStatus(t.status)) continue
      for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
        if (nodeId !== t.status) continue
        if (ref.finishedAt || ref.supersededAt || ref.interruptedAt) continue
        if (ref.sessionId && !ref.bindPending) continue
        if (now - ref.startedAt >= olderThanMs) out.push({ ticketId: t.id, nodeId, ref })
      }
    }
    return out
  }

  /**
   * 已中断、但自动续跑没有接管（失败 / 没有标记）的当前节点轮次。
   * `listUnsettledNodeSessions` 会排除 interruptedAt，决策队列需要单独捞这一类，否则 auto-resume 失败后 main 看不到。
   */
  async listInterruptedNodeSessions(): Promise<{ ticketId: string; nodeId: string; ref: NodeSessionRef }[]> {
    const { state } = await this.store.snapshot()
    const out: { ticketId: string; nodeId: string; ref: NodeSessionRef }[] = []
    for (const t of state.tickets) {
      if (t.archived || isFinalStatus(t.status)) continue
      for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
        if (!ref?.interruptedAt || ref.finishedAt || ref.supersededAt) continue
        if (isOrphanNodeRound(t, nodeId, ref, state.activities)) continue
        // auto-resume 还在投递 / 已投递成功时由它负责；只有失败或没接管时才进 main 的决策队列。
        if (ref.autoResume && ref.autoResume.status !== 'failed') continue
        out.push({ ticketId: t.id, nodeId, ref })
      }
    }
    return out
  }

  /**
   * main 拿到子代理 id 之前兜底事件先到：按平台短名（subagent 的 name，通常就是 agentName）回填 sessionId。
   * 只填还没有 sessionId 的那一个；找不到返回 false。
   * agentName 里的票号是项目内编号，跨项目必然重名：平台没给 parentSessionId 时必须全库唯一命中才填（#40 R1）。
   */
  async bindNodeChildByAgentName(agentName: string, childSessionId: string, parentSessionId?: string): Promise<boolean> {
    if (!agentName || !childSessionId) return false
    let bound = false
    await this.store.update((state) => {
      const allowed = parentSessionId
        ? new Set(
            state.tickets
              .filter(
                (t) =>
                  t.sessionId === parentSessionId ||
                  this.isProjectMain(state.projects.find((p) => p.id === t.projectId), parentSessionId),
              )
              .map((t) => t.id),
          )
        : undefined
      const hits: Array<{ t: Ticket; nodeId: string; ref: NodeSessionRef }> = []
      for (const t of state.tickets) {
        if (allowed && !allowed.has(t.id)) continue
        for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
          if (ref.agentName === agentName && !ref.sessionId && !ref.finishedAt) hits.push({ t, nodeId, ref })
        }
      }
      // 有父会话时维持原行为（取第一条）；没有父会话时只有唯一命中才填，多条不改。
      const hit = parentSessionId ? hits[0] : hits.length === 1 ? hits[0] : undefined
      if (!hit) return
      const { t, nodeId, ref } = hit
      if (isShortAgentName(childSessionId)) {
        ref.sessionId = ''
        ref.bindPending = true
        t.updatedAt = this.now()
        return
      }
      ref.sessionId = childSessionId
      delete ref.bindPending
      resolveBindingInbox(state, t.id, nodeId, ref.round)
      t.updatedAt = this.now()
      bound = true
    })
    return bound
  }

  /**
   * #40 F1/F2 共用的落库动作：把一个真实子会话挂到轮次上。旧 id（非空且不同）追加进 sessionAliases（审计），
   * 清 bindPending / 未绑定残留状态，收掉重叠的 dispatch / recover 工作项。返回被替换的旧 id。
   */
  private attachChildSessionInState(
    state: Store,
    ticket: Ticket,
    nodeId: string,
    ref: NodeSessionRef,
    childSessionId: string,
  ): string | undefined {
    const previous = ref.sessionId && ref.sessionId !== childSessionId ? ref.sessionId : undefined
    if (previous) {
      const aliases = Array.isArray(ref.sessionAliases) ? [...ref.sessionAliases] : []
      if (!aliases.includes(previous)) aliases.push(previous)
      ref.sessionAliases = aliases.slice(-8)
    }
    ref.sessionId = childSessionId
    delete ref.bindPending
    if (ref.state === 'unbound') ref.state = 'running'
    if (ref.hostDispatchError?.includes('未绑定真实会话')) delete ref.hostDispatchError
    resolveBindingInbox(state, ticket.id, nodeId, ref.round)
    // 与 bindNodeChild 同口径：绑定成功即收掉同票同节点的 dispatch / recover 意图，旧项不得稍后再醒过来重派。
    for (const item of state.obligations ?? []) {
      if (item.ticketId !== ticket.id || item.nodeId !== nodeId || item.state === 'done') continue
      if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
      delete item.leasedBy
      delete item.leaseUntil
      item.state = 'done'
      item.completedAt = this.now()
      item.updatedAt = this.now()
      item.closedReason = 'bound'
    }
    ticket.updatedAt = this.now()
    return previous
  }

  /**
   * #40 F1：回写时按血缘认领当前轮。调用方（节点子代理的真实会话）还没绑定在任何轮次上时，
   * 由工具层先用平台子代理目录证明它确实是本票编排会话派出的后代，再调这里把当前轮改绑到它。
   * - 目标必须是该节点的当前轮（未 finishedAt / supersededAt / interruptedAt）；
   * - 已有绑定且绑定会话仍存活 → 不改绑（isBoundAlive 缺省按存活处理，拿不到证据不放宽）；
   * - 改绑成功：旧 id 记入 sessionAliases，写活动流「按血缘认领」。
   */
  async adoptNodeChildSession(input: {
    ticketId: string
    nodeId: string
    childSessionId: string
    reason: 'lineage' | 'end-event'
    /** end-event：平台短名必须等于本轮 agentName（防跨轮次 / 跨节点误纠绑）。 */
    agentName?: string
    isBoundAlive?: (sessionId: string) => boolean
    requireCurrentNode?: boolean
  }): Promise<{ outcome: NodeChildAdoptionOutcome; previousSessionId?: string; round?: number }> {
    if (!input.childSessionId || isShortAgentName(input.childSessionId)) return { outcome: 'short_name' }
    let result: { outcome: NodeChildAdoptionOutcome; previousSessionId?: string; round?: number } = { outcome: 'not_current' }
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      if (current.archived) return
      if (input.requireCurrentNode && current.status !== input.nodeId) return
      const ref = current.nodeSessions?.[input.nodeId]
      if (!ref || ref.finishedAt || ref.supersededAt || ref.interruptedAt) return
      if (input.agentName !== undefined && ref.agentName !== input.agentName) {
        result = { outcome: 'name_mismatch', round: ref.round }
        return
      }
      if (ref.sessionId === input.childSessionId) {
        if (ref.bindPending) delete ref.bindPending
        result = { outcome: 'already', round: ref.round }
        return
      }
      if (ref.sessionId && (input.isBoundAlive?.(ref.sessionId) ?? true)) {
        result = { outcome: 'bound_alive', round: ref.round }
        return
      }
      const previous = this.attachChildSessionInState(state, current, input.nodeId, ref, input.childSessionId)
      if (previous) {
        this.pushActivity(state, {
          ticketId: current.id,
          type: 'comment',
          from: input.nodeId,
          actor: 'host',
          round: ref.round,
          nodeId: input.nodeId,
          text:
            `节点「${input.nodeId}」第 ${ref.round} 轮按${input.reason === 'lineage' ? '血缘认领' : '结束事件'}纠正绑定：` +
            `${shortSessionId(previous)} → ${shortSessionId(input.childSessionId)}（旧 id 已记入 sessionAliases，仅审计用）。`,
        })
      }
      result = { outcome: 'adopted', previousSessionId: previous, round: ref.round }
    })
    return result
  }

  /**
   * #40 F2：subagent/end 的 id 不匹配任何未结算轮次时，按平台短名 = 当前轮 agentName 纠正确绑。
   * 与 bindNodeChildByAgentName 同款父会话校验：parentSessionId 给了就只在该编排会话 / main 的票里找；
   * 只认当前轮；已绑定的会话仍存活时不改绑。
   * 平台没给 parentSessionId 时 agentName 可能跨项目重名（票号是项目内编号）：先收集全部命中，唯一才改绑；
   * 多条 → `ambiguous`，每张命中票写一条 warn 活动，不改绑不结算（#40 R1）。
   */
  async adoptNodeChildSessionByAgentName(input: {
    agentName: string
    childSessionId: string
    parentSessionId?: string
    isBoundAlive?: (sessionId: string) => boolean
  }): Promise<{ outcome: NodeChildAdoptionOutcome; previousSessionId?: string; ticketId?: string; nodeId?: string; round?: number }> {
    if (!input.agentName || !input.childSessionId || isShortAgentName(input.childSessionId)) return { outcome: 'short_name' }
    let result: { outcome: NodeChildAdoptionOutcome; previousSessionId?: string; ticketId?: string; nodeId?: string; round?: number } = {
      outcome: 'not_current',
    }
    await this.store.update((state) => {
      const allowed = input.parentSessionId
        ? new Set(
            state.tickets
              .filter(
                (t) =>
                  t.sessionId === input.parentSessionId ||
                  this.isProjectMain(state.projects.find((p) => p.id === t.projectId), input.parentSessionId),
              )
              .map((t) => t.id),
          )
        : undefined
      const hits: Array<{ t: Ticket; nodeId: string; ref: NodeSessionRef }> = []
      for (const t of state.tickets) {
        if (t.archived) continue
        if (allowed && !allowed.has(t.id)) continue
        for (const [nodeId, ref] of Object.entries(t.nodeSessions ?? {})) {
          if (ref.agentName !== input.agentName || ref.finishedAt || ref.supersededAt || ref.interruptedAt) continue
          if (ref.sessionId === input.childSessionId) {
            result = { outcome: 'already', ticketId: t.id, nodeId, round: ref.round }
            return
          }
          if (ref.sessionId && (input.isBoundAlive?.(ref.sessionId) ?? true)) {
            if (result.outcome === 'not_current') result = { outcome: 'bound_alive', ticketId: t.id, nodeId, round: ref.round }
            continue
          }
          hits.push({ t, nodeId, ref })
        }
      }
      const hit = input.parentSessionId ? hits[0] : hits.length === 1 ? hits[0] : undefined
      if (!hit) {
        if (!input.parentSessionId && hits.length > 1) {
          for (const { t, nodeId, ref } of hits) {
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              from: nodeId,
              actor: 'host',
              round: ref.round,
              nodeId,
              text:
                `结束事件的子代理短名「${input.agentName}」（${shortSessionId(input.childSessionId)}）没有父会话，` +
                `且在 ${hits.length} 张票的当前轮命中（票号是项目内编号，跨项目会重名）：不纠正绑定、不结算，等待该轮自己的回写。`,
            })
            t.updatedAt = this.now()
          }
          result = { outcome: 'ambiguous', ticketId: hits[0]!.t.id, nodeId: hits[0]!.nodeId, round: hits[0]!.ref.round }
        }
        return
      }
      const { t, nodeId, ref } = hit
      const previous = this.attachChildSessionInState(state, t, nodeId, ref, input.childSessionId)
      if (previous) {
        this.pushActivity(state, {
          ticketId: t.id,
          type: 'comment',
          from: nodeId,
          actor: 'host',
          round: ref.round,
          nodeId,
          text:
            `节点「${nodeId}」第 ${ref.round} 轮按结束事件纠正绑定：${shortSessionId(previous)} → ` +
            `${shortSessionId(input.childSessionId)}（旧 id 已记入 sessionAliases，仅审计用）。`,
        })
      }
      result = { outcome: 'adopted', previousSessionId: previous, ticketId: t.id, nodeId, round: ref.round }
    })
    return result
  }

  /**
   * D3 兜底解析不到 ALFLOW_RESULT：记一条「需用户决策」收件箱提醒，让 main / 用户手动回写。
   * 按 ticket + node + round + reason 去重（跨已读状态）；同一轮同一原因只留一条。
   */
  async notifyResultMissing(
    ticketId: string,
    nodeId: string,
    agentName?: string,
    options: { round?: number; reason?: string; detail?: string; reopenRead?: boolean } = {},
  ): Promise<InboxEvent | undefined> {
    let created: InboxEvent | undefined
    await this.store.update((state) => {
      const t = this.getTicket(state, ticketId)
      state.inbox ??= []
      const reason = options.reason?.trim() || 'missing_result'
      const round = options.round ?? t.nodeSessions?.[nodeId]?.round
      const dedupeKey = `${ticketId}:${nodeId}:${round ?? 'latest'}:${reason}`
      const existing = state.inbox.find((e) => e.dedupeKey === dedupeKey)
      // #130：结果缺失/需回写归 main 队列（main.result_missing），不产生用户待办；同 fact 更新不新增双条。
      created = appendMessageToState(state, {
        messageType: 'main.result_missing',
        factKey: dedupeKey,
        ticketId,
        ticketNumber: t.number,
        projectId: t.projectId,
        nodeId,
        ...(round !== undefined ? { round } : {}),
        title: '子代理结果缺失，需要处理',
        actor: 'host',
        detail:
          options.detail?.trim() ||
          `子代理「${agentName ?? nodeId}」已结束但没有可解析的 ALFLOW_RESULT，编排会话也未回写；请在编排会话调用 alflow_record_result，或在任务详情里手动处理。`,
        producer: 'notifyResultMissing',
        reopen: true,
        createdAt: this.now(),
      } as MessageRecordInput, this.now())
      void existing
    })
    return created
  }

  activitiesOf(state: Store, ticketId: string): Activity[] {
    return state.activities.filter((a) => a.ticketId === ticketId).sort((a, b) => a.at - b.at)
  }

  // ── 内部 ──

  private pushActivity(
    state: Store,
    input: {
      ticketId?: string
      projectId?: string
      type: Activity['type']
      from?: string
      to?: string
      actor: string
      actorDeviceId?: string
      actorDeviceName?: string
      /** M-S2：发起这条活动的会话 id；只在新工具写的活动上带。 */
      actorSessionId?: string
      text: string
      source?: 'fallback'
      round?: number
      nodeId?: string
      replyCommandId?: string
      deliveryMethod?: Activity['deliveryMethod']
      mainOverride?: Activity['mainOverride']
      /** 仅 result 活动：本轮声明的产出（#21）。 */
      outputs?: string[]
    },
  ): Activity {
    if (!input.ticketId && !input.projectId) throw new ServiceError('活动必须关联任务或项目。', 500, 'activity_scope')
    const activity: Activity = {
      id: randomUUID(),
      ticketId: input.ticketId,
      projectId: input.projectId,
      type: input.type,
      from: input.from,
      to: input.to,
      actor: input.actor,
      ...(input.actorDeviceId ? { actorDeviceId: input.actorDeviceId } : {}),
      ...(input.actorDeviceName ? { actorDeviceName: input.actorDeviceName } : {}),
      ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
      text: input.text,
      at: this.now(),
      ...(input.round !== undefined ? { round: input.round } : {}),
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.replyCommandId ? { replyCommandId: input.replyCommandId } : {}),
      ...(input.deliveryMethod ? { deliveryMethod: input.deliveryMethod } : {}),
      ...(input.source ? { source: input.source } : {}),
      ...(input.mainOverride ? { mainOverride: input.mainOverride } : {}),
      ...(input.outputs ? { outputs: input.outputs } : {}),
    }
    state.activities.push(activity)
    // 每票只留最近 N 条，避免文档无限膨胀。
    // 项目级活动（secret 审计）每项目留 100 条。
    const cap = input.ticketId ? ACTIVITY_PER_TICKET : 100
    const mine = state.activities.filter((a) => (input.ticketId ? a.ticketId === input.ticketId : a.projectId === input.projectId))
    if (mine.length > cap) {
      const drop = new Set(mine.slice(0, mine.length - cap).map((a) => a.id))
      state.activities = state.activities.filter((a) => !drop.has(a.id))
    }
    return activity
  }
}

/** 申请参数：要什么设备 / 要不要线上。 */
export interface EnvRequest {
  device: 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none'
  online: boolean
}

/** 租约摘要（活动流 / 收件箱用）：端口 / 库 / 设备 / 线上。 */
export function describeLease(lease: EnvLease): string {
  const parts: string[] = []
  for (const service of lease.services ?? []) parts.push(`${service.name}:${service.port}`)
  if (parts.length) parts.unshift(`端口 ${parts.join('、')}`)
  if (lease.db) parts.push(`库 ${lease.db.name}`)
  if (lease.device) {
    const d = lease.device
    parts.push(`设备 ${d.kind}${d.serial ? ` ${d.serial}` : d.udid ? ` ${d.udid}` : d.avdName ? ` ${d.avdName}` : ''}`)
  }
  if (lease.online) parts.push(`线上 ${lease.online.name}`)
  return parts.length ? parts.join('；') : '（无资源）'
}

function describeTemplate(template: NonNullable<Project['envTemplate']>): string {
  const parts: string[] = []
  if (template.portPool) parts.push(`端口池 ${template.portPool.from}–${template.portPool.from + template.portPool.count - 1}`)
  if (template.services?.length) parts.push(`服务 ${template.services.map((s) => s.name).join('、')}`)
  if (template.db) parts.push(`库 ${template.db.kind}`)
  if (template.device) parts.push(`设备 ${template.device.kind}`)
  if (template.online) parts.push(`线上 ${template.online.name ?? 'production'}`)
  return parts.length ? parts.join('；') : '空'
}

function terminalReason(state: Store, ticketId: string): string {
  const t = state.tickets.find((x) => x.id === ticketId)
  if (!t) return '任务不存在'
  if (t.archived) return '任务已归档'
  if (isFinalStatus(t.status)) return `任务已 ${t.status}`
  return '空闲超过 24 小时'
}

/** 清理阈值：设置里的天数优先，否则默认 7 天。 */
function cleanupIdleMs(settings: WorkbenchSettings | undefined): number {
  const days = settings?.cleanupAfterDays
  return days && days >= MIN_CLEANUP_DAYS && days <= MAX_CLEANUP_DAYS ? days * 86_400_000 : CLEANUP_IDLE_MS
}

/** 可清理：已归档或终态，且达到清理天数无活动。 */
function isCleanupEligible(t: Ticket, now: number, idleMs: number): boolean {
  return (t.archived || isFinalStatus(t.status)) && now - t.updatedAt >= idleMs
}
