import { createHash, randomUUID } from 'node:crypto'
import { isAiIntervention, type AiIntervention, type BlockedReport } from './ai-intervention'
import {
  blockedFailureTitle,
  blockedFailureDetail,
  clampText as clampInterventionText,
  defaultAiDecisionText,
  invalidClassificationReason,
  judgeAiIntervention,
  normalizeBlockedReportInput,
  type AiDecisionClassification,
  type AiInterventionSource,
} from './ai-intervention-gate'
import { AI_INTERVENTION_LABEL, normalizeAiIntervention } from './ai-intervention'
import { exec, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mergeUsage } from './usage'
import { isReservedEffectId, notifyMessageHash } from './effect-ids'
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
  ENV_RETRY_BACKOFF_MINUTES,
  ENV_RETRY_MAX_ATTEMPTS,
  MIN_DISK_WARN_BYTES,
  MAX_DISK_CANDIDATES,
  MAX_DISK_ORPHANS,
  DEFAULT_WORKTREE_RETENTION_DAYS,
  normalizeWorktreeRetentionDays,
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
  STALE_GRACE_MS,
  STALE_RUNNING_EXPIRE_MS,
  UNBOUND_ROUND_EXPIRE_MS,
  NOTIFY_MERGE_WINDOW_MS,
  type Activity,
  type DiskUsageCandidate,
  type DiskUsagePayload,
  type AgentMessageKind,
  type EnvExclusiveResource,
  type InboxEvent,
  type InboxMigrationReport,
  type Project,
  type Store,
  type Ticket,
  type TaskEvidence,
  type TaskRuntimeSnapshot,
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
  type RemotePreviewRecord,
  type EnvFailureCategory,
  type EnvFailureInfo,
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
  type WorktreeGcCleaned,
  type WorktreeGcResult,
  type WorktreeGcSkipped,
  type WorktreeGcSkipReason,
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
  isHumanWorkflowGate,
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
import { autoSettleOf, deriveRoundOutcome, isRateLimitedRound, resultFromEvents, usageOf, type RoundEvent } from '../host/round-outcome'
import { checkImportedWorkflow } from './workflow-import'
import { autoFixWorkflow, inspectWorkflow } from './workflow-validator'
import { migrateWorkflowWorkspaces, projectScope, workflowInScope, PROJECT_SCOPE_PREFIX, WORKSPACE_LEGACY } from './workspace-scope'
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
import { localReleaseLockHolders } from './release-lock'
import { isReleaseVersionFormat } from './release-version'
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
  dirDiskUsage,
  excludePaths,
  isWorktree,
  moveWorktree,
  pruneWorktree,
  pruneWorktreeRegistrations,
  removeWorktree,
  removeWorktreeDir,
  setWorktreePolicy,
  syncBaseBranch,
  worktreeLockHeld,
  worktreePathForBranch,
  worktreeHeadDetached,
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
  remotePreviewBasePath,
  remotePreviewOnBodySent,
  remotePreviewOnBuildFail,
  remotePreviewOnBuildOk,
  remotePreviewOnCleaned,
  remotePreviewOnExpire,
  remotePreviewOnPaired,
  remotePreviewOnResponse,
  remotePreviewOnUploadIncompatible,
  remotePreviewOnWaitingResolved,
  remotePreviewStart,
} from './remote-preview'
import { remotePreviewArtifactExists, scanRemotePreviewArtifacts } from './remote-preview-scan'
import { listPreviewArtifactEntries, remotePreviewUploadUrl, uploadPreviewTar } from './remote-preview-upload'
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
    return `子任务 #${conflict.number} 分支并入父任务${repo}分支冲突（${conflict.files.join(', ') || conflict.branch}），本次合并已中止、主干不变。宿主下次自动推进时会重新集成并留置冲突；留置后在父任务${repo ? repo.trim() + ' ' : ''}worktree 改好文件，用 alflow_commit_worktree(${concludeArgs}) 收尾。若想先处理别的，可对父任务打回后再合并。`
  }
  return `集成冲突：子任务 #${conflict.number} 分支 ${conflict.branch} 并入父任务${repo}失败（${conflict.files.join(', ') || conflict.branch}）；请在父任务上派开发解决后用 alflow_commit_worktree(${concludeArgs}) 收尾`
}
/**
 * #166 父任务对账抑制当前节点派发的判定（syncWorkObligations 与陈旧 running 限流预检共用同一口径）：
 * 子任务全部终态、父任务还没进入交付节点，且
 * - 集成冲突 / 待集成 → 另有 decision 工作项交给 main 收尾，不派当前节点；或
 * - 当前节点在自动推进目标之前 → 产物会被自动推进取代；或
 * - 没有自动推进目标 → 另有「请手工流转」decision。
 * 当前节点就是自动推进目标（典型：父票已停在 qa-testing）时必须返回 false：否则派发项会被对账关闭为
 * superseded，而 advanceParentIfReady 又因 already_at_target 不推进 → QA 永不运行，父票静默卡死。
 * #169：目标之后的非交付节点（自定义流程 QA1 → QA2、QA 后的评审 / 开发等）同样必须返回 false——
 * 只按「当前节点 === 目标」判断会把走到 QA2 的父票再次关闭派发，且不像无目标那样推 decision，导致静默卡死；
 * 位置关系用 orderedFromEntry 判断（复用 subtask.ts 的同一套正向可达顺序）。
 */
function suppressParentCurrentDispatch(
  ticket: Pick<Ticket, 'status' | 'workflowSteps' | 'workflowEdges' | 'integration'>,
  children: readonly Pick<Ticket, 'status'>[],
): boolean {
  if (!children.length || parentInDelivery(ticket)) return false
  if (ticket.integration?.status === 'conflict' || ticket.integration?.status === 'deferred') return true
  const target = pickParentAdvanceTarget(ticket)
  if (!target) return true
  if (target === ticket.status) return false
  const ordered = orderedFromEntry(ticket)
  const currentIndex = ordered.indexOf(ticket.status)
  const targetIndex = ordered.indexOf(target)
  if (currentIndex < 0 || targetIndex < 0) return true
  return currentIndex < targetIndex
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
/** 流程模板内容（steps / edges / completionModes）的稳定序列化：用于 seed 判断模板是否真的变了。 */
function stableWorkflowContent(def: Pick<WorkflowDef, 'steps' | 'edges' | 'completionModes'>): string {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical)
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = Object.create(null)
      for (const key of Object.keys(value as Record<string, unknown>).sort()) {
        const item = (value as Record<string, unknown>)[key]
        if (item !== undefined) out[key] = canonical(item)
      }
      return out
    }
    return value
  }
  return JSON.stringify(canonical({
    steps: def.steps,
    edges: def.edges,
    completionModes: normalizeCompletionModes(def.completionModes),
  }))
}
/** #58：失败分类的中文标签（写进 env_failed.detail / lease.error）。 */
const ENV_FAILURE_CATEGORY_LABEL: Record<EnvFailureCategory, string> = {
  template_command: '模板命令失败',
  service_health: '服务健康检查失败',
  resource: '资源不可用',
  timeout: '开通超时',
}
/**
 * #158（R5-1）：模板 kind 变化（release ↔ 普通）的守卫。模板上只要有非终态票（含已归档——归档不是终态，
 * 取消归档不会重新检查 kind）就不能改 kind，否则存量普通票会被 retroactive 重分类成「无 releaseVersion、
 * 没取过发版锁、未过硬检查」的在途发版票。import / edit 抛 409 workflow_kind_in_use；内置升级按
 * seedBuiltinTemplates 的「跳过 + 告警」口调用前先自行判断。
 */
function assertWorkflowKindChangeAllowed(
  state: Pick<Store, 'tickets'>,
  existing: Pick<WorkflowDef, 'kind' | 'name'>,
  nextKind: WorkflowDef['kind'] | undefined,
  templateId: string,
): void {
  if ((nextKind === 'release') === (existing.kind === 'release')) return
  const inFlight = state.tickets.filter((t) => t.workflowId === templateId && !isFinalStatus(t.status))
  if (!inFlight.length) return
  // #158 审查 L1：按方向给文案——普通 → release 是「重分类成无版本 / 无锁的发版票」，
  // release → 普通是把在途发版票降级（脱离发版锁 / 版本检查），两者都要拦但原因不同。
  const impact = nextKind === 'release'
    ? '会把它们重分类成没有 releaseVersion、没取过发版锁的发版票（绕过版本硬检查与项目级发版锁）'
    : '会把在途发版票降级成普通票（脱离项目级发版锁与版本硬检查，释放 / 收口语义也随之改变）'
  throw new ServiceError(
    `流程「${existing.name}」上还有 ${inFlight.length} 张在途票（含已归档，待收口：#${inFlight.slice(0, 5).map((t) => t.number).join('、#')}${inFlight.length > 5 ? ' 等' : ''}），` +
      `不能修改 kind（release ↔ 普通）——${impact}。先收口这些票（done / cancelled），或新建一个模板。`,
    409,
    'workflow_kind_in_use',
  )
}

/**
 * #58：把开通失败格式化进 env_failed.detail（≤1000 码点）。
 * 分类 + step + 错误摘要优先，日志尾部截到剩余额度（有尾部时至少留 300 字）。
 */
export function formatEnvFailureDetail(error: string, failure?: EnvFailureInfo, options: { suffix?: string } = {}): string {
  if (!failure) return [...error].slice(0, 1000).join('')
  const suffix = options.suffix ? `\n${options.suffix}` : ''
  const tail = failure.logTail ? [...failure.logTail].slice(0, 2000).join('') : ''
  const tailHead = tail ? '\n日志尾部（已脱敏）：\n' : ''
  const fallbackSummary = error
    .split('\n日志尾部（已脱敏）')[0]!
    .replace(/；服务日志尾部（已脱敏）：.*$/s, '')
    .split('\n')[0]!
    .trim()
  const rawSummary = (failure.summary ?? fallbackSummary).replace(/\s+/g, ' ').trim()
  const summary = [...(rawSummary || '开通失败')].slice(0, 360).join('')
  let header = `测试环境开通失败［${ENV_FAILURE_CATEGORY_LABEL[failure.category]}］：${failure.step} — ${summary}`
  const fixed = [...tailHead].length + [...suffix].length
  const minTail = tail ? 300 : 0
  const headerBudget = Math.max(80, 1000 - fixed - minTail)
  if ([...header].length > headerBudget) header = `${[...header].slice(0, Math.max(1, headerBudget - 1)).join('')}…`
  const tailBudget = 1000 - [...header].length - fixed
  const clippedTail = tail && [...tail].length > tailBudget ? [...tail].slice(-Math.max(0, tailBudget)).join('') : tail
  return [...`${header}${tailHead}${clippedTail}${suffix}`].slice(0, 1000).join('')
}
/** #58：env_failed / env_ready 的 dedupeKey（写入与读取折叠共用同一口径）。缺 ticketId/projectId 时用事件 id 兜底，避免不同来源塌成同一个 key。 */
function envInboxKey(event: Pick<InboxEvent, 'id' | 'type' | 'dedupeKey' | 'ticketId' | 'projectId'>): string {
  return event.dedupeKey ?? `${event.type}:${event.ticketId ?? event.projectId ?? event.id}`
}
const ENV_INBOX_TYPES = new Set<InboxEvent['type']>(['env_failed', 'env_ready'])
/**
 * #58 F5：历史 env_failed / env_ready 在读取时按 key 折叠（不改写历史数据）。
 * count = Σ(count ?? 1)；lastAt = 最大 createdAt / lastAt；createdAt 取最早（排序不被反复失败顶到最上面）；
 * id 与 detail 取最新一条；全部底层事件已读才显示已读。
 */
function aggregateEnvInbox(events: InboxEvent[]): InboxEvent[] {
  const out: InboxEvent[] = []
  const groups = new Map<string, InboxEvent[]>()
  for (const event of events) {
    if (!ENV_INBOX_TYPES.has(event.type)) {
      out.push(event)
      continue
    }
    const key = envInboxKey(event)
    const list = groups.get(key)
    if (list) list.push(event)
    else groups.set(key, [event])
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      out.push(group[0]!)
      continue
    }
    const byTime = [...group].sort((a, b) => a.createdAt - b.createdAt)
    const latest = byTime.at(-1)!
    const createdAt = Math.min(...group.map((e) => e.createdAt))
    const lastAt = Math.max(...group.map((e) => (typeof e.lastAt === 'number' ? Math.max(e.lastAt, e.createdAt) : e.createdAt)))
    const count = group.reduce((sum, e) => sum + (typeof e.count === 'number' && e.count > 0 ? e.count : 1), 0)
    out.push({ ...latest, detail: latest.detail, createdAt, count, lastAt, read: group.every((e) => e.read) })
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}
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
/**
 * #54 R7：合并节点信封固定段落（authoritative）。存量票快照里的旧 agentPrompt 可能还写着
 * 「再 alflow_merge」，这一段在 launch prompt 末尾覆盖它；合并与 push 由宿主执行。
 */
export const MERGE_NODE_HOST_ENVELOPE = [
  '# 合并节点（宿主执行合并）',
  '',
  '- 合并与 push 由宿主在你回写 verdict=pass 后执行；你不需要也不能调用 `alflow_merge` / `alflow_record_merge`（会返回 `merge_reserved_by_host`）。',
  '- 你要做的：① `alflow_merge_check` 必须 `ok=true`（有 warnings 如「分支落后」也不能 pass）；② 在 worktree HEAD 重跑仓库规定的验证（与 QA / 用户验收同一 commit）；③ `alflow_record_node_result` 回写 `verdict=pass`，summary 写明 check 结论与验证命令；不通过回写 `verdict=fail` 并写明原因。',
  '- 禁止直接 `git merge` / `git push`，也不要替宿主合并。',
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
/** #54：合并节点判定（opens_pr / evidence=merge / requiresAcceptedCommit）；宿主 worker 也用它决定是否前置合并。 */
export function isMergeStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.opens_pr === true || step.evidence === 'merge' || step.requiresAcceptedCommit === true
}
function isDeployStep(step?: WorkflowStepDef | null): boolean {
  if (!step) return false
  return step.evidence === 'deploy'
    || step.deploymentScope === 'staging'
    || step.deploymentScope === 'production'
}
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
  if (step.requiresReleasePlan === true) return false
  const shipment = step.id === 'production-deploy'
    || step.id === 'production-smoke'
    || step.evidence === 'deploy'
    || step.deploymentScope === 'production'
    || step.requiresReleaseLive === true
    || step.requiresReleaseApproval === true
  if (shipment) return true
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
  if (target.kind === 'release') return true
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
  if (ticket.releaseApprovalRequired === true) return true
  if (ticket.release?.plan) return true
  const templateGoverned = workflows.some((workflow) => (
    workflow.templateId === ticket.workflowId
    && workflow.kind === 'release'
    && releaseApprovalGateIds(workflow.steps).length > 0
  ))
  if (templateGoverned) return true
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
  if (targetStep?.approvalBy === 'user' && targetStep.approvalKind === 'release') return false
  if (
    targetStep?.requiresReleasePlan === true
    && !releasePostApprovalNodeIds(ticket.workflowSteps, ticket.workflowEdges).has(target)
  ) return false
  const sourceStep = findStep(ticket.workflowSteps, ticket.status)
  const gates = releaseApprovalGateIds(ticket.workflowSteps)
  const targetOnApprovedSide = releasePostApprovalNodeIds(ticket.workflowSteps, ticket.workflowEdges).has(target)
    || isReleaseShipmentNode(targetStep)
    || isFinalStatus(target)
  if (edgeKind === 'reject') return targetOnApprovedSide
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
 * - 给部署语义节点（evidence:'deploy' / deploymentScope）新增 requiresReleasePlan:true（#147：会掩盖
 *   部署语义、让审批后判定失明）；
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
  // #147（#146 Scenario A 第二道）：部署语义 ⊕ requiresReleasePlan 是病态组合 —— #146 C2 让
  // isReleaseShipmentNode 对 requiresReleasePlan 节点返回 false，叠加部署语义后，该节点在下方边检查与
  // moveCrossesReleaseApprovalBoundary 两处都「失明」。只拦「引入」；current 同 id 节点原本就有的不拦。
  // 谓词只看语义字段：不按 id（#146 T12 给 production-deploy 加标志必须继续放行），不复用
  // isReleaseDeliveryStep（会把 rev6 合法 release-plan 的 evidence:'release' 误判为部署语义）。
  const hasDeploySemantics = (step: WorkflowStepDef) => step.evidence === 'deploy' || step.deploymentScope != null
  const currentStepById = new Map<string, WorkflowStepDef>()
  for (const step of current.steps ?? []) {
    const id = stepIdOf(step)
    if (id) currentStepById.set(id, step)
  }
  for (const step of next.steps ?? []) {
    const id = stepIdOf(step)
    if (!id || !(hasDeploySemantics(step) && step.requiresReleasePlan === true)) continue
    const before = currentStepById.get(id)
    if (before && hasDeploySemantics(before) && before.requiresReleasePlan === true) continue
    return `给部署语义节点「${id}」新增 requiresReleasePlan（会掩盖部署语义、让审批后判定失明）`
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
    if (kinds?.has(kind)) continue
    if (kind === 'reject') {
      if (post.has(edge.from)) continue
      return `${kinds ? '把发版审批' : '新增'}指向审批后 / 部署节点的 reject 边 ${edge.from} → ${edge.to}`
    }
    if (gateSet.has(edge.from) || post.has(edge.from)) continue
    return `新增绕过发版审批的直连边 ${edge.from} → ${edge.to}`
  }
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
import { ServiceError } from './service-error'
import { withMergeLocks } from '../git/merge-lock'
export { ServiceError }
/**
 * 调用方归属（安全审查 M-S2）。新工具只允许两类会话写它们声明的项目：
 * ① 该票的 owner 会话；② 绑定了该项目某张票的编排会话（ticket.sessionId）。
 * 解析不出会话 id → unidentified；别的项目的 main / 绑在别的项目票上的会话 → mismatch。
 */
export type CallerScope = 'release' | 'workflow' | 'automation' | 'ticket' | 'secret'
const CALLER_CODES: Record<CallerScope, { unidentified: string; mismatch: string }> = {
  release: { unidentified: 'release_caller_unidentified', mismatch: 'release_caller_project_mismatch' },
  workflow: { unidentified: 'workflow_caller_unidentified', mismatch: 'workflow_caller_project_mismatch' },
  automation: { unidentified: 'automation_caller_unidentified', mismatch: 'automation_caller_project_mismatch' },
  ticket: { unidentified: 'ticket_caller_unidentified', mismatch: 'ticket_not_owner' },
  secret: { unidentified: 'secret_caller_unidentified', mismatch: 'secret_caller_project_mismatch' },
}
/** 模板导入是全局资产、没有目标项目：调用方至少得是某张票的 owner / 创建者。 */
const IMPORT_CALLER_CODES = { unidentified: 'workflow_caller_unidentified', mismatch: 'workflow_caller_not_orchestrator' }
const CALLER_UNIDENTIFIED_MESSAGE = '无法确认调用会话，不能执行该操作；请在绑定了该任务的会话里调用。'
const CALLER_MISMATCH_MESSAGE = '只有该票的 owner 会话，或绑定了该项目某张任务的编排会话可以执行；当前会话不是这张票的 owner。'
/** 票级写工具的归属拒绝：当前会话不是这张票的 owner（认 sessionAliases 别名）。 */
export const TICKET_NOT_OWNER_MESSAGE = '只有这张票的 owner 会话可以执行该操作；其它会话只读，想改请用 alflow_reply_ticket 发消息，或由用户在面板改绑。'
const TICKET_NOT_OWNER_CODE = 'ticket_not_owner'
/**
 * 票归属判定的唯一事实：owner = ticket.sessionId（含同一对话恢复后的 sessionAliases 别名）。
 * creatorSessionId 只是创建记录，不等于 owner。
 */
export function isTicketOwner(ticket: Pick<Ticket, 'sessionId' | 'sessionAliases'> | undefined, sessionId: string | undefined): boolean {
  if (!ticket || !sessionId) return false
  if (ticket.sessionId === sessionId) return true
  return (ticket.sessionAliases ?? []).includes(sessionId)
}
/**
 * #114：活动 / 收件箱文案里的可读会话短 id。DSH 的会话 id 形如 `session-9bc778f9-…`，
 * 直接 slice(0, 8) 永远只会得到 `session-`；去掉前缀后再取 8 位。
 */
export const shortSessionId = (sessionId: string): string =>
  sessionId.replace(/^session-/, '').slice(0, 8)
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
/** #69：所有登记过的项目自动化会话 id（orchestratorSessionIds 用它排除自动化身份）。 */
export function automationSessionIds(state: Pick<Store, 'projects'>): Set<string> {
  const out = new Set<string>()
  for (const project of state.projects) {
    for (const automation of project.automations ?? []) if (automation.sessionId) out.add(automation.sessionId)
  }
  return out
}
/** #69 审计标签：「项目自动化会话 <短 id>」，与 main / 绑定会话区分。 */
export function automationSessionLabel(sessionId: string): string {
  return `项目自动化会话 ${shortSessionId(sessionId)}`
}
/** 活动文本里的来源后缀：「（由票 owner 会话 3f9a1c2e 发起）」；label 总是以会话短 id 结尾。 */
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
export function isWorkflowRegistered(project: Pick<Project, 'defaultWorkflowId' | 'workflowIds'>, workflowId: string): boolean {
  return workflowId === project.defaultWorkflowId || (project.workflowIds ?? []).includes(workflowId)
}

/** #112 R0 / #158 审查 M2：工具层在建票前的前置校验与领域层共用同一份文案（错误码一致）。 */
export const ROUTE_REQUIRED_MESSAGE =
  '建票必须给出路线 route={uiDesign, devKind}：要做界面就 uiDesign=true；开发走后端 / 前端 / 两边都走由 devKind 指定。需要改路线用 alflow_set_ticket_route。'
export const INVALID_ROUTE_MESSAGE = '路线 route 必须是 { uiDesign: boolean, devKind: backend | frontend | fullstack }。'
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
  const raw = (binding.mountPath?.trim() || binding.name).trim()
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.')
  const invalid = (reason: string) => new ServiceError(`关联仓库 ${binding.name} 的 mountPath ${reason}：${raw || '（空）'}`, 422, 'invalid_mount_path')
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
/** #136：接手环境未就绪的 main.result_missing 事实（新记录用 reason 精确匹配；旧记录按 factKey 后缀兼容）。 */
function isHandoffEnvironmentBlocker(e: Pick<InboxEvent, 'reason' | 'factKey'>): boolean {
  return e.reason === 'handoff_environment_required'
    || (e.reason === undefined && e.factKey?.endsWith(':handoff_environment_required') === true)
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
  /** #53：分支已在主干，本次未产生合并提交。 */
  alreadyMerged?: boolean
  containedBy?: string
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
  /** #112：本次 `alflow_record_deploy` 结算的 production-deploy 轮次（node 结算 / main-attested 代签结算）。 */
  roundSettled?: { round: number; by: 'node' | 'main-attested' }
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

/**
 * #148 F3：宽限期到了但结果仍未回写时，本轮是否有「完成证据」——有则转 main 代签，不自动重派。
 * - commit：只认本轮该子代理自己（actor === ref.agentName）在 startedAt 之后的 alflow_commit_worktree；
 * - merge / deploy / record_build：上一类节点工作已落地（merge、record_deploy、record_build 都写 deploy 活动）；
 *   merge / deploy 活动通常没有 nodeId（票级），有 nodeId / round 时必须与当前轮对得上。
 * 只看 at >= startedAt（进入本轮之后），既往轮次的证据不算。
 */
export function roundCompletionEvidence(
  state: Pick<Store, 'activities'>,
  ticketId: string,
  nodeId: string,
  ref: Pick<NodeSessionRef, 'round' | 'agentName' | 'startedAt'>,
): 'commit' | 'merge' | 'deploy' | 'record_build' | undefined {
  for (const activity of state.activities) {
    if (activity.ticketId !== ticketId || activity.at < ref.startedAt) continue
    if (activity.type === 'commit') {
      if (activity.actor === ref.agentName) return 'commit'
      continue
    }
    const type = activity.type as string
    if (type !== 'merge' && type !== 'deploy' && type !== 'record_build') continue
    if (activity.nodeId && activity.nodeId !== nodeId) continue
    if (activity.round !== undefined && activity.round !== ref.round) continue
    return type as 'merge' | 'deploy' | 'record_build'
  }
  return undefined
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
/** 待映射票的候选节点（同名 → 同角色 → 模板入口；≤3 个，按序去重）。 */
export interface NeedsMappingCandidate {
  nodeId: string
  title: string
  reason: 'same_name' | 'same_role' | 'entry'
  /** reason=same_role 时的角色 id。 */
  role?: string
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
  const hostChars = [...hostDetail]
  if (hostChars.length + 1 >= max) return `${hostChars.slice(0, max - 1).join('')}…`
  const rest = [...`${title}\n\n${message}`]
  const restRoom = Math.max(0, max - hostChars.length - 2)
  return `${hostDetail}\n${rest.slice(0, restRoom).join('')}…`
}

/** #161：运行中删除节点时受保护的节点（用户验收 / 发版审批 / 待发版 / 部署语义）。 */
function isProtectedWorkflowStep(step: WorkflowStepDef | null | undefined): boolean {
  if (!step) return false
  if (step.approvalBy === 'user') return true
  if (step.awaitingRelease || step.requiresReleasePlan || step.requiresReleaseApproval || step.requiresReleaseLive) return true
  if (step.evidence === 'deploy' || step.evidence === 'release' || step.evidence === 'merge') return true
  if (step.deploymentScope || step.recoveryKind) return true
  return false
}

/**
 * #161：受保护节点的「门禁语义」指纹。删除这些字段 / 把它们改成不等价的值，会让停在节点上的在途票
 * 静默失去用户验收、发版审批、待发版或部署语义（PRD F8.4：删除 / 改写成不等价语义须拒绝，零写入）。
 * 只比较这些语义字段：改名、改标题、改角色、改颜色等展示 / 分工调整不受影响。
 */
const PROTECTED_STEP_SEMANTIC_FIELDS = [
  'approvalBy',
  'approvalKind',
  'awaitingRelease',
  'requiresReleasePlan',
  'requiresReleaseApproval',
  'requiresReleaseLive',
  'evidence',
  'deploymentScope',
  'recoveryKind',
  'gate',
  'skippable',
] as const

function protectedStepSemanticsSignature(step: WorkflowStepDef): string {
  const record = step as unknown as Record<string, unknown>
  return PROTECTED_STEP_SEMANTIC_FIELDS
    .map((field) => `${field}=${JSON.stringify(record[field] ?? null)}`)
    .join('\u0000')
}

/**
 * #161：在途票停在受保护节点上、而本次编辑把该节点改写成不等价语义 → 返回违规清单。
 * 节点被删除的情况仍由删除路径的 protected_node_in_use 处理（这里只比较保留下来的节点）。
 */
function protectedWorkflowStepViolations(
  previous: WorkflowDef,
  next: WorkflowDef,
  tickets: readonly Ticket[],
): Array<{ stepId: string; ticketIds: string[]; ticketNumbers: number[] }> {
  const byStep = new Map<string, Ticket[]>()
  for (const ticket of tickets) {
    if (ticket.archived || isFinalStatus(ticket.status) || ticket.workflowId !== previous.templateId) continue
    const nodeId = ticket.status === 'blocked' ? ticket.blockedFrom : ticket.status
    if (!nodeId || isSystemState(nodeId)) continue
    const before = findStep(previous.steps, nodeId)
    if (!before || !isProtectedWorkflowStep(before)) continue
    const after = findStep(next.steps, nodeId)
    if (!after) continue
    if (protectedStepSemanticsSignature(before) === protectedStepSemanticsSignature(after)) continue
    const list = byStep.get(nodeId) ?? []
    list.push(ticket)
    byStep.set(nodeId, list)
  }
  return [...byStep.entries()].map(([stepId, list]) => ({
    stepId,
    ticketIds: list.map((ticket) => ticket.id),
    ticketNumbers: list.map((ticket) => ticket.number),
  }))
}

/**
 * #161：删除普通节点后的映射目标（在「编辑后」模板上解析）：
 * 1) 显式 migrateTo（必须存在于新模板）；2) 原模板上最早声明的 forward 后继（存在于新模板）；
 * 3) 原模板最早的前驱（存在于新模板）；4) 新流程入口。新模板没有任何节点时返回 undefined。
 */
function removedStepMappingTarget(
  removedId: string,
  previous: WorkflowDef,
  next: WorkflowDef,
  migrateTo?: string,
): string | undefined {
  const nextIds = new Set(stepIds(next))
  const requested = String(migrateTo ?? '').trim()
  if (requested && nextIds.has(requested)) return requested
  for (const edge of previous.edges ?? []) {
    if (edge.from === removedId && (edge.kind ?? 'forward') !== 'reject' && nextIds.has(edge.to)) return edge.to
  }
  for (const edge of previous.edges ?? []) {
    if (edge.to === removedId && (edge.kind ?? 'forward') !== 'reject' && nextIds.has(edge.from)) return edge.from
  }
  const entry = findStartStep(next.steps, next.edges)
  return entry ? stepIdOf(entry) || undefined : undefined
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
  /** #142：仓库级合并锁的等待上限（毫秒）；undefined 用 merge-lock 默认 10 分钟。 */
  private mergeLockWaitMs: number | undefined
  /** 同一张票的合并撤销 / 正式发布回滚都是不可并发的宿主副作用。 */
  private recoveryInFlight = new Set<string>()
  /** #70：本机设备身份（同步引擎注入）——main 租约设备信息 / 审批落票 deviceId / transition 的 actorDeviceId。未注入时（单测 / 纯本地）返回 undefined。 */
  private localDeviceIdResolver?: () => string | undefined | Promise<string | undefined>
  /** #70：设备名解析（同步引擎 deviceName），用于租约 / transition / lastTransition 的展示。 */
  private deviceNameResolver?: (deviceId: string) => Promise<string | undefined> | string | undefined
  /** #24 FR-3.1：内置保护的依据 = 随包模板 id 集合 ∪ store 的 builtin 标记；同步里内置标记只增不减。 */
  private builtinTemplateIds = new Set<string>(BUNDLED_WORKFLOW_IDS)
  /** #24 FR-3.3：set_builtin(false) 一次性放行（本次运行内有效，重启后 seed 会按随包 id 重新保护）。 */
  private builtinProtectionReleased = new Set<string>()
  /** #59：自动 GC 与 alflow_gc_worktrees 共用同一轮（单飞）；只有入参相同且非 dryRun 才复用同一结果。 */
  private gcInFlight?: { key: string; run: Promise<WorktreeGcResult> }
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
  /** #142：配置仓库级合并锁等待上限（默认 10 分钟，轮询 1.5s）。 */
  setMergeLockWaitMs(ms: number | undefined): void {
    this.mergeLockWaitMs = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : undefined
  }
  /** 仓库级合并锁统一出口：带上面配置的等待上限（未配置时用 merge-lock 默认 10 分钟）。 */
  private withMergeLocks<T>(
    repoPaths: string[],
    owner: { ticketId: string; ticketNumber?: number },
    fn: () => Promise<T>,
  ): Promise<T> {
    return withMergeLocks(repoPaths, owner, fn, this.mergeLockWaitMs === undefined ? {} : { waitMs: this.mergeLockWaitMs })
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
      if (options.replaceOutcome && before?.autoRecordedAt !== undefined && next.autoRecordedAt === undefined) {
        next.autoRecordedAt = before.autoRecordedAt
      }
      if (next.autoRecordedAt !== undefined) delete next.autoRecordError
      if (next.matchedAt !== undefined && before?.matchedAt !== undefined
        && before.expectedVersion === next.expectedVersion
        && before.observedVersion === next.observedVersion) {
        next.matchedAt = before.matchedAt
      }
      if (next.checkedAt === undefined) next.checkedAt = this.now()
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
      activity = this.pushActivity(state, {
        projectId,
        type: 'secret',
        actor,
        text: `secret ${parts.join('；')}（只记 key）`,
        ...(actorSessionId ? { actorSessionId } : {}),
      })
    })
    return { keys, activity }
  }
  /** 删除项目全部 secrets（UI 的「清空」；审计一条）。 */
  async deleteEnvSecrets(projectId: string, actor = 'user', actorSessionId?: string): Promise<{ deleted: boolean; activity: Activity }> {
    await this.assertSecretCallerActive(actorSessionId)
    if (!this.secrets) throw new ServiceError('宿主没有配置 secrets 存储。', 503, 'service_unavailable')
    let activity!: Activity
    await this.store.update(async (state) => {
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
  async createProject(input: {
    name: string
    description?: string
    workspaceId?: string
    /** #161：创建项目的会话（首会话自动加载 builder 的依据）。 */
    creatorSessionId?: string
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
      ...(input.creatorSessionId ? { creatorSessionId: input.creatorSessionId } : {}),
      repoPath: input.repoPath,
      gitRemoteUrl: input.gitRemoteUrl?.trim() || undefined,
      gitProvider: input.gitProvider,
      worktreesRoot,
      baseBranch: trunk,
      releaseBranch: trunk,
      ...(input.defaultWorkflowId ? { defaultWorkflowId: input.defaultWorkflowId } : {}),
      ...(normalizeWorkflowIds(input.workflowIds).length ? { workflowIds: normalizeWorkflowIds(input.workflowIds) } : {}),
      createdAt: now,
      archived: false,
    }
    await this.store.update((state) => {
      const scope = projectScope(project)
      // #161：新项目默认零模板；不再回退到全局数组第一个模板。显式给 default / workflowIds 时必须在项目作用域内存在。
      const requestedIds = [...new Set([
        ...(input.defaultWorkflowId ? [input.defaultWorkflowId] : []),
        ...normalizeWorkflowIds(input.workflowIds),
      ])]
      for (const id of requestedIds) {
        const template = state.workflows.find((w) => w.templateId === id)
        // 模板可能晚于项目导入（旧能力）；只有「存在但属于别的作用域」才拒绝，避免留下跨作用域悬挂引用。
        if (template && !workflowInScope(template, scope)) {
          throw new ServiceError(`流程模板「${id}」不属于这个项目的作用域；请先在本工作区导入 / 复制模板。`, 422, 'template_not_in_workspace')
        }
      }
      state.projects.push(project)
    })
    if (input.repoPath) {
      project = await this.refreshProjectRepositories(project.id).catch(() => project)
    }
    return project
  }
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
    /** #59：项目级 worktree 保留天数；传 null 恢复继承全局（settings.cleanupAfterDays / 7 天）。 */
    worktreeRetentionDays?: number | null
    /** #59：项目级磁盘告警阈值（字节）；传 null 恢复继承 settings.diskWarnBytes / 5 GiB。 */
    diskThresholdBytes?: number | null
    /** #161：会话直写项目配置时用于审计归属留痕（宿主面板命令不传）。 */
    actorSessionId?: string
  }): Promise<Project> {
    if (input.worktreeRetentionDays !== undefined && input.worktreeRetentionDays !== null
      && normalizeWorktreeRetentionDays(input.worktreeRetentionDays) === undefined) {
      throw new ServiceError('worktree 保留天数必须是 1–365 的整数。', 422, 'invalid_threshold')
    }
    if (input.diskThresholdBytes !== undefined && input.diskThresholdBytes !== null
      && normalizeDiskWarnBytes(input.diskThresholdBytes) === undefined) {
      throw new ServiceError(`磁盘阈值必须是不小于 ${MIN_DISK_WARN_BYTES} 字节（100 MiB）的整数。`, 422, 'invalid_threshold')
    }
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === input.id)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      // #161 安全审查 SB-1（第二道防线）：带调用会话的项目配置写入（env / repo / 阈值等）必须可作用于项目作用域。
      if (input.actorSessionId) {
        this.assertCallerInScope(state, input.actorSessionId, projectScope(current), 'workflow_caller_project_mismatch')
      }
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
        const previousScope = projectScope(current)
        const nextScope = projectScope({ id: current.id, workspaceId })
        if (nextScope !== previousScope) {
          // #161：不允许留下指向其它作用域 / 不存在的模板引用；无法安全迁移时拒绝并给可操作提示。
          const referenced = [...new Set([
            ...(current.defaultWorkflowId ? [current.defaultWorkflowId] : []),
            ...(current.workflowIds ?? []),
            ...(current.automations ?? []).map((item) => item.workflowId).filter((id): id is string => !!id),
          ])]
          for (const id of referenced) {
            const template = state.workflows.find((w) => w.templateId === id)
            if (!template || !workflowInScope(template, nextScope)) {
              throw new ServiceError(
                `项目当前引用的流程模板「${id}」不属于目标工作区；请先在本工作区导入 / 复制模板并重新登记，或先解除这些引用。`,
                409,
                'template_not_in_workspace',
              )
            }
          }
        }
        current.workspaceId = workspaceId
      }
      if (input.description !== undefined) current.description = input.description || undefined
      if (input.setupCommands !== undefined) {
        current.setupCommands = input.setupCommands.map((c) => c.trim()).filter(Boolean).slice(0, 50)
      }
      if (input.worktreeRetentionDays === null) delete current.worktreeRetentionDays
      else if (input.worktreeRetentionDays !== undefined) {
        current.worktreeRetentionDays = normalizeWorktreeRetentionDays(input.worktreeRetentionDays)!
      }
      if (input.diskThresholdBytes === null) delete current.diskThresholdBytes
      else if (input.diskThresholdBytes !== undefined) {
        current.diskThresholdBytes = normalizeDiskWarnBytes(input.diskThresholdBytes)!
      }
      project = current
      if (input.actorSessionId) {
        const changed = ['repoPath', 'gitRemoteUrl', 'gitProvider', 'worktreesRoot', 'baseBranch', 'releaseBranch', 'workspaceId', 'setupCommands', 'worktreeRetentionDays', 'diskThresholdBytes', 'name', 'description']
          .filter((key) => (input as Record<string, unknown>)[key] !== undefined)
        this.pushActivity(state, {
          projectId: current.id,
          type: 'env',
          actor: 'main',
          text: `更新项目配置：${changed.join('、') || '配置'}（会话直写，按工作区归属校验）`,
          actorSessionId: input.actorSessionId,
        })
      }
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
    /**
     * #69 / #163：项目自动化会话 id（事实来源 = project.automations[].sessionId）。
     * - 非空：登记为这条绑定的自动化会话（校验冲突）；
     * - 空串：只清空本条绑定的 sessionId（绑定保留）；
     * - undefined：保留同一 scheduleId 已有绑定的 sessionId（只改 workflowId 的再绑定不丢身份）。
     * 宿主命令 automation.bind 在未传时从 schedule 目录 target.sessionId 回退（§4.4 ③）。
     */
    sessionId?: string
  }): Promise<Project> {
    const scheduleId = String(input.scheduleId ?? '').trim().slice(0, 120)
    if (!scheduleId) throw new ServiceError('scheduleId 不能为空。', 422, 'invalid_schedule_id')
    // #69 QA r2 B-1'：面板命令入口的 sessionId 没有参数 schema，非字符串会被 String() 强转后落库；
    // 在服务层统一把非字符串拒掉，store 与快路径 Map 都不碰。
    if (input.sessionId !== undefined && typeof input.sessionId !== 'string') {
      throw new ServiceError('sessionId 必须是字符串（平台会话 id 原样）。', 422, 'invalid_session_id')
    }
    if (input.actorSessionId) await this.assertActorRoundActive(input.actorSessionId)
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === input.projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const origin = input.actorSessionId
        ? this.callerOriginInState(state, input.projectId, input.actorSessionId, 'automation')
        : undefined
      const existing = (current.automations ?? []).find((item) => item.scheduleId === scheduleId)
      const existingSessionId = existing?.sessionId
      const rest = (current.automations ?? []).filter((item) => item.scheduleId !== scheduleId)
      let nextSessionId: string | undefined
      if (!input.remove) {
        const workflowId = input.workflowId?.trim() || undefined
        if (workflowId && !isWorkflowRegistered(current, workflowId)) {
          throw new ServiceError(
            `项目没有登记流程「${workflowId}」，不能绑定自动化；先登记流程。`,
            422,
            'workflow_not_registered',
          )
        }
        nextSessionId = input.sessionId === undefined
          ? existingSessionId
          : String(input.sessionId).trim().slice(0, 128) || undefined
        if (input.sessionId !== undefined && nextSessionId) {
          if (AUDIT_CONTROL_CHARS.test(nextSessionId)) {
            throw new ServiceError('sessionId 不能包含换行或控制字符。', 422, 'invalid_session_id')
          }
          if (input.actorSessionId && nextSessionId === input.actorSessionId) {
            throw new ServiceError('不能把调用方自己登记为项目自动化会话。', 422, 'automation_session_conflict')
          }
          const other = state.projects.find(
            (p) => p.id !== input.projectId && (p.automations ?? []).some((a) => a.sessionId === nextSessionId),
          )
          if (other) {
            throw new ServiceError(
              `该会话已登记为项目「${other.name}」的项目自动化会话；一个会话至多登记给一个项目。`,
              422,
              'automation_session_conflict',
            )
          }
          // #163 §4.4：不得把任何票的当前 owner（含 sessionAliases）或节点子代理会话登记为自动化会话——
          // 那会把已有用户 / 编排会话降级为受限自动化身份。
          for (const ticket of state.tickets) {
            if (ticket.sessionId === nextSessionId || (ticket.sessionAliases ?? []).includes(nextSessionId)) {
              throw new ServiceError(
                `会话 ${shortSessionId(nextSessionId)} 是任务 #${ticket.number} 的 owner 会话，不能登记为项目自动化会话。`,
                422,
                'automation_session_conflict',
              )
            }
            const nodeRounds = [...Object.values(ticket.nodeSessions ?? {}), ...(ticket.nodeHistory ?? [])]
            if (nodeRounds.some((round) => round.sessionId === nextSessionId)) {
              throw new ServiceError(
                `会话 ${shortSessionId(nextSessionId)} 是任务 #${ticket.number} 的节点轮次子会话，不能登记为项目自动化会话。`,
                422,
                'automation_session_conflict',
              )
            }
          }
          // 同一项目的另一条绑定持有该会话 → 移到本条（换 schedule 重新绑定即替换）。
          for (const item of rest) if (item.sessionId === nextSessionId) delete item.sessionId
        }
        rest.push({
          scheduleId,
          ...(workflowId ? { workflowId } : {}),
          ...(input.title?.trim() ? { title: input.title.trim().slice(0, 200) } : {}),
          ...(nextSessionId ? { sessionId: nextSessionId } : {}),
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
          ? `自动化解绑：${scheduleId}${existingSessionId ? `，移除自动化会话 ${shortSessionId(existingSessionId)}` : ''}${originSuffix(origin)}`
          : `自动化绑定：${scheduleId}${input.workflowId?.trim() ? ` → 流程「${input.workflowId.trim()}」` : '（用项目默认流程）'}` +
              (nextSessionId
                ? `，自动化会话 ${shortSessionId(nextSessionId)}`
                : input.sessionId === '' && existingSessionId
                  ? `，已清除自动化会话 ${shortSessionId(existingSessionId)}`
                  : '，会话待登记（session_pending）') +
              originSuffix(origin),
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
  /** #161：记录首会话完整 builder 引导已注入一次（幂等；不覆盖已有记录）。 */
  async markBuilderOnboarding(projectId: string, sessionId?: string): Promise<void> {
    await this.store.update((state) => {
      const project = state.projects.find((p) => p.id === projectId)
      if (!project || project.builderOnboarding?.deliveredAt) return
      project.builderOnboarding = {
        ...(sessionId ? { sessionId } : {}),
        deliveredAt: this.now(),
      }
    })
  }
  /**
   * #161：存量流程模板按工作区迁移（启动自动 + 可单独调用）。
   * 先整库备份（有旧全局模板时），再在单个 store.update 内原子完成复制 / 引用改写 / 清全局库；
   * 迁移报告写入 settings 与 backups 目录下的 JSON 文件；幂等（版本化标记）。
   */
  async migrateWorkflowWorkspaces(): Promise<ReturnType<typeof migrateWorkflowWorkspaces>> {
    const { state } = await this.store.read()
    if ((state.settings?.workflowWorkspaceMigrationVersion ?? 0) >= 1) {
      const report = state.settings?.workflowWorkspaceMigrationReport
      return report
        ? { ...report, changed: false }
        : {
            version: 1,
            migratedAt: this.now(),
            changed: false,
            copies: [],
            droppedUnreferenced: [],
            rewrittenProjects: [],
            rewrittenTickets: [],
            missingReferences: [],
          }
    }
    const hasUnowned = state.workflows.some((w) => !w.workspaceId)
    if (hasUnowned) {
      try {
        await this.store.backup('pre-workflow-workspace-migration')
      } catch (error) {
        // #161 P2：迁移前必须备份。备份失败 → 不迁移、不写标记、不改任何引用（旧库原样保留，下次启动 / 重跑再迁移）。
        const detail = error instanceof Error ? error.message : String(error)
        console.warn('[alflow-workbench] 流程模板迁移前备份失败，已中止迁移：', detail)
        throw new ServiceError(
          `流程模板工作区迁移前备份失败，已中止迁移且未修改任何数据（${detail}）。请修复备份目录 / 磁盘空间后重试。`,
          503,
          'workflow_migration_backup_failed',
        )
      }
    }
    let report!: ReturnType<typeof migrateWorkflowWorkspaces>
    await this.store.update((draft) => {
      report = migrateWorkflowWorkspaces(draft, this.now())
    })
    // 迁移报告落文件，方便 QA / 排障直接查看（不写活动流、不涉及外部副作用）。
    try {
      const meta = await this.store.meta()
      const dir = join(meta.root, 'backups')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'workflow-workspace-migration-report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    } catch {
      // 报告文件写失败不影响迁移本身（报告也在 settings 中）。
    }
    return report
  }
  /**
   * #161：删除本工作区的一个模板（配额腾位 / 清理不再使用的模板）。
   * 被项目默认 / 登记 / 自动化引用，或在途票仍引用时安全拒绝并给可操作指引；无引用则删除并留痕。
   * 只允许调用方所属工作区；跨工作区零写入拒绝。
   */
  async deleteWorkflow(
    templateId: string,
    options: { actorSessionId?: string; workspaceId?: string; actor?: string } = {},
  ): Promise<{ ok: true; templateId: string; deleted: true; workspaceId?: string }> {
    const id = String(templateId ?? '').trim().slice(0, 120)
    if (!id) throw new ServiceError('templateId 不能为空。', 422, 'invalid_workflow_id')
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    await this.store.update((state) => {
      const index = state.workflows.findIndex((w) => w.templateId === id)
      if (index < 0) throw new ServiceError(`流程模板不存在：${id}`, 404, 'workflow_not_found')
      const current = state.workflows[index]!
      if (options.workspaceId && !current.workspaceId) {
        throw new ServiceError(
          `流程模板「${id}」还没有工作区归属（旧全局库遗留），请先迁移 / 重新导入到本工作区后再删除。`,
          409,
          'workflow_unowned',
        )
      }
      if (options.workspaceId && current.workspaceId && current.workspaceId !== options.workspaceId) {
        throw new ServiceError(`流程模板「${id}」属于其它工作区，不能删除。`, 403, 'workflow_other_workspace')
      }
      if (options.workspaceId && options.actorSessionId) {
        // #161 安全审查 SB-1：统一走 registry 硬边界 + 关联兜底（与工具层同一判定），跨工作区零写入。
        this.assertCallerInScope(state, options.actorSessionId, options.workspaceId, 'workflow_caller_project_mismatch')
      }
      const projectRefs = state.projects.filter((p) => (
        p.defaultWorkflowId === id || (p.workflowIds ?? []).includes(id) || (p.automations ?? []).some((a) => a.workflowId === id)
      ))
      const ticketRefs = state.tickets.filter((t) => !t.archived && !isFinalStatus(t.status) && t.workflowId === id)
      if (projectRefs.length || ticketRefs.length) {
        const parts: string[] = []
        if (projectRefs.length) parts.push(`项目引用：${projectRefs.map((p) => `「${p.name}」`).join('、')}`)
        if (ticketRefs.length) parts.push(`在途任务引用：${ticketRefs.map((t) => `#${t.number}`).join('、')}`)
        throw new ServiceError(
          `模板「${current.name}」（${id}）仍被使用，暂不能删除（${parts.join('；')}）。` +
            '请先把项目默认 / 登记 / 自动化绑定改到其它模板，或把这些在途任务迁移到其它流程后再删除。',
          409,
          'workflow_in_use',
          { templateId: id, projectIds: projectRefs.map((p) => p.id), ticketIds: ticketRefs.map((t) => t.id) },
        )
      }
      state.workflows.splice(index, 1)
      // #161 P2：删除在作用域内项目留痕；还没有项目时落 log 审计（不再因找不到项目而丢失审计）。
      this.recordWorkflowScopeAudit(
        state,
        current.workspaceId ?? options.workspaceId,
        `删除流程模板「${current.name}」（${id}）${options.workspaceId ? `，作用域 ${options.workspaceId}` : ''}`,
        { ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}) },
      )
    })
    return { ok: true, templateId: id, deleted: true, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) }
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
    {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, ticketId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (!project?.repoPath) throw new ServiceError('项目还没有绑定仓库路径（repoPath）。', 422, 'repo_not_set')
      // #161（main 对 PRD D6 的裁决）：本工作区 setup 命令属于环境操作，会话直接执行并留痕，
      // 不再要求 confirmSetup 用户确认。options.confirmSetup 保留为兼容字段但不再有门禁语义。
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
      current.repositoryWorktrees ??= {}
      for (const binding of project.repositories ?? []) {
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
        await pruneWorktreeRegistrations(binding.repoPath).catch(() => undefined)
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
          const explicitPath = layout === 'nested' && current.worktree
            ? join(current.worktree.path, mountPath)
            : join(subWorktreesRoot, project.id, `t-${current.number}-${binding.id}`)
          if (layout === 'nested' && current.worktree) {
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
      if (this.root && current.worktree) {
        const wt = current.worktree
        const allSecrets = (await this.secrets?.get(project.id).catch(() => ({}))) ?? {}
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
    // #161：配额按模板作用域独立计算（未归属的旧模板按兼容口径计入当前作用域）。
    const scope = candidate.workspaceId
    const inScope = (item: WorkflowDef): boolean => !scope || workflowInScope(item, scope)
    const before = state.workflows.filter(inScope)
    const beforeCount = before.length
    const beforeBytes = before.reduce((total, item) => total + workflowJsonBytes(item), 0)
    const others = before.filter((item) => !replacingId || item.templateId !== replacingId)
    const afterCount = others.length + 1
    const afterBytes = others.reduce((total, item) => total + workflowJsonBytes(item), 0) + workflowJsonBytes(candidate)
    const countBad = afterCount > WORKFLOW_LIBRARY_LIMITS.maxCount && afterCount > beforeCount
    const bytesBad = afterBytes > WORKFLOW_LIBRARY_LIMITS.maxBytes && afterBytes > beforeBytes
    if (!countBad && !bytesBad) return
    const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
    throw new ServiceError(
      `本工作区模板库已达上限：当前 ${beforeCount} 个 / ${mb(beforeBytes)}，加入后 ${afterCount} 个 / ${mb(afterBytes)}` +
        `（每个工作区上限 ${WORKFLOW_LIBRARY_LIMITS.maxCount} 个 / 2 MiB）。` +
        '可用 alflow_delete_workflow 删除不再使用的模板腾出名额，或精简模板内容。',
      413,
      'workflow_too_large',
    )
  }
  /** 这个模板此刻是否受内置保护：随包 id 集合 ∪ store.builtin，减去本次运行内 set_builtin(false) 放行的。 */
  private workflowBuiltinProtected(_templateId: string, _existing: WorkflowDef | undefined): boolean {
    // #161：模板按工作区归属，由用户与会话在初始化 / 运行中创建与调整；不再有内置模板保护。
    return false
  }
  /** #161：角色表 id（validator 用）；未注入时用内置角色兜底。 */
  private async workflowRoleIds(): Promise<string[] | undefined> {
    if (!this.roles) return undefined
    try {
      const list = await this.roles.list()
      const ids = list.map((role) => String((role as { id?: unknown }).id ?? '')).filter(Boolean)
      return ids.length ? ids : undefined
    } catch {
      return undefined
    }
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
    options: {
      overwrite?: boolean
      actorSessionId?: string
      /** #161 宿主解析出的调用方作用域（工具层必须传；宿主命令按项目 / workspaceId 解析）。 */
      workspaceId?: string
      /** 可选：导入后登记 / 默认目标项目（用于归属校验与活动）。 */
      projectId?: string
      strict?: boolean
      autoFix?: boolean
      expectedRevision?: number
    } = {},
  ): Promise<ValidationResult & {
    templateId: string
    overwritten: boolean
    revision?: number
    message: string
    ignoredTopLevelFields: string[]
    needsMapping: string[]
    refreshed: number
    workspaceId?: string
    validation?: ReturnType<typeof inspectWorkflow>
    fixes?: Array<{ code: string; description: string }>
  }> {
    const checked = checkImportedWorkflow(def)
    if (!checked.ok) {
      throw new ServiceError(checked.message, checked.code === 'workflow_too_large' ? 413 : 422, checked.code)
    }
    let normalized = structuredClone(checked.def)
    const ignoredTopLevelFields = checked.ignoredTopLevelFields ?? []
    let fixes: Array<{ code: string; description: string }> = []
    if (options.autoFix) {
      const fixed = autoFixWorkflow(normalized, { roles: await this.workflowRoleIds() })
      normalized = fixed.workflow
      fixes = fixed.fixes
    }
    let validation: ReturnType<typeof inspectWorkflow> | undefined
    if (options.strict || options.autoFix) {
      validation = inspectWorkflow(normalized, {
        mode: 'create',
        roles: await this.workflowRoleIds(),
        fixes,
      })
      if (!validation.ok) {
        const first = validation.errors[0]
        const detail = validation.errors.slice(0, 8).map((item) => (
          `${item.message}${item.suggestion ? ` ${item.suggestion}` : ''}`
        )).join('；')
        throw new ServiceError(`模板校验未通过：${detail}`, 422, first?.code ?? 'invalid_workflow', {
          errors: validation.errors,
        })
      }
    }
    const result = validateWorkflow(normalized)
    if (!result.ok) throw new ServiceError(`模板不合法：${result.errors.join('；')}`, 422, 'invalid_workflow')
    const templateId = normalized.templateId || randomUUID()
    let overwritten = false
    let revision: number | undefined
    let message = ''
    let needsMapping: string[] = []
    let refreshed = 0
    let assignedScope: string | undefined = options.workspaceId
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    await this.store.update((state) => {
      // #161：带明确作用域（工具 / 面板已按调用会话鉴权）时记录会话来源，不再要求是某张票的 owner；
      // 无作用域的内部直调保持旧的归属校验。
      const origin = options.actorSessionId
        ? (options.workspaceId ? `会话 ${shortSessionId(options.actorSessionId)}` : this.orchestratorOriginInState(state, options.actorSessionId))
        : undefined
      // #161：带作用域的服务层直调也必须证明调用会话属于该作用域（工具 / 面板之外的第二道防线）。
      if (options.actorSessionId && options.workspaceId) {
        // #161 安全审查 SB-1：registry 能解析时是硬边界，registry 解析不出才用同作用域关联佐证；
        // 不再用「另外能构造出的关联」放行跨工作区写入（零写入拒绝）。
        this.assertCallerInScope(state, options.actorSessionId, options.workspaceId, 'workflow_caller_project_mismatch')
      }
      const index = state.workflows.findIndex((w) => w.templateId === templateId)
      if (index < 0) {
        const scope = options.workspaceId
        const nextDef: WorkflowDef = { ...normalized, templateId, ...(scope ? { workspaceId: scope } : {}) }
        this.assertWorkflowLibraryWithinLimit(state, nextDef)
        state.workflows.push(nextDef)
        assignedScope = nextDef.workspaceId
        message = `已导入模板「${normalized.name}」（${templateId}）${scope ? `，作用域 ${scope}` : ''}`
        // #161 P2：新建模板同样写审计（作用域内项目活动；还没有项目时落 log 审计），带模板名 / id / 作用域 / actorSessionId。
        this.recordWorkflowScopeAudit(
          state,
          scope,
          `流程模板导入：${normalized.name}（${templateId}）${scope ? `，作用域 ${scope}` : ''}`,
          { ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}), ...(origin ? { originLabel: origin } : {}) },
        )
        return
      }
      const existing = state.workflows[index]!
      // #161：templateId 全局唯一；已属于其它工作区的模板不允许被跨作用域覆盖 / 改写归属。
      if (options.workspaceId && existing.workspaceId && existing.workspaceId !== options.workspaceId) {
        throw new ServiceError(
          `模板 ${templateId} 属于其它工作区，不能在这里覆盖；请换一个 templateId（省略 templateId 由宿主生成新 id）。`,
          403,
          'workflow_other_workspace',
        )
      }
      if (options.expectedRevision !== undefined && this.workflowRevisionOf(existing) !== options.expectedRevision) {
        throw new ServiceError(
          `模板 ${templateId} 已被其它会话 / 设备修改：当前 revision ${this.workflowRevisionOf(existing)}，你基于 ${options.expectedRevision}。请刷新后重新应用你的修改。`,
          409,
          'workflow_revision_conflict',
          { currentRevision: this.workflowRevisionOf(existing) },
        )
      }
      // #161：内置模板保护已取消；模板由用户 / 会话在项目初始化与运行中随时创建、覆盖、调整。
      if (options.overwrite !== true) {
        throw new ServiceError(
          `已存在同 id 的模板「${existing.name}」（${templateId}）。请换一个 templateId；确实要整体覆盖时用 overwrite: true。`,
          409,
          'workflow_exists',
        )
      }
      // #158（R5-1）：覆盖导入把模板 kind 改成 release（或改回普通）会让模板上的存量在途票
      // retroactive 重分类成「无版本 / 无锁 / 未过硬检查」的发版票 → 只要还有非终态票（含已归档）就拒。
      assertWorkflowKindChangeAllowed(state, existing, normalized.kind, templateId)
      const from = existing.revision ?? 1
      const to = from + 1
      const nextWorkflow: WorkflowDef = {
        ...normalized,
        templateId,
        revision: to,
        // 归属不可随覆盖改变；旧的无归属模板在本次覆盖时归到调用方作用域。
        ...(existing.workspaceId || options.workspaceId ? { workspaceId: existing.workspaceId ?? options.workspaceId } : {}),
      }
      assignedScope = nextWorkflow.workspaceId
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
      // #161 P1：覆盖导入同样不能把受保护节点改写成不等价语义（在途票会静默跳过用户验收 / 发版审批）。
      if (existing.workspaceId || options.workspaceId) {
        const protectedViolations = protectedWorkflowStepViolations(existing, nextWorkflow, state.tickets)
        if (protectedViolations.length) {
          const first = protectedViolations[0]!
          const step = findStep(existing.steps, first.stepId)
          throw new ServiceError(
            `节点「${step?.title || step?.name || first.stepId}」上有 ${first.ticketNumbers.length} 张在途任务` +
              `（#${first.ticketNumbers.join(', #')}），不能通过覆盖导入把它改写成不等价的门禁语义（用户验收 / 发版审批 / 待发版 / 部署 / 恢复语义必须保留）；` +
              '请先把这些任务推进或迁出该节点，再覆盖模板。',
            409,
            'protected_node_in_use',
            { stepId: first.stepId, ticketIds: first.ticketIds, violations: protectedViolations },
          )
        }
      }
      this.assertWorkflowLibraryWithinLimit(state, nextWorkflow, templateId)
      state.workflows[index] = nextWorkflow
      overwritten = true
      revision = to
      message = `覆盖了模板 ${templateId}（revision ${from} → ${to}）`
      refreshed = 0
      // #161 P2：覆盖路径按「模板归属作用域内的全部项目」记录审计（不只依赖已登记该模板的项目）。
      this.recordWorkflowScopeAudit(
        state,
        nextWorkflow.workspaceId ?? options.workspaceId,
        `流程模板导入覆盖：${templateId}（revision ${from} → ${to}）`,
        { ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}), ...(origin ? { originLabel: origin } : {}) },
        state.projects
          .filter((p) => !p.archived && (p.defaultWorkflowId === templateId || p.workflowIds?.includes(templateId)))
          .map((p) => p.id),
      )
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
      ...(assignedScope ? { workspaceId: assignedScope } : {}),
      ...(validation ? { validation } : {}),
      ...(fixes.length ? { fixes } : {}),
    }
  }
  /**
   * #161：当前全局角色表的 id 集合（validator 用）。未注入角色表时返回内置角色兜底。
   * 把内置模板（随包发布的 JSON）灌进 store，幂等、只前进（#56 R2.1）。
   * - 只有未被用户改过（revision <= 1）且 version / 内容真的不同才覆盖，revision+1；
   * - 模板内容没变 → 不刷新票、不调用任何迁移修复函数（不产生活动）；
   * - 票快照刷新走 refreshWorkflowSnapshots 的只前进 + 系统态 / 终态 / 已合并守卫。
   */
  async seedBuiltinTemplates(builtins: WorkflowDef[]): Promise<number> {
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
        if (existing.builtin !== true && !this.builtinProtectionReleased.has(def.templateId)) existing.builtin = true
        const templateRevision = existing.revision ?? 1
        const contentChanged = stableWorkflowContent(existing) !== stableWorkflowContent(def)
        // #158（R5-1）：内置模板升级同样不能在仍有非终态票（含已归档）时改 kind（release ↔ 普通）；
        // 与 import / edit 的 workflow_kind_in_use 同口径，但按既有约定「跳过该次升级并告警」，不抛错。
        const kindChanged = (existing.kind === 'release') !== (def.kind === 'release')
        const kindInFlight = kindChanged
          ? state.tickets.filter((t) => t.workflowId === def.templateId && !isFinalStatus(t.status))
          : []
        const skipKindUpgrade = kindInFlight.length > 0
        if (skipKindUpgrade) {
          console.warn(
            `[alflow-workbench] 内置模板 ${def.templateId} 升级已跳过：kind 变化（${existing.kind ?? '普通'} → ${def.kind ?? '普通'}）` +
            `但仍有 ${kindInFlight.length} 张在途票（含已归档），先收口这些票。`,
          )
        }
        if (templateRevision <= 1 && (existing.version !== def.version || contentChanged) && !this.builtinProtectionReleased.has(def.templateId) && !skipKindUpgrade) {
          state.workflows[index] = { ...def, revision: templateRevision + 1, builtin: true }
          this.refreshWorkflowSnapshots(
            state,
            state.workflows[index]!,
            `流程模板更新：${def.name} v${def.version}，已刷新未合并任务快照`,
          )
        }
        const current = state.workflows[index]!
        const needsMigration = (current.version !== def.version
          || stableWorkflowContent(current) !== stableWorkflowContent(def)
          || templateRevision <= 1 && (existing.version !== def.version || contentChanged)) && !skipKindUpgrade
        if (needsMigration) {
          if (def.templateId === 'software-dev-standard' && def.version.startsWith('7.')) {
            this.migrateSoftwareWorkflowToV7(state, def)
          }
          if (def.templateId === 'software-dev-standard') this.repairSecurityReviewNode(state)
          if (def.templateId === 'software-dev-standard' && def.version.startsWith('7.')) {
            this.repairLegacyRecoveryRoutes(state, def)
            this.supplementMergedTicketRecovery(state, state.workflows[index]!, def)
          }
        }
        this.stripLegacyReverseFields(state)
      })
    }
    if (builtins.length === 0) {
      await this.store.update((state) => {
        const workflow = state.workflows.find((item) => item.templateId === 'software-dev-standard')
        if (workflow?.version.startsWith('7.')) this.repairLegacyRecoveryRoutes(state, workflow)
      })
    }
    return seeded
  }
  /** 模板的 revision（缺省按 1 处理，与导入 / 编辑的既有口径一致）。 */
  private workflowRevisionOf(workflow: WorkflowDef): number {
    const value = workflow.revision
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : 1
  }
  /**
   * 写票的流程快照（六字段作为一个整体）。#56 R1 I1：**同一模板内**新 workflowRevision 只能 ≥ 旧值，
   * 旧值 undefined = 未知放行。回退抛 409 snapshot_revision_regression（事务内不落盘）。
   *
   * workflowRevision 是每个模板各自的计数器，跨模板不可比：显式换流程迁移
   * （migrateTicketWorkflow）可以把 rev 109 的票迁到 rev 3 的目标模板（H1）。
   */
  private writeWorkflowSnapshot(
    ticket: Ticket,
    workflow: WorkflowDef,
    options: { preserveCompletionModes?: boolean } = {},
  ): void {
    const revision = this.workflowRevisionOf(workflow)
    const sameTemplate = ticket.workflowId === workflow.templateId
    if (sameTemplate && ticket.workflowRevision !== undefined && revision < ticket.workflowRevision) {
      throw new ServiceError(
        `流程快照版本回退被拒：目标 revision ${revision} < 当前 revision ${ticket.workflowRevision}。`,
        409,
        'snapshot_revision_regression',
      )
    }
    ticket.workflowId = workflow.templateId
    ticket.workflowVersion = workflow.version
    ticket.workflowSteps = JSON.parse(JSON.stringify(workflow.steps)) as Ticket['workflowSteps']
    ticket.workflowEdges = JSON.parse(JSON.stringify(workflow.edges)) as Ticket['workflowEdges']
    if (options.preserveCompletionModes !== true) {
      const modes = normalizeCompletionModes(workflow.completionModes)
      if (modes.length) ticket.workflowCompletionModes = modes
      else delete ticket.workflowCompletionModes
    }
    ticket.workflowRevision = revision
  }
  /**
   * 票的当前节点（或 blocked 的 blockedFrom）在现行模板里不存在时，给出 ≤3 个候选：
   * 同名 → 同 assigneeRole → 模板入口节点，按序去重（#56 R8）。
   */
  private needsMappingCandidates(
    ticket: Ticket,
    workflow: WorkflowDef | undefined,
    missingNodeId: string = ticket.status,
  ): NeedsMappingCandidate[] {
    if (!workflow) return []
    const oldStep = findStep(ticket.workflowSteps, missingNodeId)
    const missingName = ticket.legacyStepLabels?.[missingNodeId] || oldStep?.title || oldStep?.name || missingNodeId
    const missingRole = oldStep?.assigneeRole
    const out: NeedsMappingCandidate[] = []
    const add = (step: WorkflowStepDef, reason: NeedsMappingCandidate['reason']): void => {
      const nodeId = stepIdOf(step)
      if (!nodeId || out.some((item) => item.nodeId === nodeId) || out.length >= 3) return
      out.push({
        nodeId,
        title: step.title || step.name || nodeId,
        reason,
        ...(reason === 'same_role' && step.assigneeRole ? { role: step.assigneeRole } : {}),
      })
    }
    for (const step of workflow.steps) {
      if ((step.title || step.name) === missingName) add(step, 'same_name')
    }
    if (missingRole) {
      for (const step of workflow.steps) {
        if (step.assigneeRole === missingRole) add(step, 'same_role')
      }
    }
    const entry = findStartStep(workflow.steps, workflow.edges)
    if (entry) add(entry, 'entry')
    return out
  }
  /** 候选的中文说明（写进 user_action_required 的 detail）。 */
  private describeNeedsMappingCandidate(candidate: NeedsMappingCandidate): string {
    if (candidate.reason === 'same_name') return `${candidate.title}（同名）`
    if (candidate.reason === 'same_role') return `${candidate.title}（同类：${candidate.role ?? '同角色'}）`
    return `${candidate.title}（入口节点）`
  }
  /** 待映射收件箱正文：当前节点 + 候选 + 下一步怎么清（#56 R8）。 */
  private needsMappingDetail(ticket: Ticket, workflow: WorkflowDef | undefined, missingNodeId: string): string {
    const oldStep = findStep(ticket.workflowSteps, missingNodeId)
    const missingName = ticket.legacyStepLabels?.[missingNodeId] || oldStep?.title || oldStep?.name || missingNodeId
    const workflowLabel = workflow?.name || ticket.workflowId || '未知流程'
    const candidates = this.needsMappingCandidates(ticket, workflow, missingNodeId)
    const candidateText = candidates.length
      ? `候选：${candidates.map((candidate) => this.describeNeedsMappingCandidate(candidate)).join('、')}。`
      : '候选：无（需要人工指定目标节点）。'
    return `当前节点「${missingName}」在流程「${workflowLabel}」里不存在，任务已暂停推进。` +
      `${candidateText}请 main 用 alflow_clear_needs_mapping 指定目标节点并写明理由。`
  }
  /** 标 needsMapping 时同步写一条带候选的 user_action_required；同票未读去重（dedupeKey=needs_mapping:<id>）。 */
  private notifyNeedsMapping(
    state: Store,
    ticket: Ticket,
    workflow: WorkflowDef | undefined,
    missingNodeId: string = ticket.status,
  ): void {
    const dedupeKey = `needs_mapping:${ticket.id}`
    const factKey = `ticket:${ticket.id}:needs-mapping`
    if ((state.inbox ?? []).some((event) => (
      (event.messageType === 'main.needs_mapping' && event.factKey === factKey && (event.status ?? 'pending') === 'pending')
      || (event.type === 'user_action_required' && event.ticketId === ticket.id && !event.read && event.dedupeKey === dedupeKey)
    ))) return
    appendMessageToState(state, {
      messageType: 'main.needs_mapping',
      factKey,
      ticketId: ticket.id,
      ticketNumber: ticket.number,
      projectId: ticket.projectId,
      nodeId: missingNodeId,
      title: '当前节点在流程里不存在，等待映射',
      detail: this.needsMappingDetail(ticket, workflow, missingNodeId),
      actor: 'host',
      producer: 'notifyNeedsMapping',
      reopen: true,
      createdAt: this.now(),
    }, this.now())
  }
  /** 清除待映射后，把同票 needs_mapping 的未读收件箱标已读（R7）。 */
  private resolveNeedsMappingInbox(state: Store, ticketId: string): void {
    const now = this.now()
    for (const event of state.inbox ?? []) {
      if (event.ticketId !== ticketId) continue
      if (event.messageType === 'main.needs_mapping' && (event.status ?? 'pending') === 'pending') {
        closeCanonicalMessage(event, 'needs_mapping_cleared', now)
        continue
      }
      if (!event.read && event.type === 'user_action_required' && event.dedupeKey === `needs_mapping:${ticketId}`) event.read = true
    }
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
   * #161：模板写操作（import / 覆盖 / delete / 编辑）的审计投递。
   * - 作用域内项目各写一条 workflow 项目活动（项目活动或票活动口径，PRD F3.3）；
   * - 作用域内还没有任何项目时落一条 log 审计（可由 alflow_query_events 查到，不占用户收件箱）。
   */
  private recordWorkflowScopeAudit(
    state: Store,
    scope: string | undefined,
    text: string,
    attribution: { actorSessionId?: string; originLabel?: string } = {},
    fallbackProjectIds?: string[],
  ): void {
    const projectIds = scope
      ? state.projects.filter((p) => !p.archived && projectScope(p) === scope).map((p) => p.id)
      : (fallbackProjectIds ?? [])
    if (projectIds.length > 0) {
      this.recordWorkflowSystemActivity(state, projectIds, text, attribution)
      return
    }
    // 作用域里还没有任何项目：写一条工作区级审计活动（带 workspaceId），由 alflow_query_events 可按 type=workflow 查到。
    const finalText = `${text}${originSuffix(attribution.originLabel)}`
    state.activities.push({
      id: randomUUID(),
      type: 'workflow',
      actor: 'host',
      text: finalText,
      at: this.now(),
      ...(scope ? { workspaceId: scope } : {}),
      ...(attribution.actorSessionId ? { actorSessionId: attribution.actorSessionId } : {}),
    })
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
  ): number {
    const ids = new Set(stepIds(workflow))
    const affectedProjects = new Set<string>()
    const templateRevision = this.workflowRevisionOf(workflow)
    let changedTickets = 0
    for (const t of state.tickets) {
      if (t.archived || t.workflowId !== workflow.templateId) continue
      if (isFinalStatus(t.status) || t.mergedAt) continue
      if (t.status === 'blocked') {
        if (t.blockedFrom && !ids.has(t.blockedFrom) && !t.needsMapping) {
          t.needsMapping = true
          t.updatedAt = this.now()
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程 v${workflow.version} 更新：阻塞来源节点 ${t.blockedFrom} 已被删除，等待映射`,
          })
          this.notifyNeedsMapping(state, t, workflow, t.blockedFrom)
          affectedProjects.add(t.projectId)
          changedTickets++
        }
        continue
      }
      if (isSystemState(t.status)) continue
      if (t.workflowRevision !== undefined && templateRevision < t.workflowRevision) continue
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
      const cacheReleaseFlag = isReleaseTicket(t, [workflow])
      const releaseFlagChanged = cacheReleaseFlag !== (t.releaseTicket === true)
      const revisionChanged = t.workflowRevision !== undefined && t.workflowRevision < templateRevision
      const snapshotChanged = changedSnapshot || revisionChanged
      const becameUnmapped = missingStatus && !t.needsMapping
      if (!snapshotChanged && !becameUnmapped && !releaseFlagChanged && !intentSet) continue
      if (Object.keys(oldLabels).length) t.legacyStepLabels = { ...t.legacyStepLabels, ...oldLabels }
      if (snapshotChanged || releaseFlagChanged) {
        if (snapshotChanged) {
          this.writeWorkflowSnapshot(t, workflow, { preserveCompletionModes: true })
          if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
        }
        if (cacheReleaseFlag) t.releaseTicket = true
        else delete t.releaseTicket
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
        this.notifyNeedsMapping(state, t, workflow, t.status)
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
        existing.label = edge.label
        existing.rules = edge.rules
        existing.kind = edge.kind
      }
    }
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
    const positions = autoLayout(workflow.steps, workflow.edges)
    for (const step of workflow.steps) {
      const id = stepIdOf(step)
      if (!id) continue
      const pos = positions[id]
      if (!pos) continue
      step.x = pos.x
      step.y = pos.y
    }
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
    const templateRevision = this.workflowRevisionOf(workflow)
    const affectedProjects = new Set<string>()
    for (const t of state.tickets) {
      if (t.archived || t.workflowId !== workflow.templateId) continue
      if (t.status === 'blocked') {
        if (t.blockedFrom && !ids.has(t.blockedFrom) && !t.needsMapping) {
          t.needsMapping = true
          t.updatedAt = this.now()
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程 v${workflow.version} 迁移：阻塞来源节点 ${t.blockedFrom} 已不存在，等待手工映射`,
          })
          this.notifyNeedsMapping(state, t, workflow, t.blockedFrom)
          affectedProjects.add(t.projectId)
        }
        continue
      }
      if (isSystemState(t.status) || t.mergedAt) continue
      if (t.workflowRevision !== undefined && templateRevision < t.workflowRevision) continue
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
          this.notifyNeedsMapping(state, t, workflow, t.status)
        }
      } else {
        const nextSteps = structuredClone(workflow.steps)
        const nextEdges = structuredClone(workflow.edges)
        const snapshotChanged =
          t.workflowVersion !== workflow.version
          || JSON.stringify(t.workflowSteps) !== JSON.stringify(nextSteps)
          || JSON.stringify(t.workflowEdges) !== JSON.stringify(nextEdges)
          || (t.workflowRevision !== undefined && t.workflowRevision < templateRevision)
        if (mapped !== beforeStatus || snapshotChanged) {
          ensureReleaseApprovalIntent(t, state.workflows)
          t.status = mapped
          this.writeWorkflowSnapshot(t, workflow, { preserveCompletionModes: true })
          if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
          if (isReleaseTicket(t, [workflow])) t.releaseTicket = true
          else delete t.releaseTicket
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
    options: {
      force?: boolean
      actor?: string
      actorSessionId?: string
      /** #161 调用方作用域（工具层必须传）；编辑只允许本工作区模板。 */
      workspaceId?: string
      expectedRevision?: number
      strict?: boolean
    } = {},
  ): Promise<{ workflow: WorkflowDef; applied: number; needsMapping: string[]; message?: string; revision?: number }> {
    if (options.actorSessionId) await this.assertActorRoundActive(options.actorSessionId)
    const strictRoles = await this.workflowRoleIds()
    let workflow!: WorkflowDef
    let applied = 0
    let editMessage: string | undefined
    const needsMapping: string[] = []
    await this.store.update((state) => {
      // #161 安全审查 SB-1（S-2 第二道防线）：带作用域的编辑必须证明调用会话可作用于该作用域（零写入拒绝）。
      if (options.actorSessionId && options.workspaceId) {
        this.assertCallerInScope(state, options.actorSessionId, options.workspaceId)
      }
      const index = state.workflows.findIndex((w) => w.templateId === templateId)
      if (index < 0) throw new ServiceError(`流程模板不存在：${templateId}`, 404, 'workflow_not_found')
      const current = state.workflows[index]!
      if (options.workspaceId && current.workspaceId && current.workspaceId !== options.workspaceId) {
        throw new ServiceError(
          `模板 ${templateId} 属于其它工作区，不能编辑；请在本工作区导入 / 编辑自己的模板。`,
          403,
          'workflow_other_workspace',
        )
      }
      if (options.expectedRevision !== undefined && this.workflowRevisionOf(current) !== options.expectedRevision) {
        throw new ServiceError(
          `模板 ${templateId} 已被其它会话 / 设备修改：当前 revision ${this.workflowRevisionOf(current)}，你基于 ${options.expectedRevision}。请刷新后重新应用你的修改。`,
          409,
          'workflow_revision_conflict',
          { currentRevision: this.workflowRevisionOf(current) },
        )
      }
      // #161：只要调用方属于本工作区（工具层已解析并校验），就可以直接编辑本工作区模板；
      // 不再要求「模板必须登记在调用方所属项目」。未传作用域（旧调用 / 宿主命令）保留原归属校验。
      let editor: { origin: string; projectId?: string } | undefined
      if (options.actorSessionId) {
        if (options.workspaceId) {
          const scopedProject = state.projects.find((p) => !p.archived && projectScope(p) === (current.workspaceId ?? options.workspaceId))
            ?? state.projects.find((p) => projectScope(p) === (current.workspaceId ?? options.workspaceId))
          editor = {
            origin: `会话 ${shortSessionId(options.actorSessionId)}`,
            ...(scopedProject ? { projectId: scopedProject.id } : {}),
          }
        } else {
          editor = this.workflowTemplateEditorInState(state, templateId, options.actorSessionId)
        }
      }
      const hasSetBuiltin = operations.some((op) => op && typeof op === 'object' && (op as { op?: unknown }).op === 'set_builtin')
      const removed = new Set(removedStepIds(operations))
      let next: WorkflowDef
      try {
        next = applyWorkflowOperations(current, operations).def
      } catch (error) {
        if (error instanceof WorkflowEditError) throw new ServiceError(error.message, error.status, error.code)
        throw error
      }
      // #158（R5-1）：改 kind（release ↔ 普通）之前先看模板上有没有非终态票（含已归档）——
      // 它们没有 releaseVersion、没取过项目级发版锁，retroactive 重分类会绕过建票前的版本硬检查 + 发版锁。
      assertWorkflowKindChangeAllowed(state, current, next.kind, templateId)
      const nextIds = new Set(stepIds(next))
      // #161：运行中删除节点——普通节点自动映射（不再卡在待映射 / 不再需要 force）；
      // 用户验收 / 发版审批 / 待发版 / 部署语义等受保护节点上有在途票时拒绝，不能被跳过。
      const inUse = removed.size
        ? state.tickets.filter((t) => (
          !t.archived
          && !isFinalStatus(t.status)
          && t.workflowId === templateId
          && (removed.has(t.status) || (t.status === 'blocked' && !!t.blockedFrom && removed.has(t.blockedFrom)))
        ))
        : []
      const removedTargets = new Map<string, string>()
      for (const removedId of removed) {
        const sourceStep = findStep(current.steps, removedId)
        const hasInUse = inUse.some((t) => t.status === removedId || (t.status === 'blocked' && t.blockedFrom === removedId))
        if (hasInUse) {
          if (isProtectedWorkflowStep(sourceStep)) {
            const affected = inUse.filter((t) => t.status === removedId || (t.status === 'blocked' && t.blockedFrom === removedId))
            throw new ServiceError(
              `节点「${sourceStep?.title || sourceStep?.name || removedId}」上有 ${affected.length} 张在途任务（#${affected.map((t) => t.number).join(', #')}）` +
                `${sourceStep?.approvalBy === 'user' ? '正在等待用户验收 / 发版审批' : '属于发版关键节点'}，不能删除或跳过；` +
                '请先完成 / 迁移这些任务，或编辑其它节点。',
              409,
              'protected_node_in_use',
              { ticketIds: affected.map((t) => t.id), stepId: removedId },
            )
          }
          if (next.steps.length === 0) {
            throw new ServiceError('不能删除全部节点：至少保留一个节点。', 422, 'cannot_remove_all_nodes')
          }
          const migrationOp = operations.find((op) => op && typeof op === 'object'
            && (op as { op?: unknown }).op === 'remove_step'
            && (op as { step_id?: unknown }).step_id === removedId) as { migrateTo?: string } | undefined
          let target = removedStepMappingTarget(removedId, current, next, migrationOp?.migrateTo)
          if (!target) {
            throw new ServiceError(`删除节点 ${removedId} 后找不到可映射的目标节点；请在操作里给出 migrateTo，或保留一个可达节点。`, 422, 'cannot_remove_all_nodes')
          }
          removedTargets.set(removedId, target)
        }
      }
      // #161：编辑路径强制校验（差异宽限）——只阻断本次新引入 / 触及的违规。
      if (options.strict) {
        const report = inspectWorkflow(next, { mode: 'edit', previous: current, roles: strictRoles })
        if (!report.ok) {
          const first = report.errors[0]
          const detail = report.errors.slice(0, 8).map((item) => `${item.message}${item.suggestion ? ` ${item.suggestion}` : ''}`).join('；')
          throw new ServiceError(`模板校验未通过：${detail}`, 422, first?.code ?? 'invalid_workflow', { errors: report.errors })
        }
      }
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
      // #161 P1：受保护节点（用户验收 / 发版审批 / 待发版 / 部署语义）上还有在途票时，不能把它们
      // 改写成不等价语义（例如去掉 approvalBy、evidence、deploymentScope）——否则票会静默跳过门禁。
      const protectedViolations = protectedWorkflowStepViolations(current, next, state.tickets)
      if (protectedViolations.length) {
        const first = protectedViolations[0]!
        const step = findStep(current.steps, first.stepId)
        throw new ServiceError(
          `节点「${step?.title || step?.name || first.stepId}」上有 ${first.ticketNumbers.length} 张在途任务` +
            `（#${first.ticketNumbers.join(', #')}），不能把它改写成不等价的门禁语义（用户验收 / 发版审批 / 待发版 / 部署 / 恢复语义必须保留）；` +
            '请先把这些任务推进或迁出该节点，或只调整标题 / 角色 / 布局等不影响门禁的字段。',
          409,
          'protected_node_in_use',
          { stepId: first.stepId, ticketIds: first.ticketIds, violations: protectedViolations },
        )
      }
      this.assertWorkflowLibraryWithinLimit(state, next, templateId)
      state.workflows[index] = next
      workflow = next
      applied = operations.length
      if (hasSetBuiltin) {
        // #161：内置保护已取消；旧操作保留为兼容 no-op（去掉历史 builtin 标记）。
        delete next.builtin
      }
      const nextStepIds = new Set(stepIds(next))
      for (const t of state.tickets) {
        if (t.archived || t.workflowId !== templateId) continue
        if (isFinalStatus(t.status) || t.mergedAt) continue
        if (t.status === 'blocked') {
          if (t.blockedFrom && removed.has(t.blockedFrom)) {
            const target = removedTargets.get(t.blockedFrom)
            if (target) {
              const from = t.blockedFrom
              t.blockedFrom = target
              t.needsMapping = false
              t.updatedAt = this.now()
              this.pushActivity(state, {
                ticketId: t.id,
                type: 'comment',
                actor: 'host',
                from,
                to: target,
                text: `流程模板改版：阻塞来源节点「${from}」已删除，自动映射到「${target}」（保留阻塞状态，解除阻塞后回到新节点）`,
              })
            }
          }
          // #161：阻塞中的在途票同样刷新流程快照（不改状态 / blockedFrom 映射；解除阻塞后按新快照继续）。
          if (t.blockedFrom && nextStepIds.has(t.blockedFrom)
            && !(t.workflowRevision !== undefined && this.workflowRevisionOf(next) < t.workflowRevision)) {
            this.writeWorkflowSnapshot(t, next, { preserveCompletionModes: true })
            if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
            if (isReleaseTicket(t, [next])) t.releaseTicket = true
            else delete t.releaseTicket
            ensureReleaseApprovalIntent(t, state.workflows)
            t.updatedAt = this.now()
          }
          continue
        }
        if (isSystemState(t.status)) continue
        ensureReleaseApprovalIntent(t, state.workflows)
        const oldLabels: Record<string, string> = {}
        for (const s of t.workflowSteps ?? []) {
          const id = stepIdOf(s)
          if (id && !nextStepIds.has(id)) oldLabels[id] = s.title || s.name || id
        }
        if (Object.keys(oldLabels).length) t.legacyStepLabels = { ...t.legacyStepLabels, ...oldLabels }
        if (removed.has(t.status)) {
          // #161：普通节点被删除 → 自动映射到 migrateTo / 最早 forward 后继 / 最早前驱 / 新入口。
          const target = removedTargets.get(t.status)
          if (target) {
            const fromStatus = t.status
            const sourceRef = t.nodeSessions?.[fromStatus]
            if (sourceRef && !sourceRef.finishedAt && !sourceRef.interruptedAt && !sourceRef.supersededAt) {
              markRoundSuperseded(sourceRef, this.now())
              sourceRef.summary = sourceRef.summary || `节点 ${fromStatus} 已被删除，轮次随自动映射标为已取代`
              resolveRoundInbox(state, t.id, fromStatus, sourceRef.round)
              this.pushActivity(state, {
                ticketId: t.id,
                type: 'comment',
                from: fromStatus,
                actor: 'host',
                round: sourceRef.round,
                text: `节点「${fromStatus}」第 ${sourceRef.round} 轮未结算，随节点删除自动映射标为已取代。`,
              })
            }
            t.status = target
            t.needsMapping = false
            t.updatedAt = this.now()
            this.writeWorkflowSnapshot(t, next, { preserveCompletionModes: true })
            if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
            if (isReleaseTicket(t, [next])) t.releaseTicket = true
            else delete t.releaseTicket
            ensureReleaseApprovalIntent(t, state.workflows)
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              actor: 'host',
              from: fromStatus,
              to: target,
              text: `流程模板改版：节点「${fromStatus}」已删除，自动映射到「${target}」并刷新流程快照（不需要人工映射）`,
            })
          } else {
            // 理论上不会到这里（前面已拒绝无目标）；保留保守兜底。
            t.needsMapping = true
            needsMapping.push(t.id)
            t.updatedAt = this.now()
            this.pushActivity(state, {
              ticketId: t.id,
              type: 'comment',
              actor: 'host',
              text: `流程模板改版：当前节点 ${t.status} 已被删除，等待映射到新节点`,
            })
            this.notifyNeedsMapping(state, t, next, t.status)
          }
          continue
        }
        if (nextStepIds.has(t.status)) {
          if (t.workflowRevision !== undefined && this.workflowRevisionOf(next) < t.workflowRevision) continue
          const oldRole = findStep(t.workflowSteps, t.status)?.assigneeRole
          const newRole = findStep(next.steps, t.status)?.assigneeRole
          this.writeWorkflowSnapshot(t, next, { preserveCompletionModes: true })
          if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
          if (isReleaseTicket(t, [next])) t.releaseTicket = true
          else delete t.releaseTicket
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
      // #161：编辑审计写进作用域内项目活动（含 revision 前后值与操作数；面板 / 会话都留痕）。
      this.recordWorkflowScopeAudit(
        state,
        next.workspaceId ?? options.workspaceId,
        `编辑流程模板「${next.name}」（${templateId}）：${applied} 条操作（revision ${this.workflowRevisionOf(current)} → ${this.workflowRevisionOf(next)}）`,
        {
          ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
          ...(editor?.origin ? { originLabel: editor.origin } : {}),
        },
        // 无显式作用域（旧 service 直调）时退回「登记了该模板的项目」记录审计。
        state.projects
          .filter((p) => !p.archived && (p.defaultWorkflowId === templateId || p.workflowIds?.includes(templateId)))
          .map((p) => p.id),
      )
    })
    return { workflow, applied, needsMapping, ...(editMessage ? { message: editMessage } : {}), revision: this.workflowRevisionOf(workflow) }
  }
  /**
   * SR-M2（#23）：流程模板是全局资产，没有单一项目归属；编辑权限按「模板登记在调用方所属的未归档项目」判定。
   * 调用方必须是该项目某张未归档票的 owner（含 sessionAliases），或创建过该项目未归档票的会话
   * （与模板导入 orchestratorOriginInState 同口径：归档票不算、只认未归档项目）；
   * 不在任何登记了该模板的未归档项目中 → workflow_caller_project_mismatch。
   */
  private workflowTemplateEditorInState(
    state: Store,
    templateId: string,
    actorSessionId: string,
  ): { origin: string; projectId: string } {
    for (const project of state.projects) {
      if (project.archived || !isWorkflowRegistered(project, templateId)) continue
      const bound = state.tickets.find(
        (t) => !t.archived && t.projectId === project.id && this.isTicketOwnerForActor(t, actorSessionId),
      )
      if (bound) return { origin: `绑定在 #${bound.number} 的会话 ${shortSessionId(actorSessionId)}`, projectId: project.id }
    }
    throw new ServiceError(
      '只有绑定了该流程模板所属项目任务的 owner 会话，或创建过该项目未归档任务的会话可以编辑这个模板。',
      403,
      CALLER_CODES.workflow.mismatch,
    )
  }
  /**
   * 清除待映射（#56 R7，面板 ticket.remap 与 alflow_clear_needs_mapping 共用）：
   * - 传 to：to 必须在票的现行模板里；采用现行模板快照（受 R1 只前进约束）、status=to、
   *   负责角色按目标节点、needsMapping=false、version+1，写 transition 活动；
   * - 省略 to：status 在现行模板里存在 → 只清标记（comment 活动）；不存在 → unknown_target + candidates；
   * - 两种情况都把同票 needs_mapping 的未读收件箱标已读。
   * 返回 { ok, changed, ticket, activity?, candidates? }；unknown_target 抛 ServiceError（details.candidates）。
   *
   * 状态边界（安全审查 r1 SEC-1/2/3）：
   * - 归档票一律拒绝（ticket_archived），与其它写入口同口径；
   * - 终态票（done / cancelled）不允许传 to 改节点（final_status），只走启动修复 / 省略 to 的只清标记路径；
   * - to 路径只用于「当前节点（blocked 票按 blockedFrom）在现行模板里确实不存在」的票；
   *   节点仍存在（陈旧标记）→ 422 not_needs_mapping，同一流程内换节点走 alflow_move_ticket。
   */
  async clearNeedsMapping(input: {
    ticketId: string
    to?: string
    reason?: string
    actorSessionId?: string
    actor?: string
  }): Promise<{
    ok: true
    changed: boolean
    ticket: Ticket
    activity?: Activity
    candidates?: NeedsMappingCandidate[]
  }> {
    if (input.actorSessionId) await this.assertActorRoundActive(input.actorSessionId)
    const to = String(input.to ?? '').trim().slice(0, 120)
    const reason = String(input.reason ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500)
    let result!: {
      ok: true
      changed: boolean
      ticket: Ticket
      activity?: Activity
      candidates?: NeedsMappingCandidate[]
    }
    await this.store.update((state) => {
      const current = this.getTicket(state, input.ticketId)
      const origin = input.actorSessionId
        ? this.callerOriginInState(state, current.projectId, input.actorSessionId, 'workflow')
        : undefined
      if (current.archived) throw new ServiceError('任务已归档，不能清除待映射。', 422, 'ticket_archived')
      const wf = state.workflows.find((w) => w.templateId === current.workflowId)
      if (!wf) throw new ServiceError('找不到任务对应的流程模板。', 404, 'workflow_not_found')
      const from = current.status
      const actor = input.actor || 'main'
      const blocked = current.status === 'blocked'
      const missingNodeId = blocked ? (current.blockedFrom ?? current.status) : current.status
      if (!to) {
        if (current.needsMapping !== true) {
          this.resolveNeedsMappingInbox(state, current.id)
          result = { ok: true, changed: false, ticket: JSON.parse(JSON.stringify(current)) as Ticket }
          return
        }
        if (!stepIds(wf).includes(missingNodeId)) {
          const candidates = this.needsMappingCandidates(current, wf, missingNodeId)
          throw new ServiceError(
            blocked
              ? `阻塞来源节点不存在于流程「${wf.name}」：${missingNodeId}；请用 to 指定目标节点。`
              : `当前节点不存在于流程「${wf.name}」：${current.status}；请用 to 指定目标节点。`,
            422,
            'unknown_target',
            { candidates },
          )
        }
        current.needsMapping = false
        this.resolveNeedsMappingInbox(state, current.id)
        const activity = this.pushActivity(state, {
          ticketId: current.id,
          type: 'comment',
          from,
          actor,
          text: blocked
            ? `清除待映射：阻塞来源节点 ${missingNodeId} 在模板里存在，标记为陈旧；理由：${reason || '（无）'}${originSuffix(origin)}`
            : `清除待映射：当前节点 ${current.status} 在模板里存在，标记为陈旧；理由：${reason || '（无）'}${originSuffix(origin)}`,
          ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
        })
        result = { ok: true, changed: true, ticket: JSON.parse(JSON.stringify(current)) as Ticket, activity }
        return
      }
      if (isFinalStatus(current.status)) {
        throw new ServiceError(
          `任务已处于终态 ${current.status}，不能再按 to 改节点；终态票的待映射标记由启动修复或省略 to 的只清标记路径处理。`,
          422,
          'final_status',
        )
      }
      if (!stepIds(wf).includes(to)) {
        const candidates = this.needsMappingCandidates(current, wf, missingNodeId)
        throw new ServiceError(
          `目标节点不存在于流程「${wf.name}」：${to}`,
          422,
          'unknown_target',
          { candidates },
        )
      }
      if (current.needsMapping !== true) {
        throw new ServiceError(
          '任务当前不处于待映射状态（needsMapping 不是 true）；同一流程内换节点请用 alflow_move_ticket。',
          422,
          'not_needs_mapping',
        )
      }
      if (stepIds(wf).includes(missingNodeId)) {
        throw new ServiceError(
          blocked
            ? `阻塞来源节点 ${missingNodeId} 仍在现行模板「${wf.name}」里（待映射标记已陈旧）；请省略 to 只清标记。`
            : `当前节点 ${missingNodeId} 仍在现行模板「${wf.name}」里（待映射标记已陈旧）；请省略 to 只清标记，同一流程内换节点请用 alflow_move_ticket。`,
          422,
          'not_needs_mapping',
        )
      }
      if (!blocked) {
        const sourceRef = current.nodeSessions?.[current.status]
        if (sourceRef && !sourceRef.finishedAt && !sourceRef.interruptedAt && !sourceRef.supersededAt) {
          const unbound = sourceRef.bindPending || !sourceRef.sessionId
          throw new ServiceError(
            `节点 ${current.status} 第 ${sourceRef.round} 轮还没有结算（${unbound ? 'unbound' : (sourceRef.state ?? 'running')}）。` +
              '先 alflow_record_node_result 回写，或 alflow_interrupt_node 中断这一轮，再清除待映射。',
            409,
            'node_round_open',
          )
        }
      }
      const remapGateAware = releaseApprovalGateIds(wf.steps).length > 0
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
      ensureReleaseApprovalIntent(current, [wf])
      const at = this.now()
      this.writeWorkflowSnapshot(current, wf)
      if (current.route) current.workflowEdges = applyRouteToEdges(current.id, current.workflowSteps, current.workflowEdges ?? [], current.route)
      if (isReleaseTicket(current, [wf])) current.releaseTicket = true
      else delete current.releaseTicket
      ensureReleaseApprovalIntent(current, state.workflows)
      current.needsMapping = false
      current.version += 1
      current.updatedAt = at
      this.resolveNeedsMappingInbox(state, current.id)
      let activity: Activity
      if (blocked) {
        const blockedFromBefore = current.blockedFrom
        current.blockedFrom = to
        activity = this.pushActivity(state, {
          ticketId: current.id,
          type: 'transition',
          from,
          to: 'blocked',
          actor,
          text: `清除待映射（阻塞票）：来源节点 ${blockedFromBefore ?? '（空）'} → ${to}；状态保持 blocked；理由：${reason || '（无）'}${originSuffix(origin)}`,
          ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
        })
      } else {
        current.status = to
        ensureReleaseApprovalIntent(current, state.workflows)
        const role = resolveAssignee(current, to)
        if (role) current.assigneeRole = role
        else delete current.assigneeRole
        delete current.blockedFrom
        delete current.autoAdvance
        delete current.waitReason
        const movedStep = findStep(current.workflowSteps, to)
        current.executionState = movedStep && isHumanWorkflowGate(current, movedStep)
          ? 'waiting_human'
          : Object.values(current.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
            ? 'running'
            : 'idle'
        if (from !== to) {
          for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
            const obligation = state.obligations![index]!
            if (obligation.ticketId !== current.id || obligation.nodeId !== from || obligation.state === 'done') continue
            const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = obligation
            state.obligations![index] = { ...rest, state: 'done', completedAt: at, updatedAt: at }
          }
        }
        activity = this.pushActivity(state, {
          ticketId: current.id,
          type: 'transition',
          from,
          to,
          actor,
          text: `清除待映射：${from} → ${to}（模板改版映射：${from} → ${to}）；理由：${reason || '（无）'}${originSuffix(origin)}`,
          ...(input.actorSessionId ? { actorSessionId: input.actorSessionId } : {}),
        })
      }
      result = { ok: true, changed: true, ticket: JSON.parse(JSON.stringify(current)) as Ticket, activity }
    })
    return result
  }
  /**
   * 待映射的票：映射到新节点并采用新模板快照。
   * #86 R2-4：保留旧调用（面板 / 兼容入口）；发版审批闸门判定按 C2 / M8 判据。
   * #56 的严格入口（alflow_clear_needs_mapping 与新面板 ticket.remap）走 clearNeedsMapping。
   */
  async remapTicket(
    ticketId: string,
    to: string,
    _options: { reason?: string; actorSessionId?: string; actor?: string } = {},
  ): Promise<Ticket> {
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const wf = state.workflows.find((w) => w.templateId === current.workflowId)
      if (!wf) throw new ServiceError('找不到任务对应的流程模板。', 404, 'workflow_not_found')
      if (!stepIds(wf).includes(to)) throw new ServiceError(`目标节点不存在：${to}`, 422, 'unknown_target')
      const targetRevision = this.workflowRevisionOf(wf)
      if (current.workflowRevision !== undefined && targetRevision < current.workflowRevision) {
        throw new ServiceError(
          `流程快照版本回退被拒：目标 revision ${targetRevision} < 当前 revision ${current.workflowRevision}。`,
          409,
          'snapshot_revision_regression',
        )
      }
      const remapGateAware = releaseApprovalGateIds(wf.steps).length > 0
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
      current.workflowVersion = wf.version
      current.workflowRevision = targetRevision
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
   * - 调用方不是该票的 owner 会话或绑定在该项目票上的编排会话（workflow_caller_project_mismatch；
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
    if (actorSessionId) await this.assertActorRoundActive(actorSessionId)
    let ticket!: Ticket
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const project = state.projects.find((p) => p.id === current.projectId)
      if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      const origin = actorSessionId ? this.callerOriginInState(state, current.projectId, actorSessionId, 'workflow') : undefined
      if (current.archived) throw new ServiceError('任务已归档，不能换流程。', 422, 'ticket_archived')
      if (isFinalStatus(current.status) && !allowFinal) {
        throw new ServiceError(
          `任务已处于终态 ${current.status}，不能换流程（终态票如只需换流程快照，显式传 allowFinal=true）。`,
          422,
          'final_status',
        )
      }
      const keepFinalStatus = isFinalStatus(current.status)
      const keepBlocked = current.status === 'blocked'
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
      const targetScope = projectScope(project)
      const target = state.workflows.find((w) => w.templateId === targetWorkflowId)
      if (!target) throw new ServiceError(`流程模板不存在：${targetWorkflowId || '（空）'}`, 422, 'workflow_not_found')
      if (!workflowInScope(target, targetScope)) {
        throw new ServiceError(
          `流程模板「${targetWorkflowId}」属于其它工作区，不能迁入；可先在本工作区导入 / 复制模板或让 AI 设计流程。`,
          403,
          'workflow_other_workspace',
        )
      }
      if (!isWorkflowRegistered(project, targetWorkflowId)) {
        throw new ServiceError(
          `项目没有登记流程「${targetWorkflowId}」（已登记：${registeredWorkflowIds(project).join('、') || '无'}）；先 alflow_set_project_workflows 登记。`,
          422,
          'workflow_not_registered',
        )
      }
      // #158：换流程迁移不经过版本硬检查、也不取服务端发版锁；迁进发版流程会造出
      // 「无 releaseVersion、无锁、未过硬检查」的在途发版票 → 直接拒。
      if (target.kind === 'release') {
        throw new ServiceError(
          '不能把任务迁入发版流程：发版票要在会话里调用 alflow_create_ticket(version) 新建（会做目标版本硬检查并取项目级发版锁）。',
          422,
          'release_workflow_migration_unsupported',
        )
      }
      let resolvedNodeId = targetNodeId
      if (keepBlocked && !resolvedNodeId && current.blockedFrom && findStep(target.steps, current.blockedFrom)) {
        resolvedNodeId = current.blockedFrom
      }
      const targetStep = findStep(target.steps, resolvedNodeId)
      if (!targetStep && !(keepFinalStatus && !resolvedNodeId)) {
        const available = target.steps.map(stepIdOf).filter(Boolean).join('、') || '无'
        throw new ServiceError(
          keepBlocked
            ? (resolvedNodeId
              ? `目标节点不存在于流程「${target.name}」：${resolvedNodeId}；目标模板节点：${available}`
              : `阻塞票的来源节点 ${current.blockedFrom ?? '（空）'} 在目标流程「${target.name}」里没有同名节点；请显式指定 targetNodeId；目标模板节点：${available}`)
            : `目标节点不存在于流程「${target.name}」：${resolvedNodeId || '（空）'}；目标节点必须显式指定，不自动映射。`,
          422,
          'unknown_target',
        )
      }
      const currentGoverned = ticketRequiresReleaseApproval(current, state.workflows)
      const sourceHasReleaseGate = releaseApprovalGateIds(current.workflowSteps).length > 0
      const targetDropsGate = !keepFinalStatus && !currentGoverned && sourceHasReleaseGate
        && targetDropsReleaseGateTowardShipment(target)
      if (currentGoverned) current.releaseApprovalRequired = true
      if (!keepFinalStatus) {
        const targetIsReleaseIdentity = target.kind === 'release'
          || isReleaseTicket({ workflowId: target.templateId }, [target])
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
      ensureReleaseGateSeen(current)
      const fromWorkflowId = current.workflowId
      const fromWorkflow = state.workflows.find((w) => w.templateId === fromWorkflowId)
      const fromNodeId = current.status
      const blockedFromBefore = keepBlocked ? current.blockedFrom : undefined
      const at = this.now()
      const targetIds = new Set(stepIds(target))
      const oldLabels: Record<string, string> = {}
      for (const step of current.workflowSteps ?? []) {
        const id = stepIdOf(step)
        if (id && !targetIds.has(id)) oldLabels[id] = step.title || step.name || id
      }
      const mergedLabels = { ...oldLabels, ...(current.legacyStepLabels ?? {}) }
      if (Object.keys(mergedLabels).length) current.legacyStepLabels = mergedLabels
      this.writeWorkflowSnapshot(current, target)
      if (current.route) current.workflowEdges = applyRouteToEdges(current.id, current.workflowSteps ?? [], current.workflowEdges ?? [], current.route)
      ensureReleaseGateSeen(current)
      if (isReleaseTicket(current, [target])) current.releaseTicket = true
      else delete current.releaseTicket
      current.workflowMigratedAt = at
      current.workflowMigratedFrom = fromWorkflowId
      current.needsMapping = false
      current.version += 1
      current.updatedAt = at
      let roleText = ''
      if (!keepFinalStatus && !keepBlocked) {
        current.status = resolvedNodeId
        ensureReleaseApprovalIntent(current, state.workflows)
        const previousRole = current.assigneeRole
        const nextRole = targetStep?.assigneeRole ?? previousRole
        if (nextRole) current.assigneeRole = nextRole
        else delete current.assigneeRole
        roleText = previousRole === current.assigneeRole ? '' : `；负责角色 ${previousRole ?? '无'} → ${current.assigneeRole ?? '无'}`
        delete current.blockedFrom
        delete current.blockedBy
        delete current.autoAdvance
        delete current.waitReason
        const movedStep = findStep(current.workflowSteps, resolvedNodeId)
        current.executionState = movedStep && isHumanWorkflowGate(current, movedStep)
          ? 'waiting_human'
          : Object.values(current.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
            ? 'running'
            : 'idle'
        if (fromNodeId !== resolvedNodeId) {
          for (let index = 0; index < (state.obligations?.length ?? 0); index++) {
            const obligation = state.obligations![index]!
            if (obligation.ticketId !== current.id || obligation.nodeId !== fromNodeId || obligation.state === 'done') continue
            const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = obligation
            state.obligations![index] = { ...rest, state: 'done', completedAt: at, updatedAt: at }
          }
        }
      } else if (keepBlocked) {
        current.blockedFrom = resolvedNodeId
      }
      activity = this.pushActivity(state, {
        ticketId: current.id,
        type: 'transition',
        from: fromNodeId,
        to: keepFinalStatus ? current.status : keepBlocked ? 'blocked' : resolvedNodeId,
        actor: input.actor || 'main',
        text: keepFinalStatus
          ? `换流程迁移（终态票，只换流程快照）：流程「${fromWorkflow?.name ?? (fromWorkflowId || '未知')}」（${fromWorkflowId || '未知'}）` +
            `→「${target.name}」（${target.templateId}）；状态保持 ${current.status}` +
            `${reason ? `；理由：${reason}` : ''}${originSuffix(origin)}`
          : keepBlocked
            ? `换流程迁移（阻塞票）：流程「${fromWorkflow?.name ?? (fromWorkflowId || '未知')}」（${fromWorkflowId || '未知'}）` +
              `→「${target.name}」（${target.templateId}）；来源节点 ${blockedFromBefore ?? 'blocked'} → ${resolvedNodeId}；状态保持 blocked` +
              `${reason ? `；理由：${reason}` : ''}${originSuffix(origin)}`
            : `换流程迁移：流程「${fromWorkflow?.name ?? (fromWorkflowId || '未知')}」（${fromWorkflowId || '未知'}）` +
              `→「${target.name}」（${target.templateId}）；节点 ${fromNodeId} → ${resolvedNodeId}${roleText}` +
              `${reason ? `；理由：${reason}` : ''}${originSuffix(origin)}`,
        ...(actorSessionId ? { actorSessionId } : {}),
      })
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
    return this.buildTicketWorkflowMigrationSuggestion(state, ticket, wanted)
  }
  /**
   * #56 R4.3：批量只读建议 —— 项目内所有票对同一目标流程复用单票逻辑。
   * 不写任何东西；权限同单票模式（项目 main / 绑定该项目票的编排会话）。
   */
  async suggestProjectWorkflowMigration(
    projectId: string,
    targetWorkflowId: string,
    actorSessionId?: string,
  ): Promise<{
    projectId: string
    targetWorkflowId: string
    tickets: TicketWorkflowMigrationSuggestion[]
    canMigrate: number
    requiresManualTarget: number
  }> {
    const wanted = String(targetWorkflowId ?? '').trim().slice(0, 120)
    if (actorSessionId) await this.assertActorRoundActive(actorSessionId)
    const { state } = await this.store.snapshot()
    const project = state.projects.find((p) => p.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    if (actorSessionId) this.callerOriginInState(state, projectId, actorSessionId, 'workflow')
    const tickets = state.tickets
      .filter((ticket) => ticket.projectId === projectId)
      .sort((left, right) => left.number - right.number)
      .map((ticket) => this.buildTicketWorkflowMigrationSuggestion(state, ticket, wanted))
    return {
      projectId,
      targetWorkflowId: wanted,
      tickets,
      canMigrate: tickets.filter((ticket) => ticket.canMigrate).length,
      requiresManualTarget: tickets.filter((ticket) => ticket.requiresManualTarget).length,
    }
  }
  /** 单票建议的纯计算（单票与批量模式共用）。 */
  private buildTicketWorkflowMigrationSuggestion(
    state: Store,
    ticket: Ticket,
    wanted: string,
  ): TicketWorkflowMigrationSuggestion {
    const project = state.projects.find((p) => p.id === ticket.projectId)
    const scope = project ? projectScope(project) : WORKSPACE_LEGACY
    const currentWorkflow = state.workflows.find((w) => w.templateId === ticket.workflowId && workflowInScope(w, scope))
    const target = state.workflows.find((w) => w.templateId === wanted)
    const targetInScope = !!target && workflowInScope(target, scope)
    const keepBlocked = ticket.status === 'blocked'
    const currentNodeId = keepBlocked
      ? (ticket.blockedFrom ?? null)
      : (isSystemState(ticket.status) ? null : ticket.status)
    const currentStep = findStep(ticket.workflowSteps, currentNodeId ?? ticket.status)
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
    else if (!targetInScope) blockers.push({ code: 'workflow_other_workspace', message: `流程模板「${wanted}」属于其它工作区，不能迁入。` })
    else if (!targetRegistered) {
      blockers.push({ code: 'workflow_not_registered', message: `项目没有登记流程「${wanted}」。` })
    }
    if (target?.kind === 'release') {
      blockers.push({
        code: 'release_workflow_migration_unsupported',
        message: '不能把任务迁入发版流程：发版票要在会话里调用 alflow_create_ticket(version) 新建（版本硬检查 + 项目级发版锁）。',
      })
    }
    const requiresManualTarget = !matched
    const message = !target
      ? `流程模板不存在：${wanted || '（空）'}；需要人工指定目标节点。`
      : matched
        ? (keepBlocked
          ? `建议迁到「${target.name}」的同名节点 ${matched.nodeId}；阻塞票迁移后保持阻塞，来源节点映射到该节点（仅建议，迁移时可不传 targetNodeId）。`
          : `建议迁到「${target.name}」的同名节点 ${matched.nodeId}（仅建议，迁移时必须显式传 targetNodeId）。`)
        : currentNodeId
          ? (keepBlocked
            ? `需要人工指定目标节点：阻塞票的来源节点 ${currentNodeId} 在「${target.name}」里没有同名节点；迁移后保持阻塞。`
            : `需要人工指定目标节点：流程「${target.name}」里没有同名节点 ${currentNodeId}。`)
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
      const scope = projectScope(project)
      const scopedTemplates = state.workflows.filter((w) => workflowInScope(w, scope))
      // #161：只解析「本作用域内已登记」的流程；项目没有任何可用流程时保持待初始化（零模板），
      // 绝不从全局数组 / 未登记模板里替用户挑一个，也不报错阻断（由面板 / 会话走 AI 设计引导）。
      const registeredIds = registeredWorkflowIds(project)
      const fallback = (project.defaultWorkflowId
        ? scopedTemplates.find((w) => w.templateId === project.defaultWorkflowId)
        : undefined)
        ?? registeredIds
          .map((id) => scopedTemplates.find((w) => w.templateId === id))
          .find((w): w is WorkflowDef => !!w)
      if (!fallback) return
      if (!project.defaultWorkflowId) project.defaultWorkflowId = fallback.templateId
      const fallbackIds = new Set(stepIds(fallback))
      for (const t of state.tickets) {
        if (t.projectId !== projectId || t.archived) continue
        if (isSystemState(t.status) || t.mergedAt) continue
        const own = scopedTemplates.find((w) => w.templateId === t.workflowId)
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
            this.notifyNeedsMapping(state, t, undefined, t.status)
          }
          continue
        }
        if (!own || !t.workflowSteps?.length) {
          if (t.workflowId === fallback.templateId
            && t.workflowRevision !== undefined
            && this.workflowRevisionOf(fallback) < t.workflowRevision) continue
          // #158：项目默认流程是 kind='release' 时，静默重写会把存量票变成「无 releaseVersion、没取过锁、
          // 未过硬检查」的在途发版票（另一台设备仍可取锁再建一张 → 双版本并发）。按待映射处理，保留原快照，不重写。
          if (fallback.kind === 'release') {
            needsMapping.push(t.id)
            if (!t.needsMapping) {
              t.needsMapping = true
              t.updatedAt = this.now()
              this.pushActivity(state, {
                ticketId: t.id,
                type: 'comment',
                actor: 'host',
                text: `流程对齐：项目默认流程「${fallback.name}」是发版流程，票没有可用的流程快照，不能静默重写进发版流程` +
                  `（发版票须经 alflow_create_ticket(version) 新建并通过版本硬检查、取得项目级发版锁）。已保留原流程等待人工映射`,
              })
              this.notifyNeedsMapping(state, t, undefined, t.status)
            }
            continue
          }
          const from = t.workflowId
          const reason = own
            ? `票没有流程快照（流程「${own.name}」仍在）`
            : `票的流程「${from || '未知'}」已不存在`
          const action = own ? '补写快照' : '重写快照'
          const oldLabels: Record<string, string> = {}
          for (const s of t.workflowSteps ?? []) {
            const id = stepIdOf(s)
            if (id && !fallbackIds.has(id)) oldLabels[id] = s.title || s.name || id
          }
          if (Object.keys(oldLabels).length) t.legacyStepLabels = { ...t.legacyStepLabels, ...oldLabels }
          ensureReleaseApprovalIntent(t, state.workflows)
          this.writeWorkflowSnapshot(t, fallback)
          if (t.route) t.workflowEdges = applyRouteToEdges(t.id, t.workflowSteps ?? [], t.workflowEdges ?? [], t.route)
          if (isReleaseTicket(t, [fallback])) t.releaseTicket = true
          else delete t.releaseTicket
          let mapping = false
          if (!fallbackIds.has(t.status) && !isSystemState(t.status)) {
            if (!t.needsMapping) {
              t.needsMapping = true
              this.notifyNeedsMapping(state, t, fallback, t.status)
            }
            needsMapping.push(t.id)
            mapping = true
          }
          t.updatedAt = this.now()
          aligned++
          this.pushActivity(state, {
            ticketId: t.id,
            type: 'comment',
            actor: 'host',
            text: `流程补写：${reason}，按项目默认模板「${fallback.name}」${action}（原 ${from || '未知'}）${mapping ? `；当前节点 ${t.status} 在新模板里不存在，等待映射` : ''}`,
          })
          continue
        }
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
            this.notifyNeedsMapping(state, t, own, t.status)
          }
        }
        const missing = new Set<string>()
        for (const ref of [...Object.keys(t.nodeSessions ?? {}), ...(t.nodeHistory ?? []).map((h) => h.nodeId)]) {
          if (!ownIds.has(ref) && !t.legacyStepLabels?.[ref]) missing.add(ref)
        }
        if (!missing.size) continue
        const note = state.activities
          .filter((a) => a.ticketId === t.id && a.type === 'comment')
          .map((a) => a.text)
          .reverse()
          .find((x) => x.startsWith('流程统一：') || x.startsWith('流程补写：'))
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
   * 启动时处理所有未归档项目：只对齐「本作用域内已经登记了流程」的项目（老项目没有 defaultWorkflowId 时取第一个已登记模板）；
   * 没有任何可用流程的项目保持待初始化（#161 零模板），不写跨作用域 default、不报错阻断；
   * 票只在「流程缺失 / 节点不存在」时才被处理（见 alignProjectWorkflows）。
   * 单个项目失败只记日志并继续：
   * 不能因为一个项目让后面的项目和 repairLegacyRounds 都不执行。
   * 模板实体还没就绪（本机模板列表为空）时整轮跳过：没有模板就没有对齐依据，硬跑只会把票改坏。
   */
  async alignAllProjects(): Promise<Array<{ projectId: string; aligned: number; needsMapping: string[]; templateMissing?: string[]; error?: string }>> {
    const templateIds = (await this.read()).state.workflows.map((w) => w.templateId)
    if (!templateIds.length) {
      console.warn('[alflow-workbench] 流程对齐已跳过：模板列表为空（模板实体尚未就绪），本轮不改任何票。')
      return []
    }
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
    await this.store.update((state) => {
      let filled = 0
      for (const ticket of state.tickets) {
        if (ticket.archived || ticket.workflowRevision !== undefined) continue
        const workflow = state.workflows.find((w) => w.templateId === ticket.workflowId)
        if (!workflow) continue
        if (ticket.workflowId !== workflow.templateId) continue
        if ((ticket.workflowVersion ?? '') !== workflow.version) continue
        if (JSON.stringify(ticket.workflowSteps ?? []) !== JSON.stringify(workflow.steps)) continue
        const contentEdges = (ticket.workflowEdges ?? [])
          .filter((edge) => !(typeof edge.id === 'string' && edge.id.startsWith(`route:${ticket.id}:`)))
          .map((edge) => {
            const { selected: _selected, ...rest } = edge
            return rest
          })
        if (JSON.stringify(contentEdges) !== JSON.stringify(workflow.edges)) continue
        if (JSON.stringify(normalizeCompletionModes(ticket.workflowCompletionModes))
          !== JSON.stringify(normalizeCompletionModes(workflow.completionModes))) continue
        ticket.workflowRevision = this.workflowRevisionOf(workflow)
        filled++
      }
      return filled
    }, { shouldCommit: (result) => (result as number) > 0 })
    return out
  }
  /**
   * 启动修复（幂等）：清掉已经不需要映射的 needsMapping 标记——
   * - 完成 / 取消：没有「当前节点」可映射，历史上被迁移 / 对齐误标过；
   * - blocked：只有 blockedFrom 在现行模板里能找回（模板缺失时退回票快照）才是历史误标；
   *   blockedFrom 被模板编辑删掉的 blocked 票是 #56 R5.2 的「真待映射」，必须保留（H2）；
   * - 当前节点在票所属流程的现行模板里仍然存在：标记是历史遗留（例如曾在 blocked 被误标、后来迁到了正常节点）。
   * 只清标记：不写活动、不动快照、不改 updatedAt；节点在模板里确实不存在的票保持待映射。
   * 清标记时同票 needs_mapping 的未读收件箱也标已读，避免留下僵尸提醒。
   */
  async repairStaleNeedsMapping(): Promise<{ cleared: number }> {
    const { result } = await this.store.update((state) => {
      const stepsByTemplate = new Map(state.workflows.map((w) => [w.templateId, new Set(stepIds(w))]))
      let cleared = 0
      for (const t of state.tickets) {
        if (t.needsMapping !== true) continue
        let stale: boolean
        if (t.status === 'blocked') {
          if (!t.blockedFrom) {
            stale = true
          } else {
            const templateIds = stepsByTemplate.get(t.workflowId)
            stale = templateIds
              ? templateIds.has(t.blockedFrom)
              : (t.workflowSteps ?? []).some((step) => stepIdOf(step) === t.blockedFrom)
          }
        } else {
          stale = isSystemState(t.status) || stepsByTemplate.get(t.workflowId)?.has(t.status) === true
        }
        if (!stale) continue
        t.needsMapping = false
        this.resolveNeedsMappingInbox(state, t.id)
        cleared++
      }
      return cleared
    }, { shouldCommit: (result) => (result as number) > 0 })
    return { cleared: result }
  }
  /**
   * #161：建票预检。项目没有「已登记且本作用域存在」的流程时返回结构化引导（非错误、不建票、不写活动），
   * 供 alflow_create_ticket / ticket.create 共用，保证口径一致。有可用流程 / 子任务 / 显式 workflowId 时返回 undefined。
   */
  async createTicketGuidance(input: {
    projectId: string
    title: string
    description?: string
    priority?: Ticket['priority']
    assigneeRole?: string
    workflowId?: string
    labels?: string[]
    parentId?: string
    route?: TicketRouteInput
    autoDispatch?: boolean
    /** #161 安全审查 SB-1：调用会话；用于在建票前校验项目工作区归属（跨工作区连引导信息也不返回）。 */
    actorSessionId?: string
    /** 宿主 `ticket.create` 的同一字段（面板把当前会话放在 creatorSessionId）：与 actorSessionId 等价参与建票授权校验。 */
    creatorSessionId?: string
  }): Promise<{
    ok: true
    created: false
    status: 'needs_workflow_design'
    projectId: string
    projectName: string
    workspaceId: string
    availableWorkflows: Array<{ templateId: string; name: string; scope: 'workspace' | 'project'; registered: boolean }>
    draft: Record<string, unknown>
    nextAction: { skill: string; instruction: string }
  } | undefined> {
    const { state } = await this.snapshot()
    const project = state.projects.find((p) => p.id === input.projectId)
    // #161 安全审查 SB-1：建票入口授权与 createTicket 同一把尺子——跨工作区不返回引导、不建票、零写入。
    const callerSessionId = input.actorSessionId ?? input.creatorSessionId
    if (project && callerSessionId) this.assertTicketCreatorInScope(state, callerSessionId, project)
    if (input.parentId || input.workflowId?.trim()) return undefined
    if (!project) return undefined
    const scope = projectScope(project)
    const scoped = state.workflows.filter((w) => workflowInScope(w, scope))
    const registered = new Set(registeredWorkflowIds(project))
    const available = scoped.filter((w) => registered.has(w.templateId))
    if (available.length > 0) return undefined
    // 默认 / 登记指向了失效模板时，把本作用域内可复用的候选也列出来（供登记或设计）。
    const candidates = scoped
      .map((w) => ({
        templateId: w.templateId,
        name: w.name,
        scope: (project.workspaceId ? 'workspace' : 'project') as 'workspace' | 'project',
        registered: registered.has(w.templateId),
      }))
    const draft: Record<string, unknown> = {
      projectId: input.projectId,
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.priority ? { priority: input.priority } : {}),
      ...(input.assigneeRole ? { assigneeRole: input.assigneeRole } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.route !== undefined ? { route: input.route } : {}),
      ...(input.autoDispatch === false ? { autoDispatch: false } : {}),
      parentId: null,
    }
    return {
      ok: true,
      created: false,
      status: 'needs_workflow_design',
      projectId: project.id,
      projectName: project.name,
      workspaceId: scope,
      availableWorkflows: candidates,
      draft,
      nextAction: {
        skill: 'alflow-workflow-builder',
        instruction:
          '加载 alflow-workflow-builder：先看 availableWorkflows 是否有可复用的本工作区模板；没有就按用户任务设计一套，' +
          '用 alflow_validate_workflow（autoFix 可用）校验通过后 alflow_import_workflow 并 alflow_set_project_workflows 设为默认；' +
          '然后用完全相同的入参重新调用 alflow_create_ticket，成功后再正常 dispatch。' +
          '不要把这个结果当成失败，不要要求用户先去建流程，也不要报「没有可用流程模板」；对用户只汇报进度（我先按这个任务设计流程，然后建票）。',
      },
    }
  }
  async createTicket(input: {
    /** #158：发版票可由调用方预生成 id（先取项目级发版锁，再建票）；重复 id → ticket_id_exists。 */
    id?: string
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
    /** #158：发版票目标版本（x.y.z），只有 workflow.kind='release' 的顶层流程票才允许 / 必须传。 */
    releaseVersion?: string
  }): Promise<Ticket> {
    const title = String(input.title ?? '').trim().slice(0, 500)
    if (!title) throw new ServiceError('标题不能为空。')
    const requestedRoute = input.route !== undefined ? parseRouteInput(input.route) : undefined
    if (input.route !== undefined && !requestedRoute) {
      throw new ServiceError(INVALID_ROUTE_MESSAGE, 422, 'invalid_route')
    }
    if (!requestedRoute && input.requireRoute && !input.parentId) {
      throw new ServiceError(ROUTE_REQUIRED_MESSAGE, 422, 'route_required')
    }
    const now = this.now()
    let actor = input.actor || 'user'
    const ticket: Ticket = {
      id: input.id ?? randomUUID(),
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
      // #163 §4.5（B-08）：自动化会话建票——owner 留空（自动化永不成为 owner），creatorSessionId 仅作创建记录；
      // 强制不自动派发（ticket.autoDispatch=false），不产生 dispatch 工作项 / 「没有编排会话」决策；活动 actor = 自动化标签。
      const automationCreator = !!input.creatorSessionId && !!automationSessionFor(state, input.creatorSessionId)
      // #161 安全审查 SB-1：建票即绑定调用方为 owner，先确认调用会话可作用于目标项目（跨工作区零写入拒绝）。
      // 自动化会话以「绑定项目」为授权来源（工具层 / 宿主命令已校验绑定），不走工作区关联校验。
      if (!automationCreator && input.creatorSessionId) this.assertTicketCreatorInScope(state, input.creatorSessionId, project)
      // #158：调用方可预生成 id（先取发版锁再建票）时必须查重，不能静默造出两张同 id 票。
      if (input.id && state.tickets.some((t) => t.id === input.id)) {
        throw new ServiceError('任务 id 已存在，不能重复创建。', 409, 'ticket_id_exists')
      }
      if (automationCreator && input.parentId) {
        throw new ServiceError('项目自动化会话不能创建子任务。', 403, 'automation_tool_denied')
      }
      if (automationCreator) {
        ticket.creatorSessionId = input.creatorSessionId
        ticket.autoDispatch = false
        actor = automationSessionLabel(input.creatorSessionId!)
      } else if (input.creatorSessionId) {
        ticket.sessionId = input.creatorSessionId
        ticket.creatorSessionId = input.creatorSessionId
      }
      let parent: Ticket | undefined
      if (input.parentId) {
        parent = state.tickets.find((t) => t.id === input.parentId)
        if (!parent) throw new ServiceError('父任务不存在。', 404, 'parent_not_found')
        if (parent.archived) throw new ServiceError('父任务已归档，不能在它下面建子任务。', 422, 'parent_archived')
        if (isFinalStatus(parent.status)) throw new ServiceError('父任务已经结束，不能再在它下面建子任务。', 422, 'parent_finished')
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
        if (!automationCreator) ticket.sessionId = input.creatorSessionId ?? parent.sessionId ?? ticket.sessionId
        ticket.creatorSessionId = input.creatorSessionId ?? parent.creatorSessionId ?? parent.sessionId ?? ticket.creatorSessionId
      }
      const requested = input.workflowId?.trim() || undefined
      const scope = projectScope(project)
      const scopedTemplates = state.workflows.filter((w) => workflowInScope(w, scope))
      if (requested) {
        const found = state.workflows.find((w) => w.templateId === requested)
        if (!found) throw new ServiceError(`流程模板不存在：${requested}`, 422, 'workflow_not_found')
        if (!workflowInScope(found, scope)) {
          throw new ServiceError(
            `流程模板「${requested}」不属于这个项目的工作区；可用流程：${registeredWorkflowIds(project).filter((id) => scopedTemplates.some((w) => w.templateId === id)).join('、') || '无（可让 AI 按任务设计流程）'}`,
            403,
            'workflow_other_workspace',
          )
        }
        if (!isWorkflowRegistered(project, requested)) {
          throw new ServiceError(
            `项目没有登记流程「${requested}」（已登记：${registeredWorkflowIds(project).join('、') || '无'}）；可先用 alflow_set_project_workflows 登记，或让 AI 按任务设计流程。`,
            422,
            'workflow_not_registered',
          )
        }
      }
      // #161：只在项目作用域内解析已登记流程；不再回退到全局数组第一个模板。
      const registered = registeredWorkflowIds(project)
      const wanted = requested
        ?? (project.defaultWorkflowId && registered.includes(project.defaultWorkflowId) ? project.defaultWorkflowId : undefined)
        ?? registered.find((id) => scopedTemplates.some((w) => w.templateId === id))
      let workflow = wanted ? scopedTemplates.find((w) => w.templateId === wanted) : undefined
      // 兼容历史：未迁移的「无归属」旧模板（仅旧测试 / 旧档兼容；迁移后运行时不存在）在项目无默认时仍取第一套。
      if (!workflow && !requested && !project.defaultWorkflowId) {
        workflow = scopedTemplates.find((w) => !w.workspaceId)
      }
      const parentSnapshot = parent?.workflowSteps?.length ? parent : undefined
      if (!workflow && !parentSnapshot) {
        // 数据层最后守卫；工具 / 命令层先预检并返回 needs_workflow_design，不把 this 暴露给用户。
        throw new ServiceError('还没有可用的流程模板，请先导入。', 422, 'no_workflow')
      }
      if (!project.defaultWorkflowId && workflow) project.defaultWorkflowId = workflow.templateId
      const snapshot = workflow ? snapshotWorkflow(workflow) : { workflowId: '', steps: [], edges: [], completionModes: [] }
      ticket.workflowId = snapshot.workflowId
      ticket.workflowVersion = workflow?.version
      if (workflow) ticket.workflowRevision = this.workflowRevisionOf(workflow)
      ticket.workflowSteps = snapshot.steps
      ticket.workflowEdges = snapshot.edges
      if (snapshot.completionModes.length) ticket.workflowCompletionModes = snapshot.completionModes
      if (parent?.workflowSteps?.length) {
        ticket.workflowId = parent.workflowId
        ticket.workflowVersion = parent.workflowVersion
        if (parent.workflowRevision !== undefined) ticket.workflowRevision = parent.workflowRevision
        else delete ticket.workflowRevision
        ticket.workflowSteps = JSON.parse(JSON.stringify(parent.workflowSteps)) as Ticket['workflowSteps']
        ticket.workflowEdges = JSON.parse(JSON.stringify(parent.workflowEdges)) as Ticket['workflowEdges']
        if (parent.workflowCompletionModes?.length) {
          ticket.workflowCompletionModes = JSON.parse(JSON.stringify(parent.workflowCompletionModes)) as Ticket['workflowCompletionModes']
        } else {
          delete ticket.workflowCompletionModes
        }
      }
      const effectiveWorkflow = state.workflows.find((w) => w.templateId === ticket.workflowId)
      const releaseFlow = !!effectiveWorkflow && isReleaseTicket(ticket, [effectiveWorkflow])
      if (releaseFlow) ticket.releaseTicket = true
      else delete ticket.releaseTicket
      // #158：发版票约束下沉到领域层（面板 ticket.create 也走这里），不能只靠工具层。
      // 子任务不是发版票（M8）：不要求 releaseVersion，也不占项目级发版锁。
      const releaseVersionInput = typeof input.releaseVersion === 'string' ? input.releaseVersion.trim() : ''
      if (parent) {
        delete ticket.releaseVersion
      } else if (releaseFlow) {
        if (!releaseVersionInput) {
          throw new ServiceError(
            '发版流程建票必须传 releaseVersion（目标版本 x.y.z）；面板不能建发版票，请在会话里调用 alflow_create_ticket(version) 创建。',
            422,
            'release_version_required',
          )
        }
        if (!isReleaseVersionFormat(releaseVersionInput)) {
          throw new ServiceError(
            `目标版本「${releaseVersionInput}」格式不合法，应为 x.y.z（可选 v 前缀，3 段数字，不接受预发布后缀）。`,
            422,
            'release_version_invalid',
          )
        }
        const holders = localReleaseLockHolders(state, input.projectId)
        if (holders.length) {
          throw new ServiceError(
            `项目里已有在途发版票 #${holders[0]!.number}（${holders[0]!.status}）；先收口该票（done / cancelled）再建新发版票。`,
            409,
            'release_lock_held',
            { holders },
          )
        }
        ticket.releaseVersion = releaseVersionInput
      } else if (releaseVersionInput) {
        throw new ServiceError('只有 kind=release 的发版流程才能传 releaseVersion；普通流程建票不要带这个字段。', 422, 'release_version_unexpected')
      }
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
      ticket.workflowEdges = applyRouteToEdges(ticket.id, ticket.workflowSteps, ticket.workflowEdges, route)
      const entry = findStartStep(ticket.workflowSteps, ticket.workflowEdges)
      ticket.status = entry ? stepIdOf(entry) : KEEP_CURRENT
      ensureReleaseApprovalIntent(ticket, state.workflows)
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
      // #163 §4.5：自动化建票强制不自动派发——不写 held / dispatch / no-main decision 任何工作项。
      if (!automationCreator && startStep && startStep.assigneeRole && !isHumanWorkflowGate(ticket, startStep)) {
        const risk = riskyWorkflowNode(ticket, startStep)
        const visit = lastVisitStartedAt(state, ticket, ticket.status)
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
    this.assertCallerIdentified(actorSessionId, 'ticket')
    const now = this.now()
    let ticket!: Ticket
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能改路线。', 422, 'ticket_archived')
      if (isFinalStatus(current.status)) throw new ServiceError('任务已处于终态，不能改路线。', 422, 'final_status')
      if (state.projects.find((p) => p.id === current.projectId)?.archived) {
        throw new ServiceError('项目已归档，不能改路线。', 422, 'project_archived')
      }
      this.assertCallerIdentified(actorSessionId, 'ticket')
      if (!this.isTicketOwnerForActor(current, actorSessionId)) {
        throw new ServiceError(TICKET_NOT_OWNER_MESSAGE, 403, TICKET_NOT_OWNER_CODE)
      }
      const origin = `票 #${current.number} 的 owner 会话 ${shortSessionId(actorSessionId!)}`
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
    const toDeviceId = crossDeviceText(typeof input.toDeviceId === 'string' ? input.toDeviceId.trim() : '', 120)
    if (!toDeviceId) {
      throw new ServiceError('执行设备转移必须提供 toDeviceId。', 422, 'to_device_required')
    }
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
  /** #53：流转后的 executionState（普通流转与状态修回共用，避免修回只改 status 留下陈旧的等待态）。 */
  private executionStateAfterTransition(moved: Ticket, to: string): Ticket['executionState'] {
    const targetStep = findStep(moved.workflowSteps, to)
    return isFinalStatus(to)
      ? 'done'
      : to === 'blocked'
        ? 'blocked'
        : targetStep && isHumanWorkflowGate(moved, targetStep)
          ? 'waiting_human'
          : Object.values(moved.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
            ? 'running'
            : 'idle'
  }
  /** 唯一的迁移入口。 */
  async moveTicket(request: TransitionRequest): Promise<{ ticket: Ticket; activity: Activity; persistCheck?: PersistCheckHint }> {
    const mainOverrideReason = normalizeMainOverrideReason(request.actor, request.mainOverrideReason)
    if (request.hostPolicy && request.actor !== 'host') {
      throw new ServiceError(
        'hostPolicy 只能由宿主自动流转使用；main 代表用户流转请填写 overrideReason，普通流转不要传 hostPolicy。',
        403,
        'host_policy_forbidden',
      )
    }
    const hostAutoFlow = request.actor === 'host' && !!request.hostPolicy
    // #155：置 blocked 必须先有非空尝试记录（四要素），缺字段 / tried 为空 → 422 且零副作用。
    // #58 回归：宿主因环境开通熔断自动置 blocked 是机器事件，没有人工四要素报告，不走此必填校验。
    const hostEnvCircuitBlock = request.actor === 'host' && request.hostPolicy?.kind === 'env-circuit-break'
    let blockedReportInput: BlockedReport | undefined
    if (request.to === 'blocked' && !hostEnvCircuitBlock) {
      const parsed = normalizeBlockedReportInput(request.blockedReport)
      if (!parsed.ok) throw new ServiceError(parsed.message, 422, parsed.code)
      blockedReportInput = parsed.report
    }
    const overrideBypassed: string[] = []
    if (request.transitionKey && request.actor === 'host') {
      const before = await this.store.snapshot()
      const ticketBefore = this.getTicket(before.state, request.ticketId)
      const prior = [...before.state.activities].reverse().find((item) =>
        item.ticketId === request.ticketId
        && item.type === 'transition'
        && item.transitionKey === request.transitionKey)
      if (prior) {
        if (ticketBefore.status === request.to) {
          return { ticket: ticketBefore, activity: prior }
        }
        if (prior.from !== undefined && ticketBefore.status === prior.from) {
          let repaired!: Ticket
          await this.store.update((state) => {
            const current = this.getTicket(state, request.ticketId)
            if (current.status !== prior.from) {
              repaired = current
              return
            }
            const repairedTicket = applyTransition(current, {
              ...request,
              skipRemaining: false,
              skipReason: undefined,
            }, this.now())
            delete repairedTicket.autoAdvance
            repairedTicket.waitReason = undefined
            repairedTicket.executionState = this.executionStateAfterTransition(repairedTicket, request.to)
            this.touchEnv(repairedTicket)
            const repairedIndex = state.tickets.findIndex((item) => item.id === request.ticketId)
            state.tickets[repairedIndex] = repairedTicket
            repaired = JSON.parse(JSON.stringify(repairedTicket)) as Ticket
            this.pushActivity(state, {
              ticketId: current.id,
              type: 'comment',
              actor: 'host',
              text: `状态被回退到 ${prior.from}，宿主按已结算流转修回 ${request.to}。`,
              effectId: `transition-repair:${request.transitionKey}`,
              transitionKey: request.transitionKey,
              hostAudit: true,
            })
          })
          return { ticket: repaired, activity: prior }
        }
        let note!: Activity
        await this.store.update((state) => {
          note = this.pushActivity(state, {
            ticketId: request.ticketId,
            type: 'comment',
            actor: 'host',
            text: `同 transitionKey 的宿主流转已结算（${prior.from ?? '?'} → ${prior.to ?? request.to}），当前状态为 ${ticketBefore.status}，未自动修回，交 main 决定。`,
            effectId: `transition-conflict:${request.transitionKey}`,
            transitionKey: request.transitionKey,
            hostAudit: true,
          })
        })
        return { ticket: ticketBefore, activity: note }
      }
    }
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
    let approvalReplayAtPreflight = false
    const localDeviceId = request.localDeviceId ?? (await this.resolveLocalDeviceId())
    {
      const { state } = await this.store.snapshot()
      const current = this.getTicket(state, request.ticketId)
      const sourceStep = findStep(current.workflowSteps, current.status)
      const edge = outgoingEdges(current.status, current.workflowEdges).find((e) => e.to === request.to)
      const isReject = edge?.kind === 'reject'
      const targetStep = findStep(current.workflowSteps, request.to)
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
      const noPreviewDeclared = envTemplateIsNoPreview(this.envTemplateFor(current, project))
      const repoHeads = current.worktree ? await this.repositoryHeads(current) : undefined
      const branchHead = repoHeads?.primary
      const previewMeta = current.env?.status === 'active' ? current.env.preview : undefined
      const previewIsCurrent = !!previewMeta && !!repoHeads
        && staleRepositoryIds(previewMeta.commits, repoHeads, previewMeta.commit).length === 0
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
      const integrationTestOk = integrationSatisfiesTest({
        ticket: current,
        children: unarchivedChildren(state.tickets, current.id),
        previewCommit: noPreviewDeclared ? branchHead : previewMeta?.commit,
        head: branchHead,
      })
      const testIsCurrent = noPreviewDeclared
        ? functionalTestIsCurrent || integrationTestOk
        : !!previewMeta && (previewTestIsCurrent || integrationTestOk)
      const evidenceStep = sourceStep?.requiresPreview
        ? sourceStep
        : (current.workflowSteps.find((s) => s.requiresPreview === true && s.evidence === 'qa')
          ?? current.workflowSteps.find((s) => s.requiresPreview === true))
      const alternative = alternativeEvidenceSatisfiesTest({ ticket: current, branchHead, step: evidenceStep, project })
      const altAccepted = !testIsCurrent && alternative.accepted
      const markAlternativeAccepted = (): void => {
        alternativeAcceptedBy = alternative.source === 'step' ? 'step' : 'project'
      }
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
          if (altAccepted) { if (decision === 'pass') markAlternativeAccepted() }
          else if (!allowOverride('preview_not_current')) {
            throw new ServiceError('当前分支没有与 HEAD 一致的可用验收预览，不能确认。', 409, 'preview_not_current')
          }
        }
        if (!testIsCurrent) {
          if (altAccepted) { if (decision === 'pass') markAlternativeAccepted() }
          else {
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
          commit: altAccepted
            ? (current.functionalTest?.commit ?? branchHead ?? 'unknown')
            : (noPreviewDeclared
              ? (functionalTestIsCurrent ? current.functionalTest!.commit : (branchHead ?? current.mergedRev ?? 'unknown'))
              : (previewMeta?.commit ?? branchHead ?? current.mergedRev ?? 'unknown')),
          ...(repoHeads ? { commits: repoHeads } : {}),
          ...(noPreviewDeclared
            ? { runId: functionalTestIsCurrent ? current.functionalTest!.runId : 'integration' }
            : (previewMeta?.runId ? { runId: previewMeta.runId } : {})),
          ...(!noPreviewDeclared && previewMeta?.artifactHash ? { artifactHash: previewMeta.artifactHash } : {}),
          ...((request.userDecision?.note ?? mainOverrideReason)?.trim()
            ? { note: (request.userDecision?.note ?? mainOverrideReason)!.trim().slice(0, 2000) }
            : {}),
          decidedBy: request.actor === 'user' ? 'user' : 'main',
          ...(mainOverrideReason ? { overrideReason: mainOverrideReason } : {}),
          decidedAt: this.now(),
        }
      }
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
            if (!request.actorSessionId || !this.isTicketOwnerForActor(current, request.actorSessionId)) {
              throw new ServiceError(
                '对话批准只能由发版票的 owner 会话落票 / 重放；当前会话不是这张票的 owner（owner 失联时由用户在面板「改绑给当前会话」后再落票）。',
                403,
                'ticket_owner_required',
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
          if (!approvalReplay) {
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
            if (!(request.actor === 'user' && request.releaseDecision)) {
              if (!request.actorSessionId || !this.isTicketOwnerForActor(current, request.actorSessionId)) {
                throw new ServiceError(
                  '跨审批边界的对话批准只能由发版票的 owner 会话落票；当前会话不是这张票的 owner（owner 失联时由用户在面板「改绑给当前会话」后再落票）。',
                  403,
                  'ticket_owner_required',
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
              via: 'chat' as const,
              ...(quote ? { quote } : {}),
              ...(request.actorSessionId ? { sessionId: request.actorSessionId } : {}),
              ...(localDeviceId ? { deviceId: localDeviceId } : {}),
            }
          }
        }
      }
      if (!isReject && sourceStep?.requiresPreview && request.to !== 'blocked' && request.to !== 'cancelled' && !hostAutoFlow) {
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
          if (releaseGoverned || !allowOverride('release_approval_required')) {
            throw new ServiceError('正式发布计划还没有得到用户批准。', 409, 'release_approval_required')
          }
        }
      }
      if (!isReject && sourceStep?.requiresReleasePlan && !current.release?.plan) {
        if (releaseGoverned || !allowOverride('release_plan_missing')) {
          throw new ServiceError('发布准备节点还没有生成 ReleasePlan。', 409, 'release_plan_missing')
        }
      }
      if (!isReject && sourceStep?.requiresReleaseLive && current.release?.execution?.status !== 'live') {
        if (!allowOverride('release_not_live')) {
          throw new ServiceError('所有正式发布目标还没有确认 live，不能流转。', 409, 'release_not_live')
        }
      }
      if (hostAutoFlow && request.hostPolicy?.kind === 'subtask-close' && isMergeStep(sourceStep) && request.to === 'done') {
      } else if (mainOverrideReason && isMergeStep(sourceStep) && request.to !== 'blocked' && request.to !== 'cancelled' && !isReject) {
        allowOverride('merge_preconditions')
      } else if (isMergeStep(sourceStep) && request.to !== 'blocked' && request.to !== 'cancelled' && !isReject) {
        if (project?.repoPath) {
          const trunk = mainBranchOf(project)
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
    const actorDeviceName = localDeviceId ? await this.resolveDeviceName(localDeviceId) : undefined
    let fromStatus: string | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, request.ticketId)
      fromStatus = current.status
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
          if ((txCrosses || (txSourceGate && approvalReplayAtPreflight)) && !txReplay && !releaseApprovalToWrite) {
            throw new ServiceError(
              '正式发布计划还没有得到用户批准（或审批已失效），不能跨过发布审批向前迁移。',
              403,
              'release_approval_required',
            )
          }
          const writingChatApproval = !!releaseApprovalToWrite && releaseApprovalToWrite.decidedBy === 'main'
          if (!(request.actor === 'user' && request.releaseDecision) && (txSourceGate || writingChatApproval)) {
            if (!request.actorSessionId || !this.isTicketOwnerForActor(current, request.actorSessionId)) {
              throw new ServiceError(
                '对话批准只能由发版票的 owner 会话落票 / 重放；落盘前复查发现 owner 已改绑，请由当前 owner 重新确认。',
                403,
                'ticket_owner_required',
              )
            }
          }
        }
      }
      const hostBypassed = (check.bypassed ?? []).filter((code) => code.startsWith('host:')).map((code) => code.slice(5))
      const hostBypass = (code: string): boolean => {
        if (request.actor !== 'host' || !request.hostPolicy?.bypass.some((item) => item === code)) return false
        if (!hostBypassed.includes(code)) hostBypassed.push(code)
        return true
      }
      let completionToWrite: Ticket['completion'] | undefined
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
            version: request.completion.version ?? request.releaseRecord?.version,
            releaseTicketId: request.completion.releaseTicketId ?? request.releaseRecord?.releaseTicketId,
          },
          { now: this.now(), releaseTicketExists: (id) => state.tickets.some((t) => t.id === id) },
        )
        if (!completionCheck.ok) throw new ServiceError(completionCheck.message, 422, completionCheck.code)
        completionToWrite = completionCheck.record
      }
      if (completionToWrite && sameCompletionRecord(current.completion, completionToWrite)) completionToWrite = undefined
      if (releaseRecordToWrite && sameReleaseRecord(current.releaseRecord, releaseRecordToWrite)) releaseRecordToWrite = undefined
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
      const sourceRef = current.nodeSessions?.[current.status]
      const sourceStep = findStep(current.workflowSteps, current.status)
      if (sourceStep?.critical) {
        const supersededWithoutResult = !!sourceRef?.supersededAt && !sourceRef.resultStatus && !sourceRef.verdict
        const missingExecution = !sourceRef || !sourceRef.finishedAt || supersededWithoutResult
        const needVerdict = sourceStep.gate || sourceStep.evidence === 'review' || sourceStep.evidence === 'qa'
        const missingVerdict = needVerdict && !sourceRef?.verdict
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
      delete current.autoAdvance
      const rejectMove = outgoingEdges(current.status, current.workflowEdges).find((e) => e.to === request.to)?.kind === 'reject'
      const hadReleaseAnchor = current.releaseApprovalRequired === true || ticketRequiresReleaseApproval(current, state.workflows)
      const moved = applyTransition(current, effective, this.now())
      if (hadReleaseAnchor) moved.releaseApprovalRequired = true
      ensureReleaseApprovalIntent(moved, state.workflows)
      const movedTargetStep = findStep(moved.workflowSteps, request.to)
      const currentTemplate = state.workflows.find((w) => w.templateId === current.workflowId)
      const clearedNeedsMapping = current.needsMapping === true
        && !!findStep(current.workflowSteps, request.to)
        && (!currentTemplate || !!findStep(currentTemplate.steps, request.to))
      if (clearedNeedsMapping) moved.needsMapping = false
      if (releaseRecordToWrite) {
        moved.releaseRecord = releaseRecordToWrite
        moved.releaseRecords = pushReleaseRecordHistory(current, releaseRecordToWrite)
      }
      if (completionToWrite) moved.completion = completionToWrite
      if (acceptanceToWrite) moved.acceptance = acceptanceToWrite
      if (releaseApprovalToWrite) {
        moved.release = { ...(moved.release ?? {}), approval: releaseApprovalToWrite }
      }
      if (sourceStep?.recoveryKind === 'release-rollback' && movedTargetStep?.requiresReleasePlan === true && moved.release) {
        const rollback = moved.release.rollback
        if (rollback) moved.release = { rollback }
        else delete moved.release
      }
      moved.waitReason = undefined
      // #155：迁 blocked 时写结构化四要素报告 + 用户收件箱 user.blocking_failure 一行（四要素可见）。
      if (request.to === 'blocked' && blockedReportInput) {
        const report: BlockedReport = {
          ...blockedReportInput,
          ...(blockedReportInput.nodeId ? {} : { nodeId: current.status }),
          ...(blockedReportInput.round !== undefined
            ? {}
            : (current.nodeSessions?.[current.status]?.round !== undefined
              ? { round: current.nodeSessions[current.status]!.round }
              : {})),
          ...(blockedReportInput.at !== undefined ? {} : { at: this.now() }),
        }
        moved.blockedReport = report
        // 一条 blocked 上报一条用户待办：title/需要你做什么/主操作按 UI 设计 §3.9。
        appendMessageToState(state, {
          messageType: 'user.blocking_failure',
          factKey: `ticket:${moved.id}:blocking-failure:${moved.version + 1}`,
          ticketId: moved.id,
          ticketNumber: moved.number,
          projectId: moved.projectId,
          nodeId: report.nodeId ?? current.status,
          ...(report.round !== undefined ? { round: report.round } : {}),
          title: blockedFailureTitle(report.where),
          detail: blockedFailureDetail(report),
          whatUserMustDo: [...report.whatYouMustDo].slice(0, 200).join(''),
          action: { label: '查看阻塞原因', target: { surface: 'ticket', ticketId: moved.id, focus: 'deliverable' } },
          actor: 'host',
          producer: 'blockedReport',
        }, this.now())
      }
      // #80：解除限流熔断（blocked → blockedFrom / 其它节点）→ 同票同节点连续 429 计数清零。
      if (current.status === 'blocked' && request.to !== 'blocked') delete moved.rateLimit
      // #155 N3：离开 blocked（blocked → blockedFrom 等）后旧 blockedReport 失效，不留 stale 字段。
      if (current.status === 'blocked' && request.to !== 'blocked') delete moved.blockedReport
      moved.executionState = isFinalStatus(request.to)
        ? 'done'
        : request.to === 'blocked'
          ? 'blocked'
          : movedTargetStep && isHumanWorkflowGate(moved, movedTargetStep)
            ? 'waiting_human'
            : Object.values(moved.nodeSessions ?? {}).some((ref) => !ref.finishedAt && !ref.interruptedAt && !ref.supersededAt)
              ? 'running'
              : 'idle'
      if (isFinalStatus(moved.status)) delete moved.remoteExecutionStatus
      const movedSourceRef = moved.nodeSessions?.[current.status]
      if (movedSourceRef) {
        delete movedSourceRef.interruptedAt
        delete movedSourceRef.autoResume
      }
      this.touchEnv(moved)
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
        text: `${baseTransitionText}${skipText}${overrideText}${hostText}${clearedNeedsMapping ? '；已清除待映射' : ''}${originSuffix(request.originLabel)}`,
        ...(override ? { mainOverride: override } : {}),
        ...(request.actorSessionId ? { actorSessionId: request.actorSessionId } : {}),
        ...(request.transitionKey && request.actor === 'host' ? { transitionKey: request.transitionKey, hostAudit: true as const } : {}),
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
    if (!isReleaseTicket(releaseTicket, state.workflows)) {
      throw new ServiceError(
        `票 #${releaseTicket.number} 不是发版票：它不是用发版流程（kind='release'）建出来的票。`,
        422,
        'release_ticket_not_release_flow',
      )
    }
    if (input.actorSessionId) {
      this.assertCallerIdentified(input.actorSessionId, 'release')
      if (!this.isTicketOwnerForActor(releaseTicket, input.actorSessionId)) {
        throw new ServiceError(TICKET_NOT_OWNER_MESSAGE, 403, TICKET_NOT_OWNER_CODE)
      }
    }
    const origin = input.actorSessionId ? `票 #${releaseTicket.number} 的 owner 会话 ${shortSessionId(input.actorSessionId)}` : undefined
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
        if (wroteRecord.activity || wroteCompletion?.activity) {
          await this.comment(child.id, reason, input.actor, input.attribution.actorSessionId, input.attribution)
        }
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
      transitionKey: `subtask-close:${ticketId}:${child.status}:${child.mergedRev ?? 'no-merge'}`,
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
        ...(lists ? { merged: lists.merged, skipped: lists.skipped } : {}),
      })
      return { status: 'deferred', ticket }
    }
    if (parent0.integration?.status === 'conflict') {
      const conflictRepo = repos.find((repo) => repo.id === (parent0.integration?.conflict?.repositoryId ?? 'primary'))
      const usable = conflictRepo ? await runGit(conflictRepo.worktree.path, ['rev-parse', 'HEAD']).then(() => true).catch(() => false) : false
      const held = usable && !!conflictRepo && !!(await mergeHeadOf(conflictRepo.worktree.path))
      if (!abortOnConflict && (!usable || held || !parent0.integration.conflict?.aborted)) return { status: 'conflict', ticket: await latest() }
      if (abortOnConflict && held) return { status: 'conflict', ticket: await latest() }
    }
    if (abortOnConflict) {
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
    const merged: TicketIntegration['merged'] = (parent0.integration?.merged ?? []).map((m) => ({ ...m }))
    const skipped: TicketIntegration['skipped'] = (parent0.integration?.skipped ?? []).map((s) => ({ ...s }))
    for (const repo of repos) {
      let parentBranch: string | undefined
      for (const child of doneChildren) {
        const childWorktree = repo.primary ? child.worktree : child.repositoryWorktrees?.[repo.id]
        if (!childWorktree?.branch) continue
        let childHead: string
        try {
          childHead = await runGit(repo.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${childWorktree.branch}`])
        } catch (error) {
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
          if (recorded) continue
          if (skippedEntry) skippedEntry.reason = INTEGRATION_SKIP_CONTAINED
          else skipped.push({ ticketId: child.id, number: child.number, reason: INTEGRATION_SKIP_CONTAINED })
          continue
        }
        const repoSuffix = repo.primary ? '' : `（${repoDisplayName(project, repo.id)}）`
        try {
          parentBranch ??= (await runGit(repo.worktree.path, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => '')).trim()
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
          const conflict = { ticketId: child.id, number: child.number, branch: childWorktree.branch, files: files.slice(0, 50), at: this.now(), repositoryId: repo.id }
          if (abortOnConflict) {
            await runGit(repo.worktree.path, ['merge', '--abort']).catch(() => undefined)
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
    if (settledSame(parent0.integration, merged, skipped, head)) return { status: 'integrated', ticket: await latest() }
    const ticket = await writeIntegration({ status: 'integrated', merged, skipped, conflict: undefined, deferredReason: undefined, ...(head ? { head } : {}) })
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
    const staleDecisions = (state.obligations ?? []).filter(
      (item) => item.ticketId === parent.id && item.kind === 'decision' && item.dedupeKey !== dedupeKey
        && isActiveObligation(item) && item.dedupeKey.startsWith(`decision:${parent.id}:${parent.status}:integration:`),
    )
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
    const localDeviceId = await this.resolveLocalDeviceId()
    if (localDeviceId && parent.executionDeviceId && parent.executionDeviceId !== localDeviceId) return nope('not_execution_device')
    if (parentInDelivery(parent)) return nope('parent_in_delivery')
    if (parent.env?.retry?.brokeAt !== undefined) return nope('preview_failed', parent)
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
    // #169：父票已过目标（自定义流程 QA1 → QA2 / QA 后的非交付节点）时不能再被自动推进「拉回」目标：
    // 那会让 worker 每轮把父票从 QA2 移回 QA1，刚建好的 QA2 派发项变成 node_not_current，形成往返而不是推进。
    // 用与 suppressParentCurrentDispatch 相同的 orderedFromEntry 位置关系判断；已到 / 已过目标都按「晚到子任务补集成」处理。
    const ordered = orderedFromEntry(parent)
    const targetIndex = ordered.indexOf(target)
    const currentIndex = ordered.indexOf(parent.status)
    const atOrPastTarget = currentIndex >= 0 && targetIndex >= 0 && currentIndex >= targetIndex
    if (atOrPastTarget) {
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
    if (isUserAcceptanceStep(targetStep)) {
      if (await this.parentPreviewBackoff(integration.ticket)) return nope('preview_backoff', integration.ticket, target)
      const preview = await this.ensureParentPreview(integration.ticket)
      if (preview === 'waiting') {
        await this.setWaitReason(parentId, 'waiting_env', '等待父任务集成预览就绪', 'host')
        return nope('waiting_env', integration.ticket, target)
      }
      if (preview === 'failed') {
        const latest = this.getTicket((await this.store.snapshot()).state, parentId)
        if (latest.env?.retry?.brokeAt !== undefined) return nope('preview_failed', latest, target)
        const envRetry = latest.env?.status === 'failed' ? latest.env.retry : undefined
        if (envRetry?.nextRetryAt !== undefined) {
          const minutes = Math.max(1, Math.round((envRetry.nextRetryAt - this.now()) / 60_000))
          await this.setWaitReason(
            parentId,
            'waiting_env',
            `父任务集成预览未能就绪，${minutes} 分钟后自动重试；修复后可 alflow_deploy_preview 立即重试`,
            'host',
            { dedupeExisting: true },
          )
        } else {
          await this.deferParentPreviewRetry(parentId)
        }
        const envFailed = this.getTicket((await this.store.snapshot()).state, parentId).env?.status === 'failed'
        await this.notifyResultMissing(parentId, parent.status, undefined, {
          reason: 'decision_required',
          detail: envFailed
            ? envRetry
              ? '子任务全部完成，但父任务集成预览环境开通失败；已按 1/2/4 分钟退避自动重试（最多 3 次，仍失败转 blocked），修复环境后可 alflow_deploy_preview 立即重试'
              : `子任务全部完成，但父任务集成预览环境开通失败；修复环境后可 alflow_deploy_preview 立即重试，否则宿主每 ${PARENT_PREVIEW_RETRY_MINUTES} 分钟自动重试`
            : `子任务全部完成，但父任务集成预览部署失败；修复后可 alflow_deploy_preview 立即重试，否则 ${PARENT_PREVIEW_RETRY_MINUTES} 分钟后自动重试`,
        })
        return nope('preview_failed', integration.ticket, target)
      }
      if (integration.ticket.integration?.previewRetryAt) await this.clearParentPreviewRetry(parentId)
    }
    const transitionChildren = (await this.store.snapshot()).state.tickets
      .filter((item) => item.parentId === parentId)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((item) => `${item.id}:${item.status}`)
      .join(',')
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
      transitionKey: `parent-advance:${parentId}:${parent.status}:${target}:${transitionChildren}`,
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
    const envRetryAt = parent.env?.status === 'failed' ? parent.env.retry?.nextRetryAt : undefined
    const retryAt = envRetryAt ?? parent.integration?.previewRetryAt
    if (!retryAt || retryAt <= this.now()) return false
    const head = parent.worktree ? await runGit(parent.worktree.path, ['rev-parse', 'HEAD']).catch(() => '') : ''
    const ready = !!head && parent.env?.status === 'active' && parent.env.preview?.commit === head
    return !ready
  }
  /** M3：预览失败（构建失败 / 环境开通失败）→ 记 previewRetryAt（5 分钟后）+ waiting_env；worker 到期前不再重建预览。 */
  private async deferParentPreviewRetry(parentId: string): Promise<void> {
    await this.store.update((s) => {
      const current = this.getTicket(s, parentId)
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
        if (parent.integration?.status === 'conflict' && parent.integration.conflict?.aborted) {
          const reintegrated = await this.integrateChildren(parent.id).catch((error) => {
            console.warn(`[alflow-workbench] 重新集成中止的合并冲突失败：#${parent.number}：${error instanceof Error ? error.message : String(error)}`)
            return undefined
          })
          if (reintegrated && reintegrated.status !== 'integrated' && !reintegrated.ticket.integration?.conflict?.aborted) {
            await this.pushIntegrationDecision(parent.id)
          }
        }
        continue
      }
      const children = unarchivedChildren(state.tickets, parent.id)
      if (!children.length || !allChildrenFinal(children)) continue
      if (parent.integration?.status === 'conflict' && !parent.integration.conflict?.aborted) continue
      if (parent.env?.retry?.brokeAt !== undefined) continue
      const envRetryAt = parent.env?.status === 'failed' ? parent.env.retry?.nextRetryAt : undefined
      const retryAt = envRetryAt ?? parent.integration?.previewRetryAt ?? 0
      const envActive = parent.env?.status === 'active'
      if (retryAt > this.now() && !envActive) continue
      if (parent.waitReason === 'waiting_env' && !envActive && !retryAt) continue
      const target = pickParentAdvanceTarget(parent)
      if (!target) continue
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
      const abortedHint = conflict.aborted
        ? `上次合并已中止、主干不变，还没有留置的 merge；宿主下次自动推进会重新集成并留置，之后再收尾。`
        : '请先在父任务上重新集成。'
      throw new ServiceError(
        `${repositoryLabel} worktree 没有指向子任务 #${conflict.number} 分支（${conflict.branch}）的进行中 merge，不能按收尾提交；${abortedHint}`,
        409,
        'integration_merge_head_mismatch',
      )
    }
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
    const deleted = new Set(changes.filter((entry) => entry.status === 'D').map((entry) => entry.path))
    const withMarkers: string[] = []
    for (const file of normalizeWorktreePaths(cwd, conflict.files)) {
      const info = await lstat(join(cwd, file)).then((value) => value, () => undefined)
      if (!info) {
        if (!deleted.has(file)) withMarkers.push(file)
        continue
      }
      if (!info.isFile()) {
        if (!deleted.has(file)) withMarkers.push(`${file}（非常规文件，未检查）`)
        continue
      }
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
    const gitlinks = await addedGitlinks(cwd)
    if (gitlinks.length) {
      await runGit(cwd, ['reset', '-q', '--', ...gitlinks]).catch(() => undefined)
      throw nestedRepoGitlinkError(gitlinks)
    }
    const unmerged = await runGit(cwd, ['ls-files', '-u'])
    if (unmerged) throw new ServiceError('暂存后仍有未合并路径，不能收尾集成 merge。', 422, 'unmerged_paths_remaining')
    const staged = parseNameStatusZ(await runGit(cwd, ['diff', '--cached', '--name-status', '-z']))
    const parentBranch = (await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])) || worktree.branch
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
      if (target !== 'blocked') delete current.blockedBy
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
    const suffix = originSuffix(attribution.originLabel)
    const rawBody = String(text ?? '').trim()
    const body = `${rawBody.slice(0, Math.max(0, 4000 - suffix.length))}${suffix}`
    if (!body) throw new ServiceError('评论不能为空。')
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
      if (actor === 'main' && sessionId && current.pendingMainReply?.sessionId === sessionId) {
        delete current.pendingMainReply
      }
    })
    return activity
  }

  /**
   * M28：向用户提问并标记「等待人类决策」，同时写收件箱提醒。
   * #155：按全局「AI 介入频率」档位判定——被档位拦下的请求不产生任何用户等待（不写 waiting_human /
   * 不追加 blocking openQuestion / 不建 pending user.question），改写一条「AI 自主决策」审计并返回 suppressed。
   * 人工确认 gate 不在这里判定（isHumanWorkflowGate / humanGateOf 不受设置影响）。
   */
  async askUser(
    ticketId: string,
    question: string,
    actor = 'main',
    actorSessionId?: string,
    options: AiDecisionClassification & { decision?: string; rationale?: string } = {},
  ): Promise<{
    activity: Activity
    inbox?: InboxEvent
    /** #155：true = 该请求按档位由 AI 自决，未产生等待，调用方应继续推进。 */
    suppressed?: boolean
    tier?: AiIntervention
    aiDecisionActivity?: Activity
  }> {
    const body = String(question ?? '').trim().slice(0, 4000)
    if (!body) throw new ServiceError('问题不能为空。')
    const classificationError = invalidClassificationReason(options)
    if (classificationError) throw new ServiceError(classificationError, 422, 'invalid_ai_decision_classification')
    // #9 D2：被取代 / 归档轮次的会话不能把票打成 waiting_human（会卡住派发）。工具层已先按归属拒绝，
    // 这里是服务层的第二道防线（与 comment / commitWorktree / recordResult 同一口径）。
    await this.assertActorRoundActive(actorSessionId)
    let activity!: Activity
    let inbox: InboxEvent | undefined
    let suppressed = false
    let tier: AiIntervention = 'ask_on_doubt'
    let aiDecisionActivity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      tier = normalizeAiIntervention(state.settings?.aiIntervention)
      const verdict = judgeAiIntervention(tier, options)
      if (verdict.action === 'self_decide') {
        // #155：按档位不由用户回答——不置 waiting_human、不加 openQuestion、不写 user.question；写审计。
        suppressed = true
        aiDecisionActivity = this.pushAiDecision(state, current, {
          source: 'ask_user',
          request: body,
          tier,
          basis: verdict.basis,
          ...(options.decision !== undefined ? { decision: options.decision } : {}),
          ...(options.rationale !== undefined ? { rationale: options.rationale } : {}),
        })
        activity = aiDecisionActivity
        current.updatedAt = this.now()
        return
      }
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
      for (const e of state.inbox ?? []) {
        if (e.ticketId === ticketId && e.messageType === 'user.question' && isUserPendingMessage(e) && e.factKey !== QUESTION_FACT(ticketId, question.id)) {
          closeCanonicalMessage(e, 'question_superseded', this.now())
        }
      }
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
    return {
      activity,
      ...(inbox ? { inbox } : {}),
      ...(suppressed ? { suppressed: true, tier, aiDecisionActivity } : {}),
    }
  }
  /**
   * M30：给用户写一条收件箱留言（agent_message）。
   * 非阻塞：**不改** status / version / waitReason / updatedAt（免得「无活动」看起来像有进展），也不 touchEnv。
   * 去重 = 精确内容幂等（同票 + 同 kind + 同 title + 同正文的未读留言复用）；上限 = 每票 5 条未读。
   * actor / nodeId 按调用会话自动解析，不接受外部传入，避免冒充 main 或别的节点。
   */
  async notifyUser(
    ticketId: string,
    input: {
      title?: unknown; message?: unknown; kind?: unknown; whatUserMustDo?: unknown; action?: unknown
      /** #155：关键决策判定与自决审计（被档位拦下时用）。 */
      keyDecision?: boolean; keyCategory?: string; decision?: string; rationale?: string
      effectId?: unknown
    },
    sessionId?: string,
  ): Promise<{
    inbox: InboxEvent; activity?: Activity; deduped: boolean; merged: boolean; unreadCount: number; note?: string
    /** #155：true = review / feedback 被档位降级为进展记录（未产生 user.review / user.confirm）。 */
    downgraded?: boolean
    aiDecision?: Activity
  }> {
    // P1-5：被取代轮次的会话不能再给用户留言。
    await this.assertSessionNotSuperseded(sessionId)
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
    const classificationError = invalidClassificationReason(input)
    if (classificationError) throw new ServiceError(classificationError, 422, 'invalid_ai_decision_classification')

    const notifyEffectId = typeof input.effectId === 'string' && input.effectId.trim()
      ? input.effectId.trim().slice(0, 200)
      : undefined
    if (notifyEffectId && isReservedEffectId(notifyEffectId)) {
      throw new ServiceError(
        'effectId 的 auto-verify* / transition-* 前缀是宿主审计保留命名空间，调用方不能使用。',
        422,
        'reserved_effect_id',
      )
    }
    const messageHash = notifyMessageHash(kind, title, message)
    const attachNotifyLedger = (record: InboxEvent): InboxEvent => {
      if (notifyEffectId) record.effectId = notifyEffectId
      record.messageHashes = [...new Set([...(record.messageHashes ?? []), messageHash])].slice(-20)
      if (sessionId) record.actorSessionId = sessionId
      return record
    }
    let inbox!: InboxEvent
    let activity: Activity | undefined
    let aiDecision: Activity | undefined
    let downgraded = false
    let deduped = false
    let merged = false
    let unreadCount = 0
    let note: string | undefined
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
        attachNotifyLedger(inbox)
        activity = this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor,
          text: `📨 进度记录：${title}`,
          ...(notifyEffectId ? { effectId: notifyEffectId } : {}),
        })
        return
      }
      if (typeof input.whatUserMustDo !== 'string' || !input.whatUserMustDo.trim()) {
        throw new ServiceError('whatUserMustDo 必填：用一句话说明需要用户做什么（≤200 字）。', 422, 'what_user_must_do_required')
      }
      if (!input.action || typeof input.action !== 'object' || Array.isArray(input.action)) {
        throw new ServiceError('action 必填：{ label, target }，label 取界面白名单（回复/查看交付物/去确认/去验收/去审批…），review 允许 回复|查看交付物，feedback 允许 去确认。', 422, 'action_required')
      }
      // #155：按全局 AI 介入频率档位处理 review / feedback 的「等用户确认」。
      // 判定为自决时：不产生 pending 的 user.review / user.confirm / 「待用户反馈」——降级为 log.progress 进展记录，
      // 并写一条「AI 自主决策」审计；人工确认 gate 的等待由 host 的 user.acceptance / user.release_approval 事实维持，不受影响。
      {
        const tier = normalizeAiIntervention(state.settings?.aiIntervention)
        const verdict = judgeAiIntervention(tier, input)
        if (verdict.action === 'self_decide') {
          downgraded = true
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
          aiDecision = this.pushAiDecision(state, current, {
            source: kind === 'review' ? 'review' : 'feedback',
            request: `${title}\n${message}`,
            tier,
            basis: verdict.basis,
            ...(input.decision !== undefined ? { decision: input.decision } : {}),
            ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
          })
          note = `已按「${AI_INTERVENTION_LABEL[tier]}」档位把 ${kind} 留言降级为进展记录（log.progress）：未生成 user.${kind === 'review' ? 'review' : 'confirm'} 待办，已写「AI 自主决策」审计。`
          unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
            && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
            && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
          return
        }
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
        attachNotifyLedger(inbox)
        activity = this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor,
          text: `📨 节点子代理请求 main 转达用户（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}`,
          ...(notifyEffectId ? { effectId: notifyEffectId } : {}),
        })
        return
      }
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
          attachNotifyLedger(inbox)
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
          detail: mergeGateDetail(hostCopy.detail, title, message),
          kind: kind as AgentMessageKind,
          actor: 'main',
          nodeId: nodeId ?? current.status,
        } as Omit<InboxEvent, 'id' | 'createdAt' | 'read'>)
        attachNotifyLedger(inbox)
        if (host.revision === beforeRevision) deduped = true
        else merged = true
        if (!deduped) {
          activity = this.pushActivity(state, {
            ticketId,
            type: 'comment',
            actor: 'main',
            text: `📨 给用户留言（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}`,
            ...(notifyEffectId ? { effectId: notifyEffectId } : {}),
          })
        }
        unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
          && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
          && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
        return
      }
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
      attachNotifyLedger(inbox)
      if (existing && existing.revision === beforeRevision) {
        deduped = true
      } else if (existing) {
        merged = true
      }
      if (!deduped) {
        activity = this.pushActivity(state, {
          ticketId,
          type: 'comment',
          actor: 'main',
          text: `📨 给用户留言（${AGENT_MESSAGE_KIND_LABEL[kind as AgentMessageKind]}）：${title}`,
          ...(notifyEffectId ? { effectId: notifyEffectId } : {}),
        })
      }
      unreadCount = state.inbox.filter((e) => e.ticketId === ticketId
        && (e.messageType === 'user.review' || e.messageType === 'user.confirm')
        && e.recipient === 'user' && (e.status ?? 'pending') === 'pending' && e.read !== true).length
    })
    return {
      inbox, activity, deduped, merged, unreadCount,
      ...(note ? { note } : {}),
      ...(downgraded ? { downgraded: true } : {}),
      ...(aiDecision ? { aiDecision } : {}),
    }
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
      /**
       * #142 安全审查 B-1：回复来源。缺省 'user'（真实用户渠道，保持既有行为）。
       * 'session' = 其它会话经 alflow_reply_ticket 发来的消息：不是用户本人指令，不清等待态、
       * 不设 pendingMainReply、不标的已读；活动 actor='session' + actorSessionId。
       */
      source?: 'user' | 'session'
      /** source='session' 时的发送方会话 id。 */
      senderSessionId?: string
    },
    actor = 'user',
  ): Promise<Activity> {
    const body = String(input.text ?? '').trim().slice(0, 4000)
    if (!body) throw new ServiceError('回复不能为空。', 422, 'empty_reply')
    if (!input.sessionId) throw new ServiceError('回复需要一个目标会话。', 422, 'no_target_session')
    const fromSession = input.source === 'session'
    const senderSessionId = input.senderSessionId?.trim()
    if (fromSession && !senderSessionId) throw new ServiceError('会话消息缺少发送方会话 id。', 422, 'sender_session_required')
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
      if (!fromSession) current.waitReason = undefined
      if (!fromSession) {
        for (const e of state.inbox ?? []) {
          if (e.ticketId === ticketId && e.messageType === 'user.owner_rebound' && isUserPendingMessage(e)) {
            closeCanonicalMessage(e, 'user_replied', this.now())
          }
        }
      }
      current.updatedAt = this.now()
      activity = this.pushActivity(state, {
        ticketId,
        type: 'reply',
        actor: fromSession ? 'session' : actor,
        ...(fromSession ? { actorSessionId: senderSessionId } : {}),
        actorDeviceId: input.actorDeviceId,
        actorDeviceName: input.actorDeviceName,
        text: fromSession
          ? `会话消息（来自会话 ${shortSessionId(senderSessionId!)}）→ ${where}（${how}）：${body}`
          : `回复 → ${where}（${how}）：${body}`,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.round ? { round: input.round } : {}),
        ...(input.commandId ? { replyCommandId: input.commandId } : {}),
        deliveryMethod: input.method,
      })
      if (!fromSession && input.target === 'ticket') {
        current.pendingMainReply = {
          sessionId: input.sessionId,
          askedAt: this.now(),
          ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        }
      }
      if (!fromSession && input.replyTo) {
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
      for (const e of state.inbox ?? []) {
        if (e.ticketId !== ticketId || !isUserPendingMessage(e)) continue
        if (e.messageType === 'user.question') {
          if (e.nodeId && e.nodeId !== nodeId) continue
          closeCanonicalMessage(e, 'question_answered', this.now())
        } else if ((e.messageType === 'user.review' || e.messageType === 'user.confirm' || e.messageType === 'user.owner_rebound') && (!e.nodeId || e.nodeId === nodeId)) {
          closeCanonicalMessage(e, 'user_replied', this.now())
        }
      }
      if (ref) ref.userRepliedAt = this.now()
      current.updatedAt = this.now()
      this.pushActivity(state, {
        ticketId,
        type: 'reply',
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
   * 把当前会话绑定为一张票的 owner（建票即绑定 / claim_ticket / 面板改绑）。
   *
   * 规则（#142）：一张票只有一个 owner（ticket.sessionId，含 sessionAliases 别名）；
   * 一个会话可以是多张票的 owner；任意会话都可以绑定**无主**票，已有 owner 的票只能由用户
   * 在工作台面板显式改绑（hostAuthorized）。子代理会话（nodeSessions / nodeHistory）仍拒绝。
   * #55 R3-3：绑定前先按旧候选判定「无主」，无主票随绑定一起继承（关闭 no-main 决策、重排退避中的派发项）。
   */
  async bindSession(
    ticketId: string,
    sessionId: string,
    options: {
      hostAuthorized?: boolean
      now?: number
      localDeviceId?: string
      source?: string
      /** #66：活动里的调用方来源标签（自动化标签 / 票 owner 标签）；open_ticket_session 用它，不误记为「工作台面板」。 */
      originLabel?: string
      /** #66：活动 actor（open_ticket_session 记为 host，不冒充 user）。 */
      actor?: string
      /** #66：旧 owner 会话已不可恢复（活动写明「原 owner 会话 … 已不可用，改绑 …」）。 */
      previousUnavailable?: boolean
    } = {},
  ): Promise<Ticket & { inheritance: InheritanceResult }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    const { state: before } = await this.store.snapshot()
    if (automationSessionFor(before, sessionId)) {
      throw new ServiceError('这是项目自动化会话，不能绑定为票的 owner。', 422, 'automation_session')
    }
    if (!this.isTicketOwnerForActor(this.getTicket(before, ticketId), sessionId)) {
      this.assertSessionBindable(before, this.getTicket(before, ticketId), sessionId, options)
    }
    const inheritance = await this.inheritOrchestration({
      ticketId,
      sessionId,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    })
    let ticket!: Ticket
    await this.store.update((state) => {
      if (automationSessionFor(state, sessionId)) {
        throw new ServiceError('这是项目自动化会话，不能绑定为票的 owner。', 422, 'automation_session')
      }
      const current = this.getTicket(state, ticketId)
      if (this.isTicketOwnerForActor(current, sessionId)) {
        if (current.sessionId === sessionId && current.sessionAliases?.length) {
          const aliases = current.sessionAliases.filter((id) => id !== sessionId)
          if (aliases.length) current.sessionAliases = aliases
          else delete current.sessionAliases
        }
        ticket = current
        return
      }
      this.assertSessionBindable(state, current, sessionId, options)
      const previous = current.sessionId
      current.sessionId = sessionId
      delete current.sessionAliases
      delete current.orchestratorOrphaned
      current.updatedAt = this.now()
      const source = options.source === 'open_ticket_session'
        ? (options.originLabel || 'open_ticket_session')
        : options.source === 'ticket.rebind' || options.hostAuthorized ? '工作台面板' : 'claim_ticket'
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'owner_rebound',
        actor: options.actor ?? (options.source === 'open_ticket_session' ? 'host' : 'user'),
        text: previous
          ? options.previousUnavailable
            ? `票 #${current.number} 的原 owner 会话 ${shortSessionId(previous)} 已不可用，改绑 ${shortSessionId(sessionId)}（来源：${source}）`
            : `票 owner 改绑：票 #${current.number} 的 owner 由 ${shortSessionId(previous)} 变更为 ${shortSessionId(sessionId)}（来源：${source}）`
          : `票 owner 绑定：票 #${current.number} 的 owner 设为 ${shortSessionId(sessionId)}（来源：${source}）`,
      })
      if (previous && options.source === 'ticket.rebind') {
        appendMessageToState(state, {
          messageType: 'user.owner_rebound',
          factKey: `ticket:${current.id}:owner-rebound`,
          ticketId: current.id,
          ticketNumber: current.number,
          projectId: current.projectId,
          nodeId: current.status,
          title: '票 owner 已改绑',
          detail: `票 #${current.number}「${current.title}」的 owner 已由 ${shortSessionId(previous)} 改绑为 ${shortSessionId(sessionId)}（来源：${source}）。原 owner 会话现在只能读取与发消息（alflow_reply_ticket）。`,
          actor: 'host',
          producer: 'service:bindSession',
          reopen: true,
        }, this.now())
      }
      ticket = current
    })
    return { ...ticket, inheritance }
  }
  /**
   * #66 / #163：为票绑定新 owner 会话（alflow_open_ticket_session 专用宿主路径）。
   * 与 bindSession 的区别：即使票原本无主（inheritOrchestration 会先写入 owner），也一定写一条带来源的
   * owner_rebound 活动（来源 = 自动化标签或票 owner 标签，不误记为「工作台面板 / user」）；拒绝自动化 / 节点子会话；
   * 不做 creatorSessionId 交接；旧会话不中断、不回收。
   */
  async bindOwnerSession(input: {
    ticketId: string
    sessionId: string
    originLabel: string
    previousUnavailable?: boolean
  }): Promise<{ ticket: Ticket; previousSessionId?: string }> {
    if (!input.sessionId?.trim()) throw new ServiceError('sessionId 不能为空。', 422, 'no_target_session')
    const { state: before } = await this.store.snapshot()
    const beforeTicket = this.getTicket(before, input.ticketId)
    if (beforeTicket.archived) throw new ServiceError('任务已归档，不能修改 owner 会话。', 422, 'ticket_not_found')
    if (isFinalStatus(beforeTicket.status)) throw new ServiceError('任务已完成或已取消，不能再绑定 owner 会话。', 422, 'ticket_finished')
    if (automationSessionFor(before, input.sessionId)) {
      throw new ServiceError('这是项目自动化会话，不能绑定为票的 owner。', 422, 'automation_session')
    }
    this.assertSessionBindable(before, beforeTicket, input.sessionId, { hostAuthorized: true })
    const previousSessionId = beforeTicket.sessionId || undefined
    await this.inheritOrchestration({ ticketId: input.ticketId, sessionId: input.sessionId })
    let ticket!: Ticket
    await this.store.update((state) => {
      if (automationSessionFor(state, input.sessionId)) {
        throw new ServiceError('这是项目自动化会话，不能绑定为票的 owner。', 422, 'automation_session')
      }
      const current = this.getTicket(state, input.ticketId)
      this.assertSessionBindable(state, current, input.sessionId, { hostAuthorized: true })
      current.sessionId = input.sessionId
      delete current.sessionAliases
      delete current.orchestratorOrphaned
      current.updatedAt = this.now()
      const source = input.originLabel || 'open_ticket_session'
      this.pushActivity(state, {
        ticketId: current.id,
        type: 'owner_rebound',
        actor: 'host',
        text: previousSessionId
          ? input.previousUnavailable
            ? `票 #${current.number} 的原 owner 会话 ${shortSessionId(previousSessionId)} 已不可用，改绑 ${shortSessionId(input.sessionId)}（来源：${source}）`
            : `票 owner 改绑：票 #${current.number} 的 owner 由 ${shortSessionId(previousSessionId)} 变更为 ${shortSessionId(input.sessionId)}（来源：${source}）`
          : `票 owner 绑定：票 #${current.number} 的 owner 设为 ${shortSessionId(input.sessionId)}（来源：${source}）`,
      })
      ticket = current
    })
    return { ticket, ...(previousSessionId ? { previousSessionId } : {}) }
  }
  /** 票归属：owner = sessionId / sessionAliases（无任何进程内兜底）。 */
  private isTicketOwnerForActor(ticket: Pick<Ticket, 'sessionId' | 'sessionAliases' | 'projectId'> | undefined, sessionId: string | undefined): boolean {
    return isTicketOwner(ticket, sessionId)
  }
  /** #142：面板改绑（用户显式确认的宿主命令）。不受 ticket_already_bound 限制，始终写 owner_rebound 活动。 */
  async rebindTicket(
    ticketId: string,
    sessionId: string,
    options: { localDeviceId?: string } = {},
  ): Promise<Ticket & { inheritance: InheritanceResult }> {
    return this.bindSession(ticketId, sessionId, {
      hostAuthorized: true,
      source: 'ticket.rebind',
      ...(options.localDeviceId ? { localDeviceId: options.localDeviceId } : {}),
    })
  }
  /**
   * #142：会话恢复 / rewind 后的票 owner 身份对齐（工具层兜底与宿主 rewind 改写共用）。
   * 只改「当前 owner 就是候选旧 id（aliases 之一）」的未归档票：把 sessionId 改写成新 id，
   * 旧 id 与其它候选 id 记入 sessionAliases；写 owner_rebound 活动。幂等。
   */
  async alignOwnerIdentity(sessionId: string, aliases: string[] = []): Promise<{ changed: number; ticketIds: string[] }> {
    if (!sessionId) throw new ServiceError('sessionId 不能为空。')
    const candidateOld = Array.from(new Set(aliases.filter((id): id is string => !!id && id !== sessionId)))
    const changedIds: string[] = []
    await this.store.update((state) => {
      // #163 S1：自动化会话永不成为票 owner——即使它作为 rewind 别名候选出现，也不参与 owner 身份对齐。
      if (automationSessionFor(state, sessionId)) return
      for (const ticket of state.tickets) {
        if (ticket.archived) continue
        if (!ticket.sessionId || !candidateOld.includes(ticket.sessionId)) continue
        const old = ticket.sessionId
        ticket.sessionId = sessionId
        const merged = Array.from(new Set([...(ticket.sessionAliases ?? []), ...candidateOld, old]))
          .filter((id) => id !== sessionId)
          .slice(-16)
        if (merged.length) ticket.sessionAliases = merged
        else delete ticket.sessionAliases
        ticket.updatedAt = this.now()
        changedIds.push(ticket.id)
        this.pushActivity(state, {
          ticketId: ticket.id,
          type: 'owner_rebound',
          actor: 'user',
          text: `票 owner 会话 id 已改写（会话恢复 / rewind）：票 #${ticket.number} 由 ${shortSessionId(old)} → ${shortSessionId(sessionId)}`,
        })
      }
    })
    return { changed: changedIds.length, ticketIds: changedIds }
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
            text: `编排会话不可达：#${ticket.number}「${ticket.title}」标记为无主（原因：${reason === 'no_session' ? '没有编排会话' : `会话 ${mark.sessionId?.slice(0, 8) ?? '未知'} 已失联`}）；由用户在面板「改绑给当前会话」显式确认后改绑（会话不能自助认领）。`,
          })
        } else if (ticket.orchestratorOrphaned) {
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
   * 绑票校验（bindSession / rebindTicket / 面板 ticket.bindCreator 共用同一套）。
   * - 已记录在 nodeSessions / nodeHistory 的节点子代理会话 → subagent_session
   * - 非宿主显式授权：票已有 owner（且不是本会话）→ ticket_already_bound（已有 owner 的票只能由用户面板改绑）
   * - 任意会话可拥有多张票（同项目 / 跨项目均可）；「一张票只有一个 owner」由上面的原绑定校验保证。
   */
  private assertSessionBindable(
    state: Store,
    current: Ticket,
    sessionId: string,
    options: { hostAuthorized?: boolean } = {},
  ): void {
    const isChild = state.tickets.some((t) =>
      [...Object.values(t.nodeSessions ?? {}), ...(t.nodeHistory ?? [])].some((r) => r.sessionId === sessionId),
    )
    if (isChild) throw new ServiceError('这是节点子代理的会话，不能绑定为票的 owner。', 422, 'subagent_session')
    if (options.hostAuthorized) return
    if (current.sessionId && !current.orchestratorOrphaned) {
      throw new ServiceError(
        '这张票已经绑定了 owner，不能自助改绑；其它会话只读，想改请用 alflow_reply_ticket 发消息，或由用户在工作台面板「改绑给当前会话」。',
        409,
        'ticket_already_bound',
      )
    }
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
      brief?: {
        rawRequest?: string
        goal?: string
        constraints?: string[]
        definitionOfDone?: string
        /** 设备 / 安装 / 更新类任务的运行时快照；替换旧快照，不 bump brief revision。 */
        runtime?: TaskRuntimeSnapshot
      }
      decision?: { decision: string; rationale?: string; rejectedAlternatives?: string[] }
      feedback?: { text: string; nodeId?: string }
      openQuestion?: {
        question: string; nodeId?: string; blocking?: boolean
        /** #155：关键决策判定 + 被档位拦下时的自决审计。 */
        keyDecision?: boolean; keyCategory?: string; decision?: string; rationale?: string
      }
      resolveQuestion?: { id: string; answer: string }
      /** 追加一条任务级证据；不替换已有证据。 */
      evidence?: {
        claim: string
        status: 'verified' | 'refuted' | 'unverified'
        source: string
        detail?: string
      }
    },
    actor: 'user' | 'main' | 'agent' = 'main',
  ): Promise<Ticket & { aiDecisionActivity?: Activity }> {
    let ticket!: Ticket
    let aiDecisionActivity: Activity | undefined
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      if (current.archived) throw new ServiceError('任务已归档，不能修改任务上下文。', 422, 'ticket_archived')
      const changes: string[] = []
      if (input.brief) {
        const prev = current.taskBrief ?? { rawRequest: '', goal: '', constraints: [], definitionOfDone: '', revision: 1 }
        const next: NonNullable<Ticket['taskBrief']> = {
          rawRequest: input.brief.rawRequest !== undefined ? input.brief.rawRequest.trim().slice(0, 20_000) : prev.rawRequest,
          goal: input.brief.goal !== undefined ? input.brief.goal.trim().slice(0, 2000) : prev.goal,
          constraints:
            input.brief.constraints !== undefined
              ? input.brief.constraints.map((c) => c.trim().slice(0, 500)).filter(Boolean).slice(0, 50)
              : prev.constraints,
          definitionOfDone:
            input.brief.definitionOfDone !== undefined ? input.brief.definitionOfDone.trim().slice(0, 4000) : prev.definitionOfDone,
          revision: prev.revision || 1,
          ...(prev.runtime ? { runtime: prev.runtime } : {}),
          ...(prev.evidence?.length ? { evidence: prev.evidence } : {}),
        }
        const changed =
          next.rawRequest !== prev.rawRequest ||
          next.goal !== prev.goal ||
          next.definitionOfDone !== prev.definitionOfDone ||
          JSON.stringify(next.constraints) !== JSON.stringify(prev.constraints)
        if (changed) next.revision = (prev.revision || 1) + 1
        if (input.brief.runtime !== undefined) {
          next.runtime = input.brief.runtime
          changes.push('runtime')
        }
        current.taskBrief = next
        if (changed) changes.push('brief')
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
        const classification = { keyDecision: input.openQuestion.keyDecision, keyCategory: input.openQuestion.keyCategory }
        const classificationError = invalidClassificationReason(classification)
        if (classificationError) throw new ServiceError(classificationError, 422, 'invalid_ai_decision_classification')
        const tier = normalizeAiIntervention(state.settings?.aiIntervention)
        const verdict = judgeAiIntervention(tier, classification)
        if (verdict.action === 'self_decide') {
          // #155：按档位改由 AI 自决——不追加 blocking openQuestion，写审计。
          aiDecisionActivity = this.pushAiDecision(state, current, {
            source: 'open_question',
            request: question,
            tier,
            basis: verdict.basis,
            ...(input.openQuestion.decision !== undefined ? { decision: input.openQuestion.decision } : {}),
            ...(input.openQuestion.rationale !== undefined ? { rationale: input.openQuestion.rationale } : {}),
          })
          changes.push('openQuestion(ai_decision)')
        } else {
          current.openQuestions ??= []
          current.openQuestions.push({
            id: randomUUID(),
            question,
            nodeId: input.openQuestion.nodeId,
            blocking: input.openQuestion.blocking !== false,
          })
          changes.push('openQuestion')
        }
      }

      if (input.evidence) {
        const claim = input.evidence.claim.trim().slice(0, 1000)
        if (!claim) throw new ServiceError('evidence.claim 不能为空。', 422, 'empty_evidence')
        current.taskBrief ??= { rawRequest: '', goal: '', constraints: [], definitionOfDone: '', revision: 1 }
        current.taskBrief.evidence ??= []
        current.taskBrief.evidence.push({
          at: this.now(),
          claim,
          status: input.evidence.status,
          source: input.evidence.source.trim().slice(0, 200) || 'unknown',
          detail: input.evidence.detail?.trim().slice(0, 2000) || undefined,
        })
        current.taskBrief.evidence = current.taskBrief.evidence.slice(-50)
        changes.push('evidence')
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
    return aiDecisionActivity ? Object.assign({}, ticket, { aiDecisionActivity }) : ticket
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
        // #158：子任务继承父任务的发版流程快照，但建子任务时按 M8 清掉 releaseVersion。
        // 解除后它会按 workflowId 反查成一张顶层在途发版票——没做过版本硬检查、没取过服务端发版锁。
        // 发版票只能经 alflow_create_ticket(version) 新建；解除前必须先迁到普通流程（终态子任务不占锁，不拦）。
        if (!isFinalStatus(current.status) && !current.releaseVersion?.trim() && isReleaseTicket(
          { workflowId: current.workflowId },
          state.workflows,
        )) {
          throw new ServiceError(
            '这张子任务继承的是发版流程，解除后会成为一张没有 releaseVersion 的在途发版票（发版票只能由 alflow_create_ticket(version) 新建并过硬检查 + 取项目级发版锁）。' +
              '先用 alflow_migrate_ticket_workflow 把它迁到普通流程，再解除父子关系。',
            409,
            'release_workflow_detach_blocked',
          )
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
      if (ticketRequiresReleaseApproval(current, state.workflows)) {
        throw new ServiceError(
          '发版票不能挂成子任务（会解除发布审批 / 发布产物指纹约束）；请保持顶层任务，或对普通任务改父子关系。',
          422,
          'release_ticket_parent_forbidden',
        )
      }
      // #158：合法发版票只允许保持顶层。挂到别的任务下会让 isReleaseTicket / localReleaseLockHolders
      // 因 parentId 直接忽略它 → 在途发版票不再占锁，又能建第二张。
      if (isReleaseTicket(current, state.workflows)) {
        throw new ServiceError(
          '发版票必须保持顶层，不能挂到其它任务下（否则它不再计入项目级发版锁持有者）。' +
            '需要拆分工作请新建子任务，或先用 alflow_migrate_ticket_workflow 把发版票迁到普通流程。',
          409,
          'release_ticket_reparent_blocked',
        )
      }
      if (isDeliveryNode(parent, parent.status)) {
        throw new ServiceError('父任务已进入交付阶段（待用户验收 / 合并 / 发版），不能再挂子任务；如需补充请先打回。', 422, 'parent_in_delivery')
      }
      if (parent.projectId !== current.projectId) throw new ServiceError('父子任务必须在同一个项目里。', 422, 'parent_project_mismatch')
      if (parent.id === current.id) throw new ServiceError('任务不能把自己设成自己的父任务。', 422, 'parent_cycle')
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
    const rawArtifactSha256 = String(options.artifactSha256 ?? '').trim()
    const artifactSha256 = rawArtifactSha256.toLowerCase()
    if (rawArtifactSha256 && !/^[0-9a-f]{64}$/.test(artifactSha256)) {
      throw new ServiceError('artifactSha256 必须是 64 位十六进制 SHA-256（纯 64 位 hex，不含 0x 前缀）。', 422, 'artifact_sha256_invalid')
    }
    const { state } = await this.store.snapshot()
    const deployTicket = this.getTicket(state, ticketId)
    const nodeBinding = actor === 'node' ? this.sessionRoundBindingInState(state, options.actorSessionId) : undefined
    if (actor === 'node') {
      if (!nodeBinding) throw new ServiceError('节点子代理写上线记录必须绑定在有效的节点轮次上。', 403, 'record_actor_unbound')
      if (nodeBinding.ticketId !== ticketId) throw new ServiceError('节点子代理只能为自己绑定的任务写上线记录。', 403, 'record_ticket_mismatch')
      if (nodeBinding.superseded) throw new ServiceError('本轮已被取代，不能写上线记录。', 409, 'round_superseded')
      if (!isReleaseDeployNode(deployTicket, nodeBinding.nodeId, state.workflows) || deployTicket.status !== nodeBinding.nodeId) {
        throw new ServiceError(
          `节点子代理只能在 release-flow 的 production-deploy / release-rollback 节点写上线记录；当前绑定节点「${nodeBinding.nodeId}」不能写 deployedAt / deployedRev。`,
          403,
          'record_deploy_node_forbidden',
        )
      }
    }
    const actorLabel = actor === 'node' ? (nodeBinding?.agentName ?? 'node') : actor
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
    assertValidDeployRev(resolved)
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
    if (artifactSha256) await this.appendReleaseDeployRecord(ticket, project, resolved, artifactSha256)
    // #161：只要当前节点是发版身份流程里的正向部署节点（任意 id，按节点字段 / 发版流程节点语义判定）就结算轮次并自动推进；
    // 不再限定 workflowId === 'release-flow' 的 production-deploy 固定 id。
    // 回滚节点（recoveryKind=release-rollback）只记录上线 / 回滚事实，不结算轮次、不自动推进（保持原有行为）。
    const currentDeployStep = findStep(ticket.workflowSteps, ticket.status)
    const rollbackStep = currentDeployStep?.recoveryKind === 'release-rollback' || ticket.status === 'release-rollback'
    if (!rollbackStep && isReleaseDeployNode(ticket, ticket.status, state.workflows)) {
      // #106：发版节点子代理调用 record_deploy：先把它绑定的 production-deploy 轮次结算为 completed（source=node），
      // 再做 #72 自动推进；否则 moveTicket 会把仍开着的轮次标成 superseded。
      // #112：main 路径向 node 对齐——当前 production-deploy 轮次打开（有 ref、无 finishedAt / supersededAt / interruptedAt）时，
      // 先以 main-attested 代签结算该轮次，再走 #72 自动推进。轮次已结算 / 已取代 / 已中断时
      // settleOpenProductionDeployRound 返回 undefined（不结算、无 roundSettled），但 #72 自动推进照常执行
      // （与 76ff5aa 基线一致：关闭的轮次不是 openRound，moveTicket 不会抛 node_round_open）。
      let roundSettled: RecordDeployOutcome['roundSettled']
      let settleWarning: string | undefined
      try {
        roundSettled = await this.settleOpenProductionDeployRound(
          ticketId,
          actor === 'node' ? 'node' : 'main',
          options.actorSessionId,
          text,
          resolved,
          artifactSha256 || undefined,
          ticket.status,
        )
      } catch (error) {
        settleWarning = `production-deploy 轮次结算失败：${error instanceof Error ? error.message : String(error)}`
        console.warn(`[alflow-workbench] ${settleWarning}`)
      }
      const autoAdvance = await this.autoAdvanceAfterReleaseDeploy(ticketId, resolved, options.actorSessionId)
      const autoAdvanceInfo = settleWarning
        ? { ...autoAdvance.info, warning: [settleWarning, autoAdvance.info.warning].filter(Boolean).join('；') }
        : autoAdvance.info
      this.triggerReleaseDeployReconcile(ticketId)
      return {
        ticket: autoAdvance.ticket,
        autoAdvance: autoAdvanceInfo,
        ...(roundSettled ? { roundSettled } : {}),
      }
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
   * #106 / #112：发版节点调用 alflow_record_deploy 后，先把当前打开的 production-deploy 轮次结算为 completed，
   * 再走 #72 的 move + tester 派发，避免 moveTicket 把还没结算的轮次标成 superseded。
   * - actor='node'：只结算 ref.sessionId === actorSessionId 的当前轮次（source=node → resultSource=node）；
   * - actor='main'：结算任意打开的当前轮次（source=main + onBehalfOf + attestation → main-attested）。
   * 两者都透传 artifactSha256（#112 第 1 项：deploymentScope 变体下 recordResult 需要指纹），
   * 都故意不传 verdict（recordResult 对非 gate 的 pass 会自动流转；必须留到 #72 统一 move + 派 tester，
   * 避免双推进）。返回结算到的轮次与结算方式；无打开轮次时返回 undefined。
   */
  private async settleOpenProductionDeployRound(
    ticketId: string,
    actor: 'node' | 'main',
    actorSessionId: string | undefined,
    summary: string,
    rev: string,
    artifactSha256: string | undefined,
    nodeId = 'production-deploy',
  ): Promise<{ round: number; by: 'node' | 'main-attested' } | undefined> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const ref = ticket.nodeSessions?.[nodeId]
    if (!ref || ref.finishedAt || ref.supersededAt || ref.interruptedAt) return undefined
    const shaField = artifactSha256 ? { artifactSha256 } : {}
    if (actor === 'node') {
      if (!actorSessionId || ref.sessionId !== actorSessionId) return undefined
      await this.recordResult(
        {
          ticketId,
          nodeId,
          round: ref.round,
          status: 'completed',
          summary,
          rev,
          ...shaField,
        },
        { source: 'node', actorSessionId },
      )
      return { round: ref.round, by: 'node' }
    }
    // #112：main 向 node 对齐。main 在 production-deploy 轮次未结算时以 main-attested 代签结算当前轮次
    // （不论该轮是否绑定子会话）；不传 actorSessionId：此时 main 不是「绑定会话」，也避免多查一次
    // sessionRoundBinding（#112 第 6 项：main 路径该调用为 0 次）。attestation 写明 rev / sha 与轮次。
    const attestation = `main 通过 alflow_record_deploy 直接记录实际部署 rev=${rev} sha256=${artifactSha256 ?? '（未提供）'}，据此结算 ${nodeId} 第 ${ref.round} 轮。`
    await this.recordResult(
      {
        ticketId,
        nodeId,
        round: ref.round,
        status: 'completed',
        summary,
        rev,
        ...shaField,
        onBehalfOf: { round: ref.round },
        attestation,
      },
      { source: 'main' },
    )
    return { round: ref.round, by: 'main-attested' }
  }
  /**
   * #72 / #161：record_deploy 成功后发版流程的引擎层自动推进。
   * - 触发条件由调用方按发版身份 + 部署节点语义判定（任意 kind:'release' 模板 / 迁移副本）；
   * - 目标节点取当前部署节点之后的正向非终态节点（优先 production-smoke，其次第一条 forward 边）；
   * - 沿用 release-approval 已通过的发布授权，不再要求 main 传 overrideReason；
   * - 自动 move 后必须留下目标节点的派发工作项（即使 autoDispatch=false 也要）；
   * - 失败不吞 deploy 记录：deploy 已落盘，自动推进失败只放进 autoAdvance.warning。
   */
  private async autoAdvanceAfterReleaseDeploy(
    ticketId: string,
    rev: string,
    actorSessionId?: string,
  ): Promise<{ ticket: Ticket; info: DeployAutoAdvanceInfo }> {
    const snapshot = await this.store.snapshot()
    let before = this.getTicket(snapshot.state, ticketId)
    if (!before.sessionId && actorSessionId) {
      await this.store.update((state) => {
        const current = this.getTicket(state, ticketId)
        if (!current.sessionId && this.callerBelongsToProjectInState(state, current.projectId, actorSessionId)) {
          current.sessionId = actorSessionId
        }
      })
      before = this.getTicket((await this.store.snapshot()).state, ticketId)
    }
    const fromNodeId = before.status
    const forward = outgoingEdges(fromNodeId, before.workflowEdges)
      .filter((e) => e.kind !== 'reject' && !!e.to && !isSystemState(e.to))
    const preferred = forward.find((e) => e.to === 'production-smoke') ?? forward[0]
    const toNodeId = preferred?.to ?? ''
    const base = { fromNodeId, toNodeId, moved: false }
    if (!toNodeId) {
      return { ticket: before, info: { ...base, warning: `发版节点「${fromNodeId}」没有可自动推进的正向节点，未自动推进（已记录上线）。` } }
    }
    const sourceStep = findStep(before.workflowSteps, before.status)
    const destinationStep = findStep(before.workflowSteps, toNodeId)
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
        : { warning: `已自动流转到 ${toNodeId}，但没有找到该节点的派发项（可能需要 main 手动 alflow_dispatch）。` }),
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
      delete ref.interruptedAt
      delete ref.autoResume
      if (!Object.values(current.nodeSessions ?? {}).some((other) => !other.finishedAt && !other.interruptedAt && !other.supersededAt)) {
        current.executionState = 'idle'
      }
      current.updatedAt = this.now()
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
      if (ticket.waitReason === 'waiting_human') continue
      const ref = ticket.nodeSessions?.[ticket.status]
      if (!ref?.sessionId || ref.finishedAt) continue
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
    const resultActivities = new Map<string, Activity[]>()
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
      if (ticket.needsMapping) continue
      const nodeId = ticket.status
      const orchestratorSession = orchestratorCandidate(
        ticket,
        state.projects.find((p) => p.id === ticket.projectId),
        { implicitInherit: implicitInheritEnabled(state.settings) },
      )
      const ref = ticket.nodeSessions?.[nodeId]
      const entered = enteredAt.get(`${ticket.id}:${nodeId}`)
      const refIsCurrent = !!ref && (entered === undefined || ref.startedAt >= entered)
      if (refIsCurrent && ref?.autoResume?.count) continue
      const step = findStep(ticket.workflowSteps, nodeId)
      const nodeTitle = step?.title || step?.name || stepIdOf(step) || nodeId
      if (ref && !ref.finishedAt) {
        if (!refIsCurrent || ref.sessionId) continue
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
      if (input.force === true) this.liftRateLimitCircuitInState(state, ticket, input.nodeId, input.actor ?? 'main')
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
        dedupeKey = `recover:${ticket.id}:${input.nodeId}:${visit}:force:${now}`
      } else {
        dedupeKey = `dispatch:${ticket.id}:${input.nodeId}:${visit}`
      }
      for (const item of state.obligations) {
        if (item.ticketId !== ticket.id || item.nodeId !== input.nodeId) continue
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
      if (suppressParentCurrentDispatch(ticket, children)) continue
      if (!step || isHumanWorkflowGate(ticket, step) || !step.assigneeRole) continue
      const nodeId = ticket.status
      const ref = ticket.nodeSessions?.[nodeId]
      if (!ref || !ref.sessionId || ref.bindPending || ref.finishedAt || ref.supersededAt || ref.interruptedAt) continue
      if (ref.state !== 'running') continue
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
          const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, ...rest } = item
          state.obligations[index] = { ...rest, state: 'done', completedAt: now, updatedAt: now }
          closed++
          mutated = true
          continue
        }
        const itemStep = findStep(ticket.workflowSteps, item.nodeId)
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
        if (humanGateOf(ticket, step, state)) continue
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
        if (suppressParentCurrentDispatch(ticket, children)) {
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
          const active = state.obligations?.find((item) =>
            item.ticketId === ticket.id
            && item.nodeId === nodeId
            && (item.kind === kind
              || (kind === 'dispatch' && item.kind === 'held')
              || (kind === 'held' && item.kind === 'dispatch'))
            && (item.state === 'pending' || item.state === 'leased'))
          if (active && active.dedupeKey !== dedupeKey) return
          const prior = state.obligations?.find((item) => item.dedupeKey === dedupeKey)
          if (prior?.state === 'waiting_user' && !prior.manualOnly && !prior.holdReason && kind !== 'decision') {
            delete prior.leasedBy
            delete prior.leaseUntil
            delete prior.lastError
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
          const roundLabel = options.fromEarlierRound ? `第 ${resultRef.round} 轮` : '当前轮'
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
          if (resultRef.verdict === 'pass' || resultRef.resultStatus === 'completed') {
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
              push(
                'decision',
                `decision:${ticket.id}:${nodeId}:${resultKey}:branch`,
                `${roundLabel}已有结论，但下一步不唯一（候选：${selected.map((edge) => edge.to).join(' / ') || '无'}），需要编排决定`,
              )
            }
            return
          }
          if (resultRef.resultStatus === 'failed') {
            if (risk || options.fromEarlierRound) push('decision', `decision:${ticket.id}:${nodeId}:${resultKey}:failed`, risk ?? `更早的第 ${resultRef.round} 轮执行失败：${(resultRef.summary ?? '').slice(0, 180)}`)
            else {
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
          // #148 F1：再次观察到存活 → 清掉首次不存活的起点。
          if (running) {
            if (currentRef.notRunningSince !== undefined) {
              delete currentRef.notRunningSince
              mutated = true
            }
          } else {
            // #148 F1：陈旧判定按「停止时长」计时 —— 首次观察到不存活先记 notRunningSince（本机字段，随 store 持久化），
            // 从 max(首次不存活, 轮次满 10 分钟) 起再等满 STALE_GRACE_MS（D3 60s + 补扫 60s = 120s）才允许判死。
            // 记录不限 state==='running'：D3 先把轮次标成 ended_no_result 后，main 追问会让子代理复活（这里清掉
            // notRunningSince，state 也不再回到 running）；再次空闲时必须重新起算宽限，否则下一 tick 就生成 recover。
            if (currentRef.notRunningSince === undefined) {
              currentRef.notRunningSince = now
              ticket.updatedAt = now
              mutated = true
            }
            if (currentRef.state === 'running') {
              const staleEligibleAt = Math.max(currentRef.notRunningSince, currentRef.startedAt + STALE_RUNNING_EXPIRE_MS)
              if (now - currentRef.startedAt >= STALE_RUNNING_EXPIRE_MS && now - staleEligibleAt >= STALE_GRACE_MS) {
                currentRef.state = 'ended_no_result'
                currentRef.hostDispatchError = '子代理会话已不存活超过宽限期且没有回写结果，按 ended_no_result 处理'
                ticket.updatedAt = now
                mutated = true
                this.pushActivity(state, {
                  ticketId: ticket.id,
                  type: 'comment',
                  from: nodeId,
                  actor: 'host',
                  round: currentRef.round,
                  text: `节点「${nodeId}」第 ${currentRef.round} 轮的子代理会话已不存活超过宽限期（${Math.round(STALE_GRACE_MS / 1000)}s）且没有回写结果，按 ended_no_result 处理；宿主将重派或转人工决策。`,
                })
              }
            }
          }
          // #148 F1 硬承诺：D3 可能在 60s 时先把轮次标成 ended_no_result（它本身不是判死），
          // 但宽限窗口内不得生成可执行的 recover（否则 recover 会立刻 dispatch(force) 取代旧轮次，D3 的兜底窗口仍被抢跑）。
          if (!running && currentRef.state === 'ended_no_result' && currentRef.notRunningSince !== undefined) {
            const staleEligibleAt = Math.max(currentRef.notRunningSince, currentRef.startedAt + STALE_RUNNING_EXPIRE_MS)
            if (now - staleEligibleAt < STALE_GRACE_MS) continue
          }
          if (!running && (currentRef.state === 'ended_no_result' || currentRef.interruptedAt)) {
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
            } else if (roundCompletionEvidence(state, ticket.id, nodeId, currentRef)) {
              // #148 F3：有完成证据（本轮 commit / merge / deploy / record_build）→ 不自动重派，转 main 代签。
              push(
                'decision',
                `decision:${ticket.id}:${nodeId}:${roundKey}:writeback`,
                '本轮有完成证据但结果未回写，请 alflow_record_node_result 代签或 alflow_dispatch(force=true) 重派',
              )
            } else if (risk) push('decision', `decision:${ticket.id}:${nodeId}:${roundKey}:stopped`, risk)
            else {
              const mark = ticket.rateLimit && ticket.rateLimit.nodeId === nodeId && !ticket.rateLimit.blockedAt
                ? ticket.rateLimit
                : undefined
              if (mark) {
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
        const resultRef = currentRef ?? (ref?.finishedAt && !ref.supersededAt ? ref : undefined)
        if (resultRef?.finishedAt) {
          pushSettled(resultRef)
          continue
        }
        if (currentRef) continue
        if (ref && (autoSettledRounds.has(`${ticket.id}:${nodeId}:${ref.round}`)
          || (ref.supersededAt && ref.interruptedAt && !ref.resultStatus))) {
          const earlier = settledEarlierRoundThisVisit(ticket, nodeId, ref, enteredAt)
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
      const alertAfterMs = state.settings?.dispatchQueueAlertAfterMs ?? DISPATCH_QUEUE_ALERT_AFTER_MS
      state.inbox ??= []
      for (const item of state.obligations) {
        if (item.kind === 'decision' || item.state !== 'pending' || item.alertedAt !== undefined) continue
        const ticket = byTicket.get(item.ticketId)
        if (!ticket || ticket.archived || isFinalStatus(ticket.status)) continue
        const { reason, suggestedAction } = classifyQueueReason({ item, ticket, now })
        if (reason === 'backoff' || reason === 'orchestrator_unreachable' || reason === 'rate_limited') continue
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
        event.read = true
        mutated = true
      }
      return { created, closed, mutated }
    }, { shouldCommit: (result) => (result as { mutated?: boolean }).mutated === true })
    return { created, closed }
  }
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
    const obligations = state.obligations ?? []
    state.obligations = obligations
    for (let index = 0; index < obligations.length; index++) {
      const item = obligations[index]!
      if (item.ticketId !== ticket.id || item.nodeId !== nodeId) continue
      if (item.kind !== 'dispatch' && item.kind !== 'recover') continue
      if (!isActiveObligation(item)) continue
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, rateLimit: _rateLimit, ...rest } = item
      obligations[index] = {
        ...rest,
        state: 'done',
        completedAt: now,
        updatedAt: now,
        closedReason: RATE_LIMIT_CLOSED_REASON,
      }
    }
    ticket.rateLimit = { ...mark, blockedAt: now }
    ticket.blockedFrom = nodeId
    ticket.status = 'blocked'
    ticket.waitReason = 'waiting_host'
    ticket.executionState = 'blocked'
    ticket.updatedAt = now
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
      delete next.gateSkip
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
      if (current.state === 'done' || current.state === 'failed') return
      const { leasedBy: _leasedBy, leaseUntil: _leaseUntil, rateLimit: _priorRateLimit, ...rest } = current
      const ticket = state.tickets.find((entry) => entry.id === rest.ticketId)
      const dispatchOrRecover = rest.kind === 'dispatch' || rest.kind === 'recover'
      const rateLimited = options.rateLimit === true
        || (options.rateLimit === undefined && dispatchOrRecover && isRateLimitSignal({ message: error }))
      if (rateLimited && ticket) {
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
      if (state.tickets.some((child) => child.parentId === ticket.id && !child.archived)) continue
      const activeAtNode = (activeByTicket.get(ticket.id) ?? []).some((item) => item.nodeId === ticket.status)
      if (activeAtNode) continue
      const ref = ticket.nodeSessions?.[ticket.status]
      const current = ref && !ref.supersededAt ? ref : undefined
      let reason: string | undefined
      let since = ticket.updatedAt || ticket.createdAt
      if (!step.assigneeRole) {
        if (!(step.critical || step.independent)) continue
        reason = 'no_role_without_decision'
      } else if (current && !current.finishedAt && !current.interruptedAt) {
        if (current.bindPending || !current.sessionId) {
          reason = 'unbound_without_recovery'
          since = current.startedAt
        } else {
          continue
        }
      } else if (ref?.finishedAt && !ref.supersededAt) {
        since = ref.finishedAt
        if (ref.verdict === 'fail' || (ref.resultStatus === 'blocked' && !ref.verdict)) reason = 'fail_without_return'
        else if (ref.verdict === 'pass' || ref.resultStatus === 'completed') reason = 'completed_without_advance'
        else if (ref.resultStatus === 'failed') reason = 'failed_without_recovery'
        else reason = 'missing_writeback_decision'
      } else if (current) {
        continue
      } else {
        reason = ticket.autoDispatch === false ? 'held_without_obligation' : 'no_round_without_dispatch'
      }
      if (!reason) continue
      stalled.push({ ticketId: ticket.id, number: ticket.number, nodeId: ticket.status, reason, since })
    }
    stalled.sort((a, b) => a.since - b.since || a.number - b.number)
    waiting_user.sort((a, b) => a.since - b.since || a.number - b.number)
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
      /** #155：type='ai_decision' 的结构化审计载荷（原请求 / 决定 / 理由 / 当时档位）。 */
      aiDecision?: Activity['aiDecision']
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
      aiDecision?: Activity['aiDecision']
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
        nodeId: a.nodeId ?? a.from ?? a.to,
        actor: a.actor,
        text: a.text,
        at: a.at,
        ...(a.round !== undefined ? { round: a.round } : {}),
        ...(a.aiDecision ? { aiDecision: a.aiDecision } : {}),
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
      /** #53 自动核实：核实器名与证据（活动文案统一为「宿主自动核实 …；verifier=…；证据：…」）。 */
      verifier?: string
      effectType?: string
      operationId?: string
    },
  ): Promise<Activity> {
    const evidence = String(input.evidence ?? '').trim().slice(0, 2_000)
    const outcomeLabel = input.outcome === 'executed' ? '已执行' : '未执行'
    const who = input.decidedBy === 'main' ? 'main' : input.decidedBy === 'host' ? '宿主' : '用户'
    const verifier = input.verifier?.trim()
    const text = input.decidedBy === 'host' && verifier
      ? `宿主自动核实 ${input.effectType ?? '副作用'}：${outcomeLabel}（${input.outcome === 'executed' ? 'succeeded' : 'failed'}）；` +
        `verifier=${verifier}；operationId=${input.operationId ?? input.effectIds.join('、')}；证据：${evidence}`
      : [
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
        ...(input.decidedBy === 'host' ? { effectId: `auto-verify:${input.effectIds.join(',')}`, hostAudit: true as const } : {}),
        text,
      })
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
   * #53 审查 P0-4：宿主自动核实判不出结论（unknown）时的活动留痕。
   * 与「已执行 / 未执行」的自动核实活动分属不同 effectId 键（同 op 后来被 main 确认是另一条审计），
   * 重放同一 effectId 只留一条。actor=host，证据全文保留，交给 #35 的 main 确认路径。
   */
  async recordEffectVerificationInconclusive(
    ticketId: string,
    input: { effectId: string; effectType?: string; verifier: string; evidence: string },
  ): Promise<Activity> {
    const evidence = String(input.evidence ?? '').trim().slice(0, 2_000)
    const verifier = input.verifier.trim().slice(0, 80) || 'unknown'
    const text =
      `宿主自动核实 ${input.effectType ?? '副作用'}：无法证实（unknown）；verifier=${verifier}；` +
      `operationId=${input.effectId}；证据：${evidence}；` +
      '已转 main 用 alflow_confirm_side_effect 按 #35 保守规则确认'
    let activity!: Activity
    await this.store.update((state) => {
      this.getTicket(state, ticketId)
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        actor: 'host',
        effectId: `auto-verify-inconclusive:${input.effectId}`,
        hostAudit: true,
        text,
      })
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
    const all = aggregateEnvInbox([...(state.inbox ?? [])])
    return all.filter((e) => {
      if (!e.recipient || !e.messageType) return false
      if (recipient !== 'all' && e.recipient !== recipient) return false
      if (options.projectId && e.projectId !== options.projectId) return false
      if (options.ticketId && e.ticketId !== options.ticketId) return false
      if (options.messageType && e.messageType !== options.messageType) return false
      if (recipient === 'user') {
        if ((e.status ?? 'pending') !== 'pending') return false
        if ((options.unreadOnly ?? true) && e.read === true) return false
        return true
      }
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
      const inbox = state.inbox ?? []
      const ids = Array.isArray(target) ? new Set(target) : undefined
      const envKeys = new Set<string>()
      if (ids) {
        for (const e of inbox) {
          if (ids.has(e.id) && ENV_INBOX_TYPES.has(e.type)) envKeys.add(envInboxKey(e))
        }
      }
      for (const e of state.inbox ?? []) {
        if (ids && !ids.has(e.id) && !(ENV_INBOX_TYPES.has(e.type) && envKeys.has(envInboxKey(e)))) continue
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
        if (e.messageType !== 'user.review' && e.messageType !== 'user.confirm' && e.messageType !== 'user.owner_rebound') continue
        if (closeCanonicalMessage(e, 'user_replied')) marked++
      }
    }, { shouldCommit: () => marked > 0 })
    return { marked }
  }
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
    /** #155：AI 介入频率（全局三档）；null 恢复默认 有疑必问。 */
    aiIntervention?: AiIntervention | null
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
    // #155：AI 介入频率只接受三档枚举；非法值 422 且不改已有值。
    if (input.aiIntervention !== undefined && input.aiIntervention !== null && !isAiIntervention(input.aiIntervention)) {
      throw new ServiceError('AI 介入频率只能是 autonomous / key_only / ask_on_doubt。', 422, 'invalid_ai_intervention')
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
      if (input.maxConcurrentDispatches === null) {
        if (state.settings) delete state.settings.maxConcurrentDispatches
      } else if (input.maxConcurrentDispatches !== undefined) {
        state.settings = { ...state.settings, maxConcurrentDispatches: normalizeMaxConcurrentDispatches(input.maxConcurrentDispatches) }
      }
      // #155：AI 介入频率；null 恢复默认 = 删除字段（读侧缺省 有疑必问）。
      if (input.aiIntervention === null) {
        if (state.settings) delete state.settings.aiIntervention
      } else if (input.aiIntervention !== undefined) {
        state.settings = { ...state.settings, aiIntervention: input.aiIntervention }
      }
      if (state.settings && Object.keys(state.settings).length === 0) delete state.settings
      settings = state.settings ?? {}
    })
    return settings
  }
  /**
   * 磁盘水位巡检（#59 重写）：按票记录归属（主 worktree + 关联仓 worktree）到项目，不再按目录名猜项目。
   * 未超阈值时直接返回；超阈值时为每个触发的未归档项目生成 / 原地刷新一条 disk_usage，附带结构化 payload 清单。
   * 同项目已有未读事件 → 原地刷新 id 不变；已读后再超 → 新建。回到阈值以下 → 把未读 disk_usage 标已读（不写新事件）。
   * du 可能耗时，只在启动 / 每 6h / 手动「立即检查」时跑。没有数据目录（纯领域测试）时返回空。
   */
  async scanDisk(options: { now?: number } = {}): Promise<{
    projects: { projectId: string; bytes: number }[]
    totalBytes: number
    thresholdBytes: number
    created: InboxEvent[]
    /** 本次被原地刷新的未读 disk_usage（id 不变，不是新事件）。 */
    refreshed: InboxEvent[]
  }> {
    const now = options.now ?? this.now()
    const empty = {
      projects: [] as { projectId: string; bytes: number }[],
      totalBytes: 0,
      thresholdBytes: DEFAULT_DISK_WARN_BYTES,
      created: [] as InboxEvent[],
      refreshed: [] as InboxEvent[],
    }
    if (!this.root) return empty
    const { state } = await this.store.snapshot()
    const globalThreshold = state.settings?.diskWarnBytes ?? DEFAULT_DISK_WARN_BYTES
    const projectById = new Map(state.projects.map((p) => [p.id, p]))
    const covered = new Set<string>()
    const byProject = new Map<string, number>()
    for (const t of state.tickets) {
      if (!hasGcWorktrees(t)) continue
      let bytes = 0
      if (t.worktree) {
        covered.add(resolve(t.worktree.path))
        bytes += await dirDiskUsage(t.worktree.path)
      }
      for (const ref of Object.values(t.repositoryWorktrees ?? {})) {
        if (!ref?.path) continue
        covered.add(resolve(ref.path))
        bytes += await dirDiskUsage(ref.path)
      }
      const project = projectById.get(t.projectId)
      if (project && !project.archived) byProject.set(project.id, (byProject.get(project.id) ?? 0) + bytes)
    }
    const orphans = await collectOrphanWorktrees(this.root, state, covered)
    const orphansBytes = orphans.reduce((sum, item) => sum + item.bytes, 0)
    const projects = [...byProject.entries()]
      .filter(([, bytes]) => bytes > 0)
      .map(([projectId, bytes]) => ({ projectId, bytes }))
      .sort((a, b) => b.bytes - a.bytes)
    const totalBytes = projects.reduce((sum, p) => sum + p.bytes, 0) + orphansBytes
    const triggered = new Map<string, { thresholdBytes: number; rule: 'total' | 'project' }>()
    const totalExceeded = totalBytes > globalThreshold
    for (const p of projects) {
      const project = projectById.get(p.projectId)!
      if (totalExceeded) {
        triggered.set(p.projectId, { thresholdBytes: globalThreshold, rule: 'total' })
      } else {
        const threshold = project.diskThresholdBytes ?? globalThreshold
        if (p.bytes > threshold) triggered.set(p.projectId, { thresholdBytes: threshold, rule: 'project' })
      }
    }
    if (triggered.size === 0) {
      if ((state.inbox ?? []).some((e) => e.messageType === 'main.disk_usage' && isMainPendingMessage(e))) {
        await this.store.update((current) => {
          for (const e of current.inbox ?? []) {
            if (e.messageType === 'main.disk_usage' && isMainPendingMessage(e)) closeCanonicalMessage(e, 'disk_cleared', now)
          }
        })
      }
      return { ...empty, projects, totalBytes, thresholdBytes: globalThreshold }
    }
    const payloads = new Map<string, { detail: string; payload: DiskUsagePayload }>()
    for (const [projectId, trig] of triggered) {
      const project = projectById.get(projectId)!
      const retentionDays = effectiveRetentionDays(project, state.settings)
      const candidates: DiskUsageCandidate[] = []
      for (const t of state.tickets) {
        if (t.projectId !== projectId || !hasGcWorktrees(t)) continue
        if (!t.archived && !isFinalStatus(t.status)) continue
        candidates.push(await buildDiskUsageCandidate(t, project, now, retentionDays))
      }
      candidates.sort((a, b) => b.sizeBytes - a.sizeBytes || a.number - b.number)
      const totalCandidates = candidates.length
      const candidatesBytes = candidates.reduce((sum, item) => sum + item.sizeBytes, 0)
      const payload: DiskUsagePayload = {
        scannedAt: now,
        totalBytes,
        thresholdBytes: trig.thresholdBytes,
        rule: trig.rule,
        projectBytes: byProject.get(projectId) ?? 0,
        retentionDays,
        candidates: candidates.slice(0, MAX_DISK_CANDIDATES),
        totalCandidates,
        candidatesBytes,
        orphans: orphans.slice(0, MAX_DISK_ORPHANS).map((item) => ({ path: item.path, bytes: item.bytes })),
      }
      payloads.set(projectId, {
        payload,
        detail: formatDiskUsageDetail({
          projectName: project.name,
          payload,
          allOrphans: orphans,
          allOrphansBytes: orphansBytes,
        }),
      })
    }
    const created: InboxEvent[] = []
    const refreshed: InboxEvent[] = []
    await this.store.update((current) => {
      current.inbox ??= []
      for (const e of current.inbox) {
        if (e.messageType !== 'main.disk_usage' || !isMainPendingMessage(e)) continue
        if (e.projectId && (current.projects.find((p) => p.id === e.projectId)?.archived === true || !payloads.has(e.projectId))) {
          closeCanonicalMessage(e, 'disk_cleared', now)
        }
      }
      for (const [projectId, next] of payloads) {
        const existing = current.inbox.find((e) => e.messageType === 'main.disk_usage' && e.projectId === projectId && isMainPendingMessage(e))
        if (existing) {
          if (existing.read === true) continue
          existing.detail = next.detail
          existing.payload = next.payload
          existing.updatedAt = now
          refreshed.push(existing)
          continue
        }
        const event = appendMessageToState(current, {
          messageType: 'main.disk_usage',
          factKey: `project:${projectId}:disk-usage`,
          projectId,
          actor: 'host',
          title: 'worktree 占用超过阈值',
          detail: next.detail,
          producer: 'scanDisk',
          reopen: true,
        }, now)
        event.payload = next.payload
        created.push(event)
      }
    })
    return { projects, totalBytes, thresholdBytes: globalThreshold, created, refreshed }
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
      out.push({ ticket: t, missing: status.missing, dirty: status.dirty, idleDays: Math.floor((now - t.updatedAt) / 86_400_000) })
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
  /**
   * worktree GC 的统一入口（自动定时器与 alflow_gc_worktrees 共用，单飞）。
   * - 不给 ticketIds = 策略模式：终态 / 归档 + 超保留期 + 全部保护态通过 + 工作区干净；force 在策略模式无效（S5），
   *   每轮最多 20 张。
   * - 给 ticketIds = 定向模式：不要求保留期（超阈值泄压入口）；保护态不可越过，dirty / 被忽略文件只有 force=true 才删。
   * - dryRun=true：只返回 candidates / skipped，不删任何东西。
   * 只删 worktree 目录（git worktree remove），**不删分支**、不删备份 ref、不碰主检出。
   *
   * 并发（S6）：只有「入参相同 + 非 dryRun」才复用进行中的一轮；不同入参 / dryRun 排队等前一轮结束后自己跑，
   * 否则定时器在飞时 main 的 dryRun 会拿到真实执行结果、定向 force 会被静默降级。
   */
  async gcWorktrees(input: {
    ticketIds?: string[]
    projectId?: string
    dryRun?: boolean
    force?: boolean
    now?: number
  } = {}): Promise<WorktreeGcResult> {
    const key = JSON.stringify({
      ticketIds: input.ticketIds === undefined ? null : input.ticketIds.map((id) => String(id)),
      projectId: input.projectId ?? null,
      dryRun: input.dryRun === true,
      force: input.force === true,
      now: input.now ?? null,
    })
    for (;;) {
      const current = this.gcInFlight
      if (current) {
        if (input.dryRun !== true && current.key === key) return current.run
        await current.run.then(() => undefined, () => undefined)
        continue
      }
      const run = this.runGcWorktrees(input)
      const entry = { key, run }
      this.gcInFlight = entry
      try {
        return await run
      } finally {
        if (this.gcInFlight === entry) this.gcInFlight = undefined
      }
    }
  }
  private async runGcWorktrees(input: {
    ticketIds?: string[]
    projectId?: string
    dryRun?: boolean
    force?: boolean
    now?: number
  }): Promise<WorktreeGcResult> {
    const now = input.now ?? this.now()
    const dryRun = input.dryRun === true
    const mode: 'policy' | 'targeted' = input.ticketIds !== undefined ? 'targeted' : 'policy'
    const force = mode === 'targeted' && input.force === true
    const { state } = await this.store.snapshot()
    const settings = state.settings
    const byId = new Map(state.tickets.map((t) => [t.id, t]))
    const projectById = new Map(state.projects.map((p) => [p.id, p]))
    const covered = new Set<string>()
    for (const t of state.tickets) {
      if (t.worktree) covered.add(resolve(t.worktree.path))
      for (const ref of Object.values(t.repositoryWorktrees ?? {})) covered.add(resolve(ref.path))
    }
    const owners = await collectGcPathOwners(state)
    const preSkipped: WorktreeGcSkipped[] = []
    let ids: string[]
    if (mode === 'targeted') {
      ids = [...new Set((input.ticketIds ?? []).map((id) => String(id)))]
      if (input.projectId) {
        ids = ids.filter((id) => {
          const t = byId.get(id)
          if (!t || t.projectId === input.projectId) return true
          preSkipped.push({ ticketId: id, number: t.number, reason: 'project_mismatch' })
          return false
        })
      }
    } else {
      ids = state.tickets
        .filter((t) => (!input.projectId || t.projectId === input.projectId) && hasGcWorktrees(t))
        .sort((a, b) => a.updatedAt - b.updatedAt || a.number - b.number)
        .map((t) => t.id)
    }
    const evaluations: GcEvaluation[] = []
    for (const id of ids) {
      const t = byId.get(id)
      if (!t) {
        evaluations.push({ ticketId: id, skip: 'not_found' })
        continue
      }
      evaluations.push(await evaluateGcTicket(t, projectById.get(t.projectId), state, now, {
        retention: mode === 'policy',
        force,
        owners,
      }))
    }
    const skipped: WorktreeGcSkipped[] = [...preSkipped]
    const actionable: GcEvaluation[] = []
    for (const ev of evaluations) {
      if (ev.skip) {
        skipped.push({
          ticketId: ev.ticketId,
          ...(ev.number !== undefined ? { number: ev.number } : {}),
          reason: ev.skip,
          ...(ev.detail ? { detail: ev.detail } : {}),
        })
      } else actionable.push(ev)
    }
    if (dryRun) {
      const candidates: DiskUsageCandidate[] = []
      if (mode === 'policy') {
        const scoped = state.tickets.filter((t) =>
          (!input.projectId || t.projectId === input.projectId)
          && hasGcWorktrees(t)
          && (t.archived || isFinalStatus(t.status)))
        for (const t of scoped) {
          const project = projectById.get(t.projectId)
          if (!project) continue
          candidates.push(await buildDiskUsageCandidate(t, project, now, effectiveRetentionDays(project, settings)))
        }
        candidates.sort((a, b) => b.sizeBytes - a.sizeBytes || a.number - b.number)
      } else {
        for (const id of ids) {
          const t = byId.get(id)
          if (!t || !hasGcWorktrees(t)) continue
          const project = projectById.get(t.projectId)
          if (!project) continue
          candidates.push(await buildDiskUsageCandidate(t, project, now, effectiveRetentionDays(project, settings)))
        }
      }
      const orphans = this.root ? await collectOrphanWorktrees(this.root, state, covered) : []
      return {
        mode,
        dryRun: true,
        cleaned: [],
        skipped,
        freedBytes: 0,
        remaining: actionable.length,
        candidates,
        orphans: orphans.slice(0, 100),
        totalCandidates: candidates.length,
        candidatesBytes: candidates.reduce((sum, item) => sum + item.sizeBytes, 0),
      }
    }
    const limit = 20
    const toClean = actionable.slice(0, limit)
    for (const ev of actionable.slice(limit)) {
      skipped.push({
        ticketId: ev.ticketId,
        ...(ev.number !== undefined ? { number: ev.number } : {}),
        reason: 'limit',
      })
    }
    const remaining = actionable.length - toClean.length
    const cleaned: WorktreeGcCleaned[] = []
    let freedBytes = 0
    for (const planned of toClean) {
      const { state: freshState } = await this.store.snapshot()
      const freshTicket = freshState.tickets.find((x) => x.id === planned.ticketId)
      if (!freshTicket) {
        skipped.push({
          ticketId: planned.ticketId,
          ...(planned.number !== undefined ? { number: planned.number } : {}),
          reason: 'state_changed',
          detail: '复核：票已不存在',
        })
        continue
      }
      const freshProject = freshState.projects.find((p) => p.id === freshTicket.projectId)
      const freshOwners = await collectGcPathOwners(freshState)
      const recheck = await evaluateGcTicket(freshTicket, freshProject, freshState, now, {
        retention: mode === 'policy',
        force,
        owners: freshOwners,
      })
      if (recheck.skip) {
        skipped.push({
          ticketId: freshTicket.id,
          number: freshTicket.number,
          reason: 'state_changed',
          detail: `复核未通过：${recheck.skip}`.slice(0, 300),
        })
        continue
      }
      if (!sameGcTargets(planned, recheck)) {
        skipped.push({
          ticketId: freshTicket.id,
          number: freshTicket.number,
          reason: 'state_changed',
          detail: '复核：worktree 记录已变化',
        })
        continue
      }
      const ev = recheck
      const t = freshTicket
      const project = freshProject!
      const removedRepos: string[] = []
      let gitError: string | undefined
      for (const r of ev.repos ?? []) {
        try {
          if (r.missing) await pruneWorktreeRegistrations(r.repoPath)
          else await removeWorktreeDir(r.repoPath, r.path, { force: ev.droppedChanges === true })
          if (t.repositoryWorktrees?.[r.id]) removedRepos.push(r.id)
        } catch (error) {
          gitError = error instanceof Error ? error.message : String(error)
          break
        }
      }
      if (gitError !== undefined) {
        skipped.push({ ticketId: t.id, number: t.number, reason: 'git_failed', detail: gitError.slice(0, 300) })
        continue
      }
      if (ev.main) {
        try {
          if (ev.main.missing) {
            if (project.repoPath) await pruneWorktreeRegistrations(project.repoPath)
          } else if (project.repoPath) {
            await removeWorktreeDir(project.repoPath, ev.main.path, { force: ev.droppedChanges === true })
          }
        } catch (error) {
          skipped.push({
            ticketId: t.id,
            number: t.number,
            reason: 'git_failed',
            detail: (error instanceof Error ? error.message : String(error)).slice(0, 300),
          })
          continue
        }
      }
      let cleared = false
      const stamp = this.now()
      const freed = ev.sizeBytes ?? 0
      await this.store.update((current) => {
        const cur = current.tickets.find((x) => x.id === t.id)
        if (!cur || !hasGcWorktrees(cur)) return
        for (const rid of removedRepos) {
          if (cur.repositoryWorktrees && cur.repositoryWorktrees[rid]) delete cur.repositoryWorktrees[rid]
        }
        if (cur.repositoryWorktrees && Object.keys(cur.repositoryWorktrees).length === 0) delete cur.repositoryWorktrees
        if (ev.main && cur.worktree?.path === ev.main.path) delete cur.worktree
        cur.updatedAt = stamp
        const firstPath = ev.main?.path ?? ev.repos?.[0]?.path ?? ''
        const branch = ev.main?.branch ?? ev.repos?.[0]?.branch ?? ''
        const text =
          `${mode === 'policy' ? '自动 GC' : 'GC'} worktree ${firstPath}` +
          `（分支 ${branch} 保留，idle ${ev.idleDays ?? 0} 天，释放 ${formatBytes(freed)}` +
          `${ev.main?.missing || (ev.repos ?? []).some((r) => r.missing) ? '，目录已不存在' : ''}` +
          `${ev.droppedChanges ? '，已放弃未提交改动' : ''}` +
          `${ev.droppedIgnored ? '（含被忽略文件）' : ''}）`
        this.pushActivity(current, { ticketId: t.id, type: 'worktree', actor: 'host', text })
        cleared = true
      })
      if (!cleared) continue
      freedBytes += freed
      cleaned.push({
        ticketId: t.id,
        number: t.number,
        projectId: t.projectId,
        freedBytes: freed,
        repositories: removedRepos,
        droppedChanges: ev.droppedChanges === true,
        ...(ev.droppedIgnored ? { droppedIgnored: true } : {}),
      })
    }
    if (cleaned.length > 0) await this.scanDisk({ now }).catch(() => undefined)
    return { mode, dryRun: false, cleaned, skipped, freedBytes, remaining }
  }
  private envRuntime?: EnvRuntime
  /** 本次自动检测结果；用于环境排队判断在线状态，但不会自动写入用户交付设备表。 */
  private discoveredLocalDevices: LocalDeviceCandidate[] = []
  private discoveredLocalDevicesAt = 0
  /** 宿主要注入运行期（端口探测 / 命令 / 进程）；headless 测试注入假实现。 */
  setEnvRuntime(runtime: EnvRuntime): void {
    this.envRuntime = runtime
  }

  // ── #150 S2：远程预览控件 ──
  /** 宿主注入同步身份（账号 / 服务地址 / 设备 Bearer）；未注入时远程预览视作未配对。 */
  private remotePreviewAuthProvider?: () => Promise<{ accountId?: string | null; serverUrl?: string | null; deviceToken?: string | null }>
  setRemotePreviewAuth(provider: () => Promise<{ accountId?: string | null; serverUrl?: string | null; deviceToken?: string | null }>): void {
    this.remotePreviewAuthProvider = provider
  }

  private async remotePreviewAuthInfo(): Promise<{ accountId?: string | null; serverUrl?: string | null; deviceToken?: string | null }> {
    try {
      return (await this.remotePreviewAuthProvider?.()) ?? {}
    } catch {
      return {}
    }
  }

  /** 多个 service 声明 staticDir 时取第一个（PM 默认 P-8）；site_key = 该 service 的 name。 */
  private remotePreviewSite(template: EnvTemplate | undefined): { siteKey: string; staticDir: string } | undefined {
    const service = template?.services?.find((s) => typeof s.staticDir === 'string' && s.staticDir.trim() !== '')
    if (!service?.staticDir) return undefined
    return { siteKey: service.name, staticDir: service.staticDir }
  }

  private async remotePreviewBasePathFor(ticket: Ticket, template: EnvTemplate | undefined): Promise<string | undefined> {
    const site = this.remotePreviewSite(template)
    if (!site) return undefined
    const auth = await this.remotePreviewAuthInfo()
    return remotePreviewBasePath(auth.accountId, ticket.id, site.siteKey)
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
   * 顺序：该票 owner（含别名）→ 节点子代理会话 → 历史轮次 → 匿名。
   */
  private resolveInboxActor(state: Store, ticket: Ticket, sessionId?: string): { actor: string; nodeId?: string } {
    if (!sessionId) return { actor: 'agent' }
    // #163 §4.4 审计：自动化身份先判——不得落到 owner/节点/agent 分支（自动化不是 owner）。
    if (automationSessionFor(state, sessionId)) return { actor: automationSessionLabel(sessionId) }
    if (this.isTicketOwnerForActor(ticket, sessionId)) return { actor: 'main' }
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
    const hostGate = cls.messageType === 'user.acceptance' || cls.messageType === 'user.release_approval'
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
      reopen: cls.recipient !== 'log' && cls.messageType !== 'user.question' && cls.status === 'pending',
      createdAt: now,
    } as MessageRecordInput, now)
    if (cls.recipient === 'user' && cls.status !== 'pending') {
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
   * #58 R3-a：同 dedupeKey 的 env_failed / env_ready 只保留 1 条，读 / 未读都合并：
   * count += 1、lastAt = now、detail = 最新、read = false；不存在则新建（count = 1）。
   * 历史没有 dedupeKey 的同类型同票事件按 type+ticketId 同 key 处理（读取时 listInbox 也会折叠）。
   */
  private recordMergedEnvInbox(state: Store, type: 'env_failed' | 'env_ready', ticketId: string, detail: string): void {
    const current = this.getTicket(state, ticketId)
    state.inbox ??= []
    const key = `${type}:${ticketId}`
    const clipped = [...detail].slice(0, 1000).join('')
    const now = this.now()
    const existing = [...state.inbox].reverse().find((event) => event.type === type && envInboxKey(event) === key)
    if (existing) {
      existing.dedupeKey = key
      existing.count = (typeof existing.count === 'number' && existing.count > 0 ? existing.count : 1) + 1
      existing.lastAt = now
      existing.detail = clipped
      existing.read = false
      // #99（并入 #130 统一消息模型）：count / lastAt / detail 属于 canonical 快照；变化必须推进 revision，
      // 引擎才会用新事件 id（<id>:u<revision>）推送 inbox.update，让另一台设备按 revision + max 收敛。
      existing.revision = (existing.revision ?? 1) + 1
      existing.updatedAt = now
      return
    }
    const record = this.pushInbox(state, {
      type,
      ticketId,
      ticketNumber: current.number,
      actor: 'host',
      detail: clipped,
      dedupeKey: key,
      count: 1,
      lastAt: now,
    })
    if (typeof record.count !== 'number' || record.count < 1) record.count = 1
    record.lastAt = now
  }
  private recordEnvFailed(state: Store, ticketId: string, detail: string): void {
    this.recordMergedEnvInbox(state, 'env_failed', ticketId, detail)
  }
  /**
   * #130 审查 N3：main.env_failed 同一 fact 的显式重开（已关闭 → pending、revision++、read=false）。
   * #58 的合并计数走 recordMergedEnvInbox；这里保留 #130 的规范消息重开口径（messages-core 回归也直接调用）。
   */
  private reopenEnvFailed(state: Store, ticketId: string, detail: string): void {
    const current = this.getTicket(state, ticketId)
    state.inbox ??= []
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
    if ((record.status ?? 'pending') === 'pending') record.read = false
  }
  /** 有活动就刷新租约的 lastActiveAt（避免被空闲回收误杀）。 */
  private touchEnv(ticket: Ticket): void {
    if (ticket.env && HOLDING_STATUSES.includes(ticket.env.status)) ticket.env.lastActiveAt = this.now()
  }
  /** 设置项目测试环境模板（会在本机执行 shell，调用方负责让用户确认）。 */
  async setProjectEnvTemplate(
    projectId: string,
    raw: unknown,
    actor = 'user',
    options: { actorSessionId?: string } = {},
  ): Promise<Project> {
    const { template, errors } = parseEnvTemplate(raw)
    if (errors.length) throw new ServiceError(`测试环境模板不合法：${errors.join('；')}`, 422, 'invalid_env_template')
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
      // #161 安全审查 SB-1（S-2 第二道防线）：项目级环境模板写入按项目作用域校验调用会话（跨工作区零写入）。
      if (options.actorSessionId) {
        this.assertCallerInScope(state, options.actorSessionId, projectScope(current), 'workflow_caller_project_mismatch')
      }
      current.envTemplate = Object.keys(template).length ? template : undefined
      this.pushActivity(state, {
        projectId,
        type: 'env',
        actor,
        text: current.envTemplate ? `更新测试环境模板（${describeTemplate(template)}）` : '清空测试环境模板',
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
      })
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
    const rawKeys = raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.keys(raw as Record<string, unknown>) : []
    const parsedKeys = Object.keys(template)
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
      this.reconcileInState(state)
      ticket = current
    })
    return ticket
  }
  /** 设置项目交付配置（项目类型 / 部署目标 / 构建）；secret 只存引用名。 */
  async setProjectDelivery(
    projectId: string,
    raw: unknown,
    actor = 'user',
    options: { actorSessionId?: string } = {},
  ): Promise<Project> {
    const { config, errors } = parseProjectDelivery(raw)
    if (errors.length) throw new ServiceError(`交付配置不合法：${errors.join('；')}`, 422, 'invalid_delivery_config')
    // #158 审查 B1：releaseCheck 是独立的共享配置（#142 下由面板用户确认）。setProjectDelivery 是整体替换，
    // 更新 targets / build 时没带 releaseCheck 不能把已有配置静默清掉；显式传 releaseCheck:null / {} 才清除。
    const rawObject = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
    const releaseCheckProvided = rawObject !== undefined && Object.prototype.hasOwnProperty.call(rawObject, 'releaseCheck')
    let project!: Project
    await this.store.update((state) => {
      const current = state.projects.find((p) => p.id === projectId)
      if (!current) throw new ServiceError('项目不存在。', 404, 'project_not_found')
      // #161 安全审查 SB-1（第二道防线）：交付配置写入按项目作用域校验调用会话（跨工作区零写入）。
      if (options.actorSessionId) {
        this.assertCallerInScope(state, options.actorSessionId, projectScope(current), 'workflow_caller_project_mismatch')
      }
      if (config && !releaseCheckProvided && current.delivery?.releaseCheck) {
        config.releaseCheck = { ...current.delivery.releaseCheck }
      }
      current.delivery = config
      this.pushActivity(state, {
        projectId,
        type: 'delivery',
        actor,
        text: config ? `更新交付配置（${describeDeliveryConfig(config)}）` : '清空交付配置',
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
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
    const manifest = repoPath ? await readAllBuildManifests(repoPath, manifestPath) : await readBuildManifest(commandCwd, manifestPath)
    const code: NonNullable<Ticket['delivery']>['code'] = { ...(ticket0.delivery?.code ?? {}) }
    const mainBranch = mainBranchOf(project)
    const recordedCommit = ticket0.revertedAt
      ? ticket0.revertRev || ticket0.mergedRev || ''
      : ticket0.mergedRev || ticket0.deployedRev || ''
    let taskCommit = recordedCommit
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
              const mergeBase = await runGit(worktreePath, ['merge-base', 'HEAD', mainBranch]).catch(() => '')
              if (mergeBase && head && mergeBase === head && taskCommitSource === 'worktree') {
                onMain = undefined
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
    const devices = await this.listDevices()
    const deviceTargets = devices
      .map((device) => this.deviceDeliveryTarget(device, config))
      .filter((target): target is DeliveryTarget => !!target)
      .filter((target) => !config.targets.some((manual) => manual.deviceSerial && manual.deviceSerial === target.deviceSerial))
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
      if (!options.quiet) current.updatedAt = now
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
      /** #150 D13：显式指定本次构建的预览 base path（缺省按账号 + ticket + staticDir 服务推导）。 */
      basePath?: string
      /** #150 S2：building 子阶段回调（构建 → 起服务）；只有远程预览 / 直接调用方关心。 */
      onPhase?: (phase: 'build' | 'serve') => void | Promise<void>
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
    if (envTemplateIsNoPreview(template)) {
      throw new ServiceError(
        '本票声明无验收预览：有效模板没有服务 / 库 / 设备 / 线上，不会部署验收预览；请做替代验证并用 alflow_record_node_result(evidence.kind="alternative") 回写。',
        422,
        'env_no_preview_declared',
      )
    }
    if (!ticket0.worktree) throw new ServiceError('先准备工单 worktree，再部署分支预览。', 422, 'worktree_missing')
    if (actor === 'host' && ticket0.env?.retry?.brokeAt !== undefined) {
      return {
        ticket: ticket0,
        run: ticket0.previewRuns?.find((r) => r.id === ticket0.env?.preview?.runId) ?? ticket0.previewRuns?.at(-1),
        reused: false,
        waiting: false,
      }
    }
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
    // #150 D13：构建 / 起服务的 env 与 previewRuns.basePath 用同一个 base path；accountId 为空时不注入。
    const previewBasePath = options.basePath !== undefined
      ? options.basePath
      : await this.remotePreviewBasePathFor(ticket0, template)
    // C2：复用 / 排队中的预览也要逐仓库与当前 HEAD 比较；关联仓前进后主仓不变时不能复用旧预览。
    const previewMatchesHeads = (preview: NonNullable<EnvLease['preview']>): boolean =>
      preview.branch === branch && staleRepositoryIds(preview.commits, heads, preview.commit).length === 0
    // #150 D13：只复用 basePath 一致的 run；不一致 → 释放环境 + 重建（否则根路径产物会被误当远程产物）。
    const previewMatchesBasePath = (preview: NonNullable<EnvLease['preview']>): boolean =>
      (preview.basePath ?? undefined) === (previewBasePath ?? undefined)
    const ready = ticket0.env?.status === 'active' && !!ticket0.env.preview
      && previewMatchesHeads(ticket0.env.preview) && previewMatchesBasePath(ticket0.env.preview)
    if (ready && ticket0.env?.preview) {
      const run = ticket0.previewRuns?.find((r) => r.id === ticket0.env!.preview!.runId)
      const stale = await this.previewStaleness({ ...ticket0, env: ticket0.env }, project)
      return { ticket: ticket0, run, reused: true, waiting: false, ...(stale ? { stale: stale.preview } : {}) }
    }
    if (
      (ticket0.env?.status === 'waiting' || ticket0.env?.status === 'provisioning')
      && !!ticket0.env.preview && previewMatchesHeads(ticket0.env.preview)
      && previewMatchesBasePath(ticket0.env.preview)
    ) {
      return { ticket: ticket0, run: ticket0.previewRuns?.find((r) => r.id === ticket0.env!.preview!.runId), reused: false, waiting: true }
    }
    const build = project.delivery?.build
    let artifactHash: string | undefined
    try {
      await options.onPhase?.('build')
      if (options.requireCleanSource) {
        const dirty = await runGit(ticket0.worktree.path, ['status', '--porcelain', '--untracked-files=no'])
        if (dirty) {
          throw new Error(`验收 worktree 在构建前含有未提交的 tracked 修改，实际输入不再等于固定 commit：${dirty.slice(0, 300)}`)
        }
      }
      if (build?.command?.trim()) {
        const buildEnv = previewBasePath ? { ...process.env, ALFLOW_PREVIEW_BASE_PATH: previewBasePath } : undefined
        await runShell(ticket0.worktree.path, build.command.trim(), 600_000, buildEnv)
      }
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
      await options.onPhase?.('serve')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const startedAt = this.now()
      let failedTicket!: Ticket
      await this.store.update((s) => {
        const current = this.getTicket(s, ticketId)
        current.previewRuns = [
          ...(current.previewRuns ?? []),
          { id: randomUUID(), branch, commit, ...(heads ? { commits: heads } : {}), ...(previewBasePath ? { basePath: previewBasePath } : {}), status: 'failed' as const, startedAt, error: message.slice(0, 1000) },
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
      ...(previewBasePath !== undefined ? { basePath: previewBasePath } : {}),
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
              ...(acquired.lease.preview!.basePath ? { basePath: acquired.lease.preview!.basePath } : {}),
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

  // ── #150 S2：远程预览（构建 → 兼容扫描 → 流式上传 → 状态机） ──

  /** 仅状态改变时写 remotePreview；touch=false 的进度写不 bump ticket.updatedAt（避免同步抖动）。 */
  private async setRemotePreview(
    ticketId: string,
    make: (ticket: Ticket, state: Store) => RemotePreviewRecord | undefined,
    touch = true,
  ): Promise<Ticket> {
    let out!: Ticket
    await this.store.update((s) => {
      const current = this.getTicket(s, ticketId)
      const next = make(current, s)
      if (next !== undefined) current.remotePreview = next
      if (touch) current.updatedAt = this.now()
      out = current
    })
    return out
  }

  /**
   * #150 S2：远程预览主流程（客户端调度，宿主执行）。
   * trigger=click 用户点主控件；auto 自动重试（10min×3）到点；limited 限速倒计时到点。
   * 状态机转移在 src/domain/remote-preview.ts（纯函数，逐行单测）。
   */
  async remotePreviewRun(
    ticketId: string,
    options: { trigger?: 'click' | 'auto' | 'limited' } = {},
  ): Promise<{ ticket: Ticket; record?: RemotePreviewRecord; action: 'build' | 'upload' | 'none' }> {
    const trigger = options.trigger ?? 'click'
    const now = this.now()
    const { state } = await this.store.snapshot()
    const ticket0 = this.getTicket(state, ticketId)
    const project0 = state.projects.find((p) => p.id === ticket0.projectId)
    const template = this.envTemplateFor(ticket0, project0)
    const site = this.remotePreviewSite(template)
    if (!site) throw new ServiceError('当前环境模板没有声明静态产物目录（staticDir），不能生成远程预览。', 422, 'remote_preview_unavailable')
    if (!ticket0.worktree?.path) throw new ServiceError('先准备工单 worktree，再生成远程预览。', 422, 'worktree_missing')
    const dir = resolve(ticket0.worktree.path, site.staticDir)
    const hasArtifact = await remotePreviewArtifactExists(dir)
    const auth = await this.remotePreviewAuthInfo()
    const basePath = remotePreviewBasePath(auth.accountId, ticket0.id, site.siteKey)

    let ticket = ticket0
    let record = ticket0.remotePreview

    // M2：auth 齐全说明已重新配对，残留的 unpaired 记录先归位 idle，再走正常的 click 转移。
    if (record?.state === 'unpaired' && auth.accountId && auth.serverUrl && auth.deviceToken) {
      ticket = await this.setRemotePreview(ticketId, (t) => {
        const r = t.remotePreview
        return r && r.state === 'unpaired' ? remotePreviewOnPaired(r, this.now()) : undefined
      })
      record = ticket.remotePreview
    }

    let action: 'build' | 'upload' | 'none' = 'none'
    // L5：expired / failed 的重传不是无条件的：产物须按当前 basePath 构建，并重新过 D14 扫描。
    const artifactBasePath = ticket0.env?.preview?.basePath ?? ticket0.previewRuns?.at(-1)?.basePath
    const retryUpload = record?.state === 'expired'
      || (record?.state === 'failed' && (record.failedReason === 'network' || record.failedReason === 'server'))
    const basePathMismatch = retryUpload && (artifactBasePath ?? undefined) !== (basePath ?? undefined)
    // 本机排队恢复：env active → 按 waitingFor 继续；failed → failed(build)。
    if (record?.state === 'waiting') {
      const envStatus = ticket0.env?.status
      if (envStatus !== 'active' && envStatus !== 'failed') return { ticket, record, action: 'none' }
      const next = remotePreviewOnWaitingResolved(record, now, envStatus)
      ticket = await this.setRemotePreview(ticketId, () => next)
      record = ticket.remotePreview
      if (!record || record.state !== 'uploading') return { ticket, record, action: 'none' }
      action = 'upload'
    } else {
      const start = remotePreviewStart(record, { now: this.now(), hasArtifact: hasArtifact && !basePathMismatch, trigger })
      if (start.action === 'none') return { ticket, record, action: 'none' }
      ticket = await this.setRemotePreview(ticketId, () => ({ ...start.record, siteKey: site.siteKey, basePath }))
      record = ticket.remotePreview
      action = start.action
      if (action === 'upload' && retryUpload && !basePathMismatch) {
        const scan = await scanRemotePreviewArtifacts(dir, basePath)
        if (scan.incompatible) {
          ticket = await this.setRemotePreview(ticketId, (t) => {
            const r = t.remotePreview
            return r && r.state === 'uploading' ? remotePreviewOnUploadIncompatible(r, this.now()) : undefined
          })
          return { ticket, record: ticket.remotePreview, action: 'none' }
        }
      }
    }

    if (action === 'build') {
      try {
        const deployed = await this.deployPreview(ticketId, {
          actor: 'user',
          basePath,
          onPhase: async (phase) => {
            await this.setRemotePreview(ticketId, (t) => {
              const r = t.remotePreview
              if (!r || r.state !== 'building') return undefined
              return { ...r, phase, since: this.now(), changedAt: this.now() }
            })
          },
        })
        ticket = deployed.ticket
        record = ticket.remotePreview
        if (!record) return { ticket, action }
        if (deployed.run?.status === 'failed') {
          const msg = deployed.run.error ?? '构建失败'
          ticket = await this.setRemotePreview(ticketId, (t) => {
            const r = t.remotePreview
            return r && r.state === 'building' ? remotePreviewOnBuildFail(r, this.now(), msg) : undefined
          })
          return { ticket, record: ticket.remotePreview, action }
        }
        const scan = await scanRemotePreviewArtifacts(dir, basePath)
        if (!scan.hasIndex) {
          ticket = await this.setRemotePreview(ticketId, (t) => {
            const r = t.remotePreview
            return r && r.state === 'building' ? remotePreviewOnBuildFail(r, this.now(), '构建完成但没有找到静态产物 index.html') : undefined
          })
          return { ticket, record: ticket.remotePreview, action }
        }
        const envWaiting = deployed.waiting || ticket.env?.status === 'waiting'
        const next = remotePreviewOnBuildOk(record, { now: this.now(), incompatible: scan.incompatible, envWaiting })
        ticket = await this.setRemotePreview(ticketId, (t, s) => {
          const out = { ...next }
          if (out.state === 'waiting' && t.env?.queue?.length) {
            out.queuePosition = queuePosition(s.tickets, ticketId, t.env.queue[0]!.resource)
          }
          return out
        })
        record = ticket.remotePreview
        if (!record) return { ticket, action }
        if (record.state !== 'uploading') return { ticket, record, action }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ticket = await this.setRemotePreview(ticketId, (t) => {
          const r = t.remotePreview
          return r && r.state === 'building' ? remotePreviewOnBuildFail(r, this.now(), message) : undefined
        })
        return { ticket, record: ticket.remotePreview, action }
      }
    }

    if (record?.state === 'uploading') {
      await this.remotePreviewUploadNow(ticketId, dir, site.siteKey)
      const fresh = (await this.store.snapshot()).state
      ticket = fresh.tickets.find((t) => t.id === ticketId) ?? ticket
      record = ticket.remotePreview
    }
    return { ticket, record, action }
  }

  /** 流式 tar 上传 → 响应映射 → cleaned.tickets 其他票 expired。调用前 record.state 必须是 uploading。 */
  private async remotePreviewUploadNow(ticketId: string, dir: string, siteKey: string): Promise<void> {
    const now = this.now()
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    if (ticket.remotePreview?.state !== 'uploading') return
    const auth = await this.remotePreviewAuthInfo()
    if (!auth.accountId || !auth.serverUrl || !auth.deviceToken) {
      await this.setRemotePreview(ticketId, (t) => {
        const r = t.remotePreview
        return r && r.state === 'uploading' ? { ...r, state: 'unpaired', since: this.now(), changedAt: this.now() } : undefined
      })
      return
    }
    const commit = ticket.env?.preview?.commit
      ?? ticket.previewRuns?.at(-1)?.commit
      ?? (await this.repositoryHeads(ticket))?.primary
    if (!commit) {
      await this.setRemotePreview(ticketId, (t) => {
        const r = t.remotePreview
        return r && r.state === 'uploading' ? remotePreviewOnBuildFail(r, this.now(), '读不到预览 commit') : undefined
      })
      return
    }
    const listing = await listPreviewArtifactEntries(dir)
    if (!listing.entries.length) {
      await this.setRemotePreview(ticketId, (t) => {
        const r = t.remotePreview
        return r && r.state === 'uploading' ? remotePreviewOnBuildFail(r, this.now(), '产物目录为空') : undefined
      })
      return
    }
    const total = listing.totalBytes
    await this.setRemotePreview(ticketId, (t) => {
      const r = t.remotePreview
      if (!r || r.state !== 'uploading') return undefined
      return { ...r, state: 'uploading', total, sent: 0, progressAt: this.now(), since: this.now() }
    })

    const uploadUrl = remotePreviewUploadUrl(auth.serverUrl, {
      ticket: ticket.id,
      n: ticket.number,
      site: siteKey,
      commit,
    })

    let lastProgressSent = -1
    const step = Math.max(1, Math.floor(total / 20))
    const result = await uploadPreviewTar({
      dir,
      uploadUrl,
      token: auth.deviceToken,
      timeoutMs: 180_000,
      onProgress: (sent, totalBytes) => {
        if (sent < totalBytes && sent - lastProgressSent < step) return
        lastProgressSent = sent
        void this.setRemotePreview(ticketId, (t) => {
          const r = t.remotePreview
          if (!r || r.state !== 'uploading') return undefined
          return { ...r, sent, total: totalBytes, progressAt: this.now() }
        }, false).catch(() => undefined)
      },
      onBodySent: () => {
        void this.setRemotePreview(ticketId, (t) => {
          const r = t.remotePreview
          return r && r.state === 'uploading' ? remotePreviewOnBodySent(r, this.now()) : undefined
        }).catch(() => undefined)
      },
    })

    let body: unknown
    if (result.bodyText?.trim()) {
      try {
        body = JSON.parse(result.bodyText) as unknown
      } catch {
        body = undefined
      }
    }
    const { state: afterState } = await this.store.snapshot()
    const after = this.getTicket(afterState, ticketId)
    const envWaiting = after.env?.status === 'waiting'
    await this.setRemotePreview(ticketId, (t, s) => {
      const r = t.remotePreview
      if (!r || (r.state !== 'uploading' && r.state !== 'deploying')) return undefined
      const next = remotePreviewOnResponse(r, {
        now: this.now(),
        status: result.status,
        body,
        networkError: result.networkError === true,
        envWaiting,
      })
      if (next.notice) {
        for (const item of next.notice.tickets) {
          if (item.ticketId === ticketId) continue
          const other = s.tickets.find((x) => x.id === item.ticketId)
          if (!other) continue
          other.remotePreview = other.remotePreview
            ? remotePreviewOnCleaned(other.remotePreview, this.now())
            : { state: 'expired', since: this.now(), changedAt: this.now() }
        }
      }
      return next
    })
  }

  /** 客户端本地计时到 expiresAt 后调用：把 ready 持久化为 expired（幂等）。 */
  async remotePreviewExpire(ticketId: string): Promise<{ ticket: Ticket; changed: boolean }> {
    const now = this.now()
    let changed = false
    const ticket = await this.setRemotePreview(ticketId, (t) => {
      const r = t.remotePreview
      if (!r || r.state !== 'ready' || r.readyMode !== 'remote' || r.expiresAt === undefined || r.expiresAt > now) return undefined
      changed = true
      return remotePreviewOnExpire(r, now)
    })
    return { ticket, changed }
  }

  async acquireEnv(
    ticketId: string,
    options: {
      device?: 'mumu' | 'real' | 'avd' | 'ios-simulator' | 'none'
      online?: boolean
      actor?: string
      artifactHash?: string
      /** #150 D13：显式指定本次 run 的预览 base path（缺省按账号 + staticDir 服务推导）。 */
      basePath?: string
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
    if (actor === 'host' && existing?.retry?.brokeAt !== undefined) {
      return { ticket: ticket0, lease: existing, waiting: false }
    }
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
    const previewCommits = ticket0.worktree ? await this.repositoryHeads(ticket0) : undefined
    const previewCommit = previewCommits?.primary
    const previewBranch = ticket0.worktree?.branch
    const requestedBasePath = options.basePath !== undefined
      ? options.basePath
      : await this.remotePreviewBasePathFor(ticket0, template)
    const reuseQueuedPreview =
      existing?.status === 'waiting' &&
      !!previewCommit &&
      !!existing.preview &&
      existing.preview.branch === previewBranch &&
      staleRepositoryIds(existing.preview.commits, previewCommits, existing.preview.commit).length === 0 &&
      (existing.preview.basePath ?? undefined) === (requestedBasePath ?? undefined)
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
            ...(requestedBasePath ? { basePath: requestedBasePath } : {}),
            startedAt: now,
            ...(previewArtifactHash ? { artifactHash: previewArtifactHash } : {}),
          }
        : undefined
    if (!template.services?.length && !template.db && request.device === 'none' && !request.online) {
      throw new ServiceError('模板里既没有服务 / 库，这次也没要设备或线上，没什么可申请的。', 422, 'env_nothing_to_acquire')
    }
    if (request.online && !template.online) throw new ServiceError('项目模板没有配线上环境（online）。', 422, 'env_online_not_configured')
    if (request.device !== 'none' && (!deviceDef || deviceDef.kind === 'none')) {
      throw new ServiceError('项目模板没有配设备（device.kind），不能申请设备。', 422, 'env_device_not_configured')
    }
    const held: EnvExclusiveResource[] = []
    if (request.device === 'real' && holderOf(state.tickets, 'real-device', ticketId)) held.push('real-device')
    if (request.online && holderOf(state.tickets, 'online', ticketId)) held.push('online')
    if (held.length) return await this.writeWaiting(ticketId, request, held, actor, now, existing?.keep, requestedPreview)
    if (request.device === 'real') await this.refreshDevices(deviceDef?.adbPath)
    const blocked0 = this.blockedResources(state, ticketId, request)
    if (blocked0.length) return await this.writeWaiting(ticketId, request, blocked0, actor, now, existing?.keep, requestedPreview)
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
    const priorRetry = existing?.retry
    const wasBlockedFrom = ticket0.status === 'blocked' ? ticket0.blockedFrom : undefined
    const envCircuitBlocked = ticket0.status === 'blocked' && ticket0.blockedBy === 'env-circuit-break'
    let reserved!: { ticket: Ticket; lease: EnvLease; waiting: boolean; reused?: boolean; queue?: { resource: EnvExclusiveResource; position?: number }[] }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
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
      if (dbName && state2.tickets.some((t) => t.id !== ticketId && t.env?.db?.name === dbName)) {
        throw new ServiceError(`库 ${dbName} 已被别的任务占用或尚未清理（跨项目同名也会冲突），请先释放 / 清理旧库。`, 409, 'env_db_conflict')
      }
      const lease: EnvLease = {
        status: 'provisioning',
        requestedAt: now,
        requestedBy: actor,
        request,
        lastActiveAt: now,
        ...(existing?.keep ? { keep: true } : {}),
        ...(priorRetry ? { retry: { ...priorRetry } } : {}),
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
                ...(requestedBasePath ? { basePath: requestedBasePath } : {}),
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
          if (lease.preview.basePath) existingRun.basePath = lease.preview.basePath
        } else {
          current.previewRuns = [
            ...(current.previewRuns ?? []),
            {
            id: lease.preview.runId,
            branch: lease.preview.branch,
            commit: lease.preview.commit,
            ...(lease.preview.commits ? { commits: lease.preview.commits } : {}),
            ...(lease.preview.basePath ? { basePath: lease.preview.basePath } : {}),
            status: 'provisioning' as const,
            startedAt: now,
            ...(lease.preview.artifactHash ? { artifactHash: lease.preview.artifactHash } : {}),
            },
          ].slice(-20)
        }
      }
      if (stepRequiresEnv(findStep(current.workflowSteps, current.status))) current.waitReason = 'waiting_env'
      current.updatedAt = now
      this.pushActivity(state2, { ticketId, type: 'env', actor, text: `申请测试环境：${describeLease(lease)}` })
      reserved = { ticket: current, lease, waiting: false }
    })
    if (reserved.waiting || reserved.reused) return reserved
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
      ...(requestedBasePath ? { previewBasePath: requestedBasePath } : {}),
      ...(existing?.db?.orphaned && existing.db.name === dbName ? { orphanedDb: existing.db } : {}),
    })
    let ticket!: Ticket
    let lease!: EnvLease
    const circuit = { broke: false, detail: undefined as string | undefined }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env ?? reserved.lease
      l.steps = [...(l.steps ?? []), ...result.steps].slice(-50)
      if (result.ok) {
        const retry = l.retry
        const retryNote = actor === 'host' && retry && (retry.attempts > 0 || retry.nextRetryAt !== undefined)
          ? `（第 ${retry.attempts + 1} 次自动重试成功）`
          : ''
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
        delete l.failure
        delete l.retry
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
        this.pushActivity(state2, { ticketId, type: 'env', actor, text: `测试环境就绪${retryNote}：${describeLease(l)}` })
        if (wasWaiting) {
          this.recordMergedEnvInbox(state2, 'env_ready', ticketId, `排队等到的测试环境已就绪：${describeLease(l)}`)
        }
      } else {
        l.status = 'failed'
        const envGated = stepRequiresEnv(findStep(current.workflowSteps, current.status))
        if (envGated) current.waitReason = 'waiting_env'
        const failureInfo = result.failure
        const detail = formatEnvFailureDetail(result.error ?? '开通失败', failureInfo)
        const summary = failureInfo?.summary?.replace(/\s+/g, ' ').trim()
        l.error = detail
        if (failureInfo) l.failure = failureInfo
        else delete l.failure
        if (l.preview) {
          const run = current.previewRuns?.find((r) => r.id === l.preview!.runId)
          if (run) {
            run.status = 'failed'
            run.error = l.error
          }
        }
        if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
        l.services = undefined
        l.db = result.db?.orphaned ? result.db : undefined
        l.device = undefined
        l.online = undefined
        l.queue = undefined
        if (actor === 'host') {
          const activeCycle = priorRetry !== undefined && priorRetry.brokeAt === undefined && priorRetry.nextRetryAt !== undefined
          const attempts = activeCycle ? priorRetry.attempts + 1 : 0
          if (attempts >= ENV_RETRY_MAX_ATTEMPTS) {
            l.retry = { attempts, brokeAt: now, lastError: detail.slice(0, 1000) }
            circuit.broke = true
          } else {
            const minutes = ENV_RETRY_BACKOFF_MINUTES[attempts] ?? 8
            l.retry = { attempts, nextRetryAt: now + minutes * 60_000, lastError: detail.slice(0, 1000) }
          }
        } else {
          l.retry = { attempts: 0, lastError: detail.slice(0, 1000) }
        }
        this.pushActivity(state2, { ticketId, type: 'env', actor, text: `测试环境开通失败：${(summary ?? detail).slice(0, 300)}` })
        if (circuit.broke) {
          current.waitReason = undefined
          circuit.detail = formatEnvFailureDetail(result.error ?? '开通失败', failureInfo, { suffix: '已熔断，已停止自动重试' })
        } else {
          this.recordEnvFailed(state2, ticketId, detail)
        }
      }
      current.updatedAt = this.now()
      ticket = current
      lease = l
    })
    if (circuit.broke) {
      const lastError = [...(lease.retry?.lastError ?? lease.error ?? '')].slice(0, 200).join('')
      await this.completeEnvCircuitBreak(
        ticketId,
        `测试环境开通连续失败 ${ENV_RETRY_MAX_ATTEMPTS} 次（最近：${lastError}），已停止自动重试；修复后 alflow_acquire_env 手动重试，或 alflow_release_env 释放`,
        circuit.detail ?? '测试环境开通失败（已熔断）',
      )
    }
    if (result.ok && wasBlockedFrom && envCircuitBlocked) {
      await this.moveTicket({
        ticketId,
        to: wasBlockedFrom,
        actor: 'host',
        reason: '测试环境开通成功，解除阻塞并回到原节点',
        hostPolicy: { kind: 'blocked-recovery', bypass: ['blocked_recovery_only'] },
      })
    }
    if (result.ok && wasBlockedFrom && !envCircuitBlocked) {
      await this.store.update((state2) => {
        const current = this.getTicket(state2, ticketId)
        this.pushActivity(state2, {
          ticketId,
          type: 'env',
          actor,
          text: '测试环境就绪；任务仍是 blocked（这次阻塞不是环境熔断造成的），不自动解除。',
        })
        current.updatedAt = this.now()
      })
    }
    if (circuit.broke || (result.ok && wasBlockedFrom)) {
      const fresh = await this.store.snapshot()
      const current = this.getTicket(fresh.state, ticketId)
      ticket = current
      lease = current.env ?? lease
    }
    return { ticket, lease, waiting: false }
  }
  /**
   * #58 B1 复审：环境熔断转 blocked 的设防收口。
   * - 票已 blocked → 不再 moveTicket（already_there），保留原阻塞来源，只补本次 env_failed；
   * - 票已终态 / 归档 → 不转 blocked，但最后一条带日志尾部 / 「已熔断」的 env_failed 仍要写；
   * - moveTicket 因并发状态变化被拒 → 记活动，不抛错，env_failed 照写（保证 scanEnv 一轮巡检不被一张票打断）。
   */
  private async completeEnvCircuitBreak(ticketId: string, reason: string, detail: string): Promise<void> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    const canMove = !!ticket && !ticket.archived && !isFinalStatus(ticket.status) && ticket.status !== 'blocked'
    let moved = false
    if (canMove) {
      try {
        await this.moveTicket({
          ticketId,
          to: 'blocked',
          actor: 'host',
          reason,
          hostPolicy: {
            kind: 'env-circuit-break',
            bypass: ['blocked_recovery_only', 'critical_node_not_completed', 'critical_node_verdict_missing'],
          },
        })
        moved = true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await this.store.update((state2) => {
          const current = this.getTicket(state2, ticketId)
          this.pushActivity(state2, {
            ticketId,
            type: 'env',
            actor: 'host',
            text: `环境熔断后转 blocked 失败（${message.slice(0, 200)}）；已记录最后一条环境失败，请手动处理。`,
          })
          current.updatedAt = this.now()
        })
      }
    }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      if (moved && current.status === 'blocked') current.blockedBy = 'env-circuit-break'
      if (!moved && !canMove && ticket && (ticket.archived || isFinalStatus(ticket.status))) {
        this.pushActivity(state2, {
          ticketId,
          type: 'env',
          actor: 'host',
          text: `环境熔断时任务已${current.archived ? '归档' : `处于终态 ${current.status}`}，未转 blocked；已记录最后一条环境失败。`,
        })
      }
      if (current.env && detail) current.env.error = detail
      this.recordEnvFailed(state2, ticketId, detail || current.env?.error || '测试环境开通失败（已熔断）')
      current.updatedAt = this.now()
    })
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
          ...(lease.preview.basePath ? { basePath: lease.preview.basePath } : {}),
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
    const dbDropFailed = steps.some((s) => !s.ok && s.name.startsWith('删库 '))
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env
      if (l) {
        l.status = 'released'
        l.releasedAt = this.now()
        l.keep = false
        if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
        l.services = undefined
        l.db = dbDropFailed && snapshot.db ? { ...snapshot.db, orphaned: true } : undefined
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
        l.steps = [...(l.steps ?? []), ...steps].slice(-50)
        if (error) l.error = error
      }
      if (current.waitReason === 'waiting_env') current.waitReason = undefined
      current.updatedAt = this.now()
      this.pushActivity(state2, {
        ticketId,
        type: 'env',
        actor,
        text: `释放测试环境${options.reason ? `（${options.reason}）` : ''}${ok ? '' : `：部分资源没拆干净 → ${error ?? ''}`}`,
      })
      if (dbDropFailed && snapshot.db) {
        this.pushActivity(state2, { ticketId, type: 'env', actor, text: `库 ${snapshot.db.name} 没删掉，下次开通会先清理。` })
      }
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
    /** #150 S2：本票远程预览控件是否可渲染（模板声明 staticDir 且产物含 index.html）+ 是否已配对。 */
    remotePreview?: { eligible: boolean; paired: boolean; siteKey?: string }
  }> {
    await this.devices?.load()
    if (this.envRuntime) await this.refreshDevices()
    const { state } = await this.store.snapshot()
    const ticket = input.ticketId ? state.tickets.find((t) => t.id === input.ticketId) : undefined
    const project = state.projects.find((p) => p.id === (input.projectId ?? ticket?.projectId))
    const template = ticket ? this.envTemplateFor(ticket, project) : project?.envTemplate
    const remotePreviewSite = ticket ? this.remotePreviewSite(template) : undefined
    let remotePreview: { eligible: boolean; paired: boolean; siteKey?: string } | undefined
    if (ticket && remotePreviewSite) {
      const auth = await this.remotePreviewAuthInfo()
      const eligible = ticket.worktree?.path
        ? await remotePreviewArtifactExists(resolve(ticket.worktree.path, remotePreviewSite.staticDir))
        : false
      remotePreview = {
        eligible,
        paired: !!(auth.accountId && auth.deviceToken && auth.serverUrl),
        siteKey: remotePreviewSite.siteKey,
      }
    }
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
      ...(remotePreview ? { remotePreview } : {}),
      pool: { from: pool.from, count: pool.count, used: [...used].sort((a, b) => a - b) },
      exclusive,
      devices: this.devices?.list() ?? [],
      leases,
      ...(ticket?.env ? { lease: ticket.env } : {}),
      ...(await this.previewStaleness(ticket, project)),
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
    await this.refreshDevices(undefined, now)
    const { state } = await this.store.snapshot()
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
      try {
        await this.failStuckProvisioning(id)
        out.failed.push(id)
      } catch (error) {
        console.error('[alflow-workbench] provisioning 超时清理失败：', error)
      }
    }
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
    const { state: fresh } = await this.store.snapshot()
    const waiting = fresh.tickets
      .filter((t) => t.env?.status === 'waiting')
      .sort((a, b) => (a.env?.requestedAt ?? 0) - (b.env?.requestedAt ?? 0) || a.number - b.number)
    for (const t of waiting) {
      const request = t.env?.request
      if (!request) continue
      const project = fresh.projects.find((p) => p.id === t.projectId)
      const template = this.envTemplateFor(t, project)
      if (envTemplateNeedsWorktree(template) && !t.worktree) continue
      if (this.blockedResources(fresh, t.id, request).length) continue
      try {
        const r = await this.acquireEnv(t.id, { device: request.device, online: request.online, actor: 'host' })
        if (!r.waiting) out.promoted.push(t.id)
      } catch (error) {
        console.error('[alflow-workbench] 放行排队测试环境失败：', error)
      }
    }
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
    const timeoutMessage = `开通超过 ${Math.round(ENV_PROVISION_TIMEOUT_MS / 60_000)} 分钟没有完成，已判失败并清理。`
    const failureInfo: EnvFailureInfo = { category: 'timeout', step: '开通超时', summary: timeoutMessage }
    const dropFailed = steps.some((s) => !s.ok && s.name.startsWith('删库 '))
    const circuit = { broke: false, detail: undefined as string | undefined }
    await this.store.update((state2) => {
      const current = this.getTicket(state2, ticketId)
      const l = current.env
      if (!l) return
      l.status = 'failed'
      const detail = formatEnvFailureDetail(timeoutMessage, failureInfo)
      l.error = detail
      l.failure = failureInfo
      if (l.services?.length) l.stoppedServices = [...(l.stoppedServices ?? []), ...l.services].slice(-20)
      l.services = undefined
      l.db = dropFailed && lease.db ? { ...lease.db, orphaned: true } : undefined
      l.device = undefined
      l.online = undefined
      l.queue = undefined
      l.steps = [...(l.steps ?? []), ...steps, { at: this.now(), name: '开通超时', ok: false, detail: timeoutMessage }].slice(-50)
      const envGated = stepRequiresEnv(findStep(current.workflowSteps, current.status))
      if (envGated) current.waitReason = 'waiting_env'
      const initiator = l.requestedBy ?? 'host'
      const priorRetry = l.retry
      if (initiator !== 'host') {
        l.retry = { attempts: 0, lastError: detail.slice(0, 1000) }
      } else if (priorRetry?.brokeAt !== undefined) {
        l.retry = { ...priorRetry, lastError: detail.slice(0, 1000) }
        circuit.broke = true
      } else {
        const activeCycle = priorRetry !== undefined && priorRetry.nextRetryAt !== undefined
        const attempts = activeCycle ? priorRetry.attempts + 1 : 0
        if (attempts >= ENV_RETRY_MAX_ATTEMPTS) {
          l.retry = { attempts, brokeAt: this.now(), lastError: detail.slice(0, 1000) }
          circuit.broke = true
        } else {
          const minutes = ENV_RETRY_BACKOFF_MINUTES[attempts] ?? 8
          l.retry = { attempts, nextRetryAt: this.now() + minutes * 60_000, lastError: detail.slice(0, 1000) }
        }
      }
      if (circuit.broke) {
        current.waitReason = undefined
        circuit.detail = formatEnvFailureDetail(timeoutMessage, failureInfo, { suffix: '已熔断，已停止自动重试' })
      }
      current.updatedAt = this.now()
      this.pushActivity(state2, { ticketId, type: 'env', actor: 'host', text: `测试环境开通超时，已判失败：${timeoutMessage}` })
      if (!circuit.broke) this.recordEnvFailed(state2, ticketId, detail)
    })
    if (circuit.broke) {
      const lastError = [...timeoutMessage].slice(0, 200).join('')
      await this.completeEnvCircuitBreak(
        ticketId,
        `测试环境开通连续失败 ${ENV_RETRY_MAX_ATTEMPTS} 次（最近：${lastError}），已停止自动重试；修复后 alflow_acquire_env 手动重试，或 alflow_release_env 释放`,
        circuit.detail ?? '测试环境开通失败（已熔断）',
      )
    }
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
  /** #142：合并 / 回滚 / 撤销要锁住的仓库路径（主仓库 + 关联仓库）。 */
  private async mergeLockRepoPaths(ticketId: string): Promise<string[]> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    const project = state.projects.find((p) => p.id === ticket?.projectId)
    return Array.from(new Set([
      ...(project?.repoPath ? [project.repoPath] : []),
      ...(project?.repositories ?? []).map((repo) => repo.repoPath).filter((path): path is string => !!path),
    ]))
  }
  /**
   * #54 SR-2：任务涉及的仓库里哪些已有合并记录（主仓库看 mergedAt / mergedRev，关联仓库看 repositoryMerges[id]）。
   * 参与仓库口径与 taskRepositories / merge 完全一致：项目已绑定本机路径、且本票已建 worktree 的仓库。
   * worker 在合并节点 verdict=pass 时据此决定：全部已合并 → 只推进；一部分已合并 → 不推进、等 main 补齐；都没合并 → 宿主合并。
   */
  async mergeCoverage(ticketId: string): Promise<{
    allMerged: boolean
    anyMerged: boolean
    repositories: Array<{
      repositoryId: string
      name: string
      primary?: true
      merged: boolean
      mergedRev?: string
      mergedAt?: number
    }>
  }> {
    const { state } = await this.store.snapshot()
    const ticket = this.getTicket(state, ticketId)
    const repositories = this.taskRepositories(state, ticket).map((repo) => {
      if (repo.primary) {
        return {
          repositoryId: repo.id,
          name: repo.name,
          primary: true as const,
          merged: Boolean(ticket.mergedAt),
          ...(ticket.mergedRev ? { mergedRev: ticket.mergedRev } : {}),
          ...(ticket.mergedAt ? { mergedAt: ticket.mergedAt } : {}),
        }
      }
      const record = ticket.repositoryMerges?.[repo.id]
      return {
        repositoryId: repo.id,
        name: repo.name,
        merged: Boolean(record?.mergedRev),
        ...(record?.mergedRev ? { mergedRev: record.mergedRev } : {}),
        ...(record?.mergedAt ? { mergedAt: record.mergedAt } : {}),
      }
    })
    const mergedCount = repositories.filter((repo) => repo.merged).length
    if (repositories.length === 0) {
      const merged = Boolean(ticket.mergedAt)
      return { allMerged: merged, anyMerged: merged, repositories }
    }
    return {
      allMerged: mergedCount === repositories.length,
      anyMerged: mergedCount > 0,
      repositories,
    }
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
        const staleAcceptance = staleRepositoryIds(acceptance.commits, heads, acceptance.commit)
        if (staleAcceptance.length) {
          ticketReasons.unshift(`用户确认的仓库 commit 已过期（${staleAcceptance.join('、')}）；代码有过新提交，必须重新测试并由用户确认。`)
        }
      }
      if (!noPreviewDeclared && acceptance && preview && acceptance.runId !== preview.runId) {
        ticketReasons.unshift('用户确认的预览运行不是当前环境，请重新部署并确认。')
      }
      if (!noPreviewDeclared && acceptance?.artifactHash && preview?.artifactHash && acceptance.artifactHash !== preview.artifactHash) {
        ticketReasons.unshift('当前构建产物与用户确认的产物 hash 不一致。')
      }
      const ft = ticket.functionalTest
      const integrationTestOk = integrationSatisfiesTest({
        ticket,
        children,
        previewCommit: noPreviewDeclared ? (head || undefined) : preview?.commit,
        head: head || undefined,
      })
      if (noPreviewDeclared) {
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
    options: {
      force?: boolean
      mainOverrideReason?: string
      /**
       * #54：宿主在合并节点子代理回写 verdict=pass 后自动合并。只影响活动流的可追溯性
       * （nodeId / round 与文案前缀），不改变任何合并语义：worker 不传 force / mainOverrideReason，
       * 「先 merge_check 严格 ok 再 merge」照旧成立。
       */
      hostAuto?: { nodeId?: string; round?: number }
    } = {},
  ): Promise<MergeResult & { ticket: Ticket; repositories: RepositoryMergeOutcome[]; allMerged: boolean; partial?: true; integration?: { merged: TicketIntegration['merged']; skipped: TicketIntegration['skipped'] } }> {
    const lockTicketNumber = (await this.store.snapshot()).state.tickets.find((t) => t.id === ticketId)?.number
    return this.withMergeLocks(await this.mergeLockRepoPaths(ticketId), { ticketId, ...(lockTicketNumber !== undefined ? { ticketNumber: lockTicketNumber } : {}) }, async () => {
    const mainOverrideReason = normalizeMainOverrideReason('main', options.mainOverrideReason)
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
    if (!check.ok && !options.force && !mainOverrideReason) {
      const warnings = check.repositories.flatMap((entry) => entry.warnings.map((w) => `${entry.name}：${w}`))
      throw new ServiceError(`不能合并：${warnings.join('；')}（确认要带警告合并请传 force=true）`, 422, 'merge_warnings')
    }
    let result!: MergeResult
    let ticket!: Ticket
    const outcomes: RepositoryMergeOutcome[] = []
    await this.store.update(async (state) => {
      const ctx = this.mergeContext(state, ticketId)
      if (ctx.ticket.mergedAt && !mainOverrideReason) {
        throw new ServiceError('任务已经合并过。', 409, 'already_merged')
      }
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
          ...(outcome.alreadyMerged ? { alreadyMerged: true, containedBy: outcome.containedBy } : {}),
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
            ctx.ticket.mergedAt = record.mergedAt
            ctx.ticket.mergedRev = record.mergedRev
          } else {
            ctx.ticket.repositoryMerges ??= {}
            ctx.ticket.repositoryMerges[repo.id] = record
          }
          const override = overrideAudit(mainOverrideReason, check.reasons)
          const hostAuto = options.hostAuto
          const mergePrefix = hostAuto
            ? `宿主合并（${hostAuto.round !== undefined ? `依据第 ${hostAuto.round} 轮 verdict=pass` : 'verdict=pass'}）：`
            : '手工合并：'
          if (outcome.alreadyMerged) {
            const containedBy = outcome.containedBy ?? outcome.mergedCommit ?? ''
            if (repo.primary) {
              ctx.ticket.mergeAlreadyContained = { containedBy, at: this.now() }
            }
            this.pushActivity(state, {
              ticketId,
              type: 'merge',
              actor: 'host',
              text: `${repo.primary ? '' : `仓库 ${repo.name}：`}任务分支已在主干（由 ${containedBy.slice(0, 12)} 带入），本次未产生合并提交`,
              ...(hostAuto?.nodeId ? { nodeId: hostAuto.nodeId } : {}),
              ...(hostAuto?.round !== undefined ? { round: hostAuto.round } : {}),
            })
          } else {
            this.pushActivity(state, {
              ticketId,
              type: 'merge',
              actor: 'host',
              text: `${mergePrefix}${repo.primary ? '' : `仓库 ${repo.name}：`}合并 ${repo.worktree.branch} → ${repo.targetBranch}${outcome.pushed ? ` 并推送 origin/${repo.targetBranch}` : ''}（${outcome.mode}），备份 ${outcome.backupRef}${override ? `；main 授权覆盖：${override.reason}（绕过：${override.bypassed.join('；') || '无'}）` : ''}`,
              ...(hostAuto?.nodeId ? { nodeId: hostAuto.nodeId } : {}),
              ...(hostAuto?.round !== undefined ? { round: hostAuto.round } : {}),
              ...(override ? { mainOverride: override } : {}),
            })
          }
        } else {
          this.pushActivity(state, {
            ticketId,
            type: 'error',
            actor: 'host',
            text: `${repo.primary ? '' : `仓库 ${repo.name}：`}合并中止：${outcome.summary}${outcome.conflictFiles.length ? `；冲突文件：${outcome.conflictFiles.join(', ')}` : ''}`,
          })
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
    })
  }
  /**
   * #54 R2.7：宿主自动合并失败时写一条 error 活动（actor=host，带合并节点与触发轮次）。
   * 只写活动：等待态与收件箱提醒由 worker 的 notifyResultMissing / setWaitReason 负责，
   * 这里不碰票状态，避免和 moveTicket / setWaitReason 的写事务互相覆盖。
   */
  async recordHostMergeFailure(
    ticketId: string,
    input: { nodeId?: string; round?: number; text: string },
  ): Promise<Activity> {
    const body = String(input.text ?? '').trim().slice(0, 2000)
    if (!body) throw new ServiceError('宿主合并失败活动不能为空。')
    let activity!: Activity
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      activity = this.pushActivity(state, {
        ticketId,
        type: 'error',
        actor: 'host',
        text: body,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        ...(input.round !== undefined ? { round: input.round } : {}),
      })
      current.updatedAt = this.now()
    })
    return activity
  }
  /** 回滚到该票最近一次合并的备份 ref。 */
  async mergeAbort(ticketId: string): Promise<{ ticket: Ticket; summary: string; preAbortBackupRef?: string }> {
    const abortTicketNumber = (await this.store.snapshot()).state.tickets.find((t) => t.id === ticketId)?.number
    return this.withMergeLocks(await this.mergeLockRepoPaths(ticketId), { ticketId, ...(abortTicketNumber !== undefined ? { ticketNumber: abortTicketNumber } : {}) }, async () => {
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
    })
  }
  /**
   * 补录手工合并：agent 没走 alflow_merge、直接 git merge 时，把实际合入主干的 commit
   * 记录到票上。校验 commit 在主干上且包含任务分支 tip，防止把别的票的 commit 记到本票。
   * P1-7：repositoryId 指定关联仓库（缺省 primary，主仓库继续写 mergedRev / mergedAt）。
   * #30：子任务拒绝（subtask_merge_via_parent）；父任务还必须包含全部子任务分支（缺一条就拒绝 merge_missing_child_commit）。
   */
  async recordMerge(
    ticketId: string,
    commit: string,
    summary?: string,
    repositoryId = 'primary',
    options: { actor?: string; actorSessionId?: string; nodeId?: string; round?: number } = {},
  ): Promise<Ticket> {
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
        current.repositoryMerges[repoId] = { mergedRev: resolved, mergedAt: at, pushed: true }
      }
      current.updatedAt = at
      this.pushActivity(state2, {
        ticketId,
        type: 'merge',
        // #112 第 5 项：按调用方记账（节点子会话 → agentName + actorSessionId / nodeId / round；main → main）。
        actor: options.actor ?? 'main',
        text: `补录合并记录${repoId === 'primary' ? '' : `（仓库 ${binding!.name}）`}：commit ${resolved.slice(0, 12)}${summary ? `；${summary}` : ''}`,
        ...(options.actorSessionId ? { actorSessionId: options.actorSessionId } : {}),
        ...(options.nodeId ? { nodeId: options.nodeId } : {}),
        ...(options.round !== undefined ? { round: options.round } : {}),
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
      if (previous && !previous.finishedAt && !previous.interruptedAt && !input.force) {
        throw new ServiceError(
          `节点 ${input.nodeId} 已有子代理在跑（${previous.agentName}${previous.sessionId ? `，会话 ${shortSessionId(previous.sessionId)}` : ''}）；要补充要求用 alflow_send_message，确实要重开一轮再传 force=true。`,
          409,
          'node_already_running',
        )
      }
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
      const legacyMode = current as Ticket & { execModeAuto?: boolean }
      if (legacyMode.execModeAuto !== undefined) {
        if (legacyMode.execModeAuto === true) {
          delete current.execMode
          delete current.execObjective
          delete current.modeApplied
        }
        delete legacyMode.execModeAuto
      }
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
      const orchestratorSessionId = !current.sessionId
        && input.orchestratorSessionId
        && (() => {
          const binding = this.sessionRoundBindingInState(state, input.orchestratorSessionId)
          return !binding
        })()
        ? input.orchestratorSessionId
        : undefined
      if (orchestratorSessionId) current.sessionId = orchestratorSessionId
      current.nodeSessions ??= {}
      current.waitReason = undefined
      if (current.autoAdvance?.toNodeId === input.nodeId) delete current.autoAdvance
      const prev = current.nodeSessions[input.nodeId]
      if (prev) {
        if (reuseUnboundRound) {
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
      const project = state.projects.find((p) => p.id === current.projectId)
      const upstream = Object.entries(current.nodeSessions)
        .filter(([id, ref]) => id !== input.nodeId && ref.finishedAt && ref.sessionId && !ref.supersededAt)
        .map(([id, ref]) => ({ nodeId: id, summary: ref.summary ?? '' }))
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
          aiIntervention: normalizeAiIntervention(state.settings?.aiIntervention),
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
      const noPreviewDeclared = envTemplateIsNoPreview(envTemplate)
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
    if (this.envRuntime) {
      const { state } = await this.store.snapshot()
      const project = state.projects.find((p) => p.id === ticket.projectId)
      const envTemplate = this.envTemplateFor(ticket, project)
      const targetStep = ticket.workflowSteps.find((s) => stepIdOf(s) === input.nodeId)
      const noPreviewDeclared = envTemplateIsNoPreview(envTemplate)
      const canAutoAcquire =
        !!envTemplate && (!envTemplateNeedsWorktree(envTemplate) || !!ticket.worktree)
      const envRetry = ticket.env?.retry
      const autoEnvBlocked = envRetry?.brokeAt !== undefined
        || (envRetry?.nextRetryAt !== undefined && envRetry.nextRetryAt > this.now())
      if (canAutoAcquire && !autoEnvBlocked && targetStep?.requiresPreview === true && noPreviewDeclared) {
        if (ticket.env?.status === 'active') {
          launch = {
            ...launch,
            prompt: `${launch.prompt}\n\n# 无验收预览（任务级声明）\n\n本票声明无验收预览，请做替代验证并用 evidence.kind=alternative 回写（alflow_record_node_result）。`,
          }
        }
      } else if (canAutoAcquire && !autoEnvBlocked && targetStep?.requiresPreview === true) {
        const failureTail =
          "用 alflow_env_status 查看原因；没有当前 HEAD 的验收预览时，只能在真实跑过替代验证后用 alflow_record_node_result(evidence.kind='alternative') 回写并写明依据。"
        try {
          const preview = await this.deployPreview(ticket.id, { actor: 'host' })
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
      } else if (canAutoAcquire && !autoEnvBlocked && !noPreviewDeclared && targetStep?.requiresEnv === true
        && (!ticket.env || ticket.env.status === 'released' || ticket.env.status === 'failed')) {
        void this.acquireEnv(ticket.id, { actor: 'host' }).catch((error) =>
          console.error('[alflow-workbench] 测试环境自动分配失败：', error instanceof Error ? error.message : error),
        )
      }
    }
    if (isMergeStep(ticket.workflowSteps.find((s) => stepIdOf(s) === input.nodeId))) {
      launch = { ...launch, prompt: `${launch.prompt}\n\n${MERGE_NODE_HOST_ENVELOPE}` }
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
        ref.sessionId = ''
        ref.bindPending = true
        current.updatedAt = this.now()
        ticket = current
        return
      }
      ref.sessionId = childSessionId
      delete ref.bindPending
      delete current.waitReason
      current.executionState = 'running'
      resolveBindingInbox(state, ticketId, nodeId, ref.round)
      resolveDispatchFailureInbox(state, ticketId, nodeId)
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
   * #40 F0 / #112：record_* 被拒留证（host comment）。#112 把 #40 的 record_actor_unbound 留证泛化到任意
   * 拒绝码（当前 record_deploy_node_forbidden）：不改权限模型与错误码，只把「谁被拒、为何被拒」写进活动流。
   * 只记 id 前 8 位；同票 / 同节点 / 同轮次 / 同文案只记一次。
   */
  async recordCallerDenial(
    ticketId: string,
    nodeId: string,
    input: {
      code: string
      round?: number
      callerPrefix: string
      callerSource: string
      boundPrefix: string
      hasBound: boolean
      boundPending: boolean
      ticketStatus?: string
      /** record_deploy_node_forbidden 的拒绝原因（一句话，以「。」结尾）；缺省用通用文案。 */
      detail?: string
    },
  ): Promise<{ activity?: Activity; deduped: boolean }> {
    const head = `回写被拒（${input.code}）：调用方会话 ${input.callerPrefix}（解析来源 ${input.callerSource}）`
    const text = input.code === 'record_actor_unbound'
      ? `${head}不是节点「${nodeId}」第 ${input.round ?? '?'} 轮绑定的会话 ` +
        (input.hasBound
          ? `${input.boundPrefix}（${input.boundPending ? 'bindPending' : '已绑定'}）。权限模型不变，仅留证。`
          : '（本轮尚未绑定会话）。权限模型不变，仅留证。')
      : `${head}${input.detail ?? `绑定节点「${nodeId}」不能写上线记录；票当前在「${input.ticketStatus ?? '?'}」。`}权限模型不变，仅留证。`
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

  /** #40 F0：record_actor_unbound 留证（文案逐字不变）；泛化入口见 recordCallerDenial。 */
  async recordUnboundDenial(
    ticketId: string,
    nodeId: string,
    input: { round?: number; callerPrefix: string; callerSource: string; boundPrefix: string; hasBound: boolean; boundPending: boolean },
  ): Promise<{ activity?: Activity; deduped: boolean }> {
    return this.recordCallerDenial(ticketId, nodeId, { ...input, code: 'record_actor_unbound' })
  }

  /**
   * #148 F5：record_* 工具的所有拒绝码留证（#40 F0 只覆盖了 record_actor_unbound）。
   * 活动流 host 评论含错误码、调用方会话前 8 位与解析来源、目标轮次、本轮绑定 id 前 8 位；
   * 同轮同（code, 调用方前缀）只记一次。record_ticket_mismatch 不经过这里（绑定关系本身没错）。
   */
  async recordToolDenial(
    ticketId: string,
    nodeId: string,
    input: {
      code: string
      callerPrefix: string
      callerSource: string
      round?: number
      targetRound?: number
      boundPrefix?: string
      hasBound?: boolean
      boundPending?: boolean
      tool?: string
    },
  ): Promise<{ activity?: Activity; deduped: boolean }> {
    const round = input.round
    const bound = input.hasBound === true
    const text = input.code === 'record_actor_unbound'
      ? `回写被拒（record_actor_unbound）：调用方会话 ${input.callerPrefix}（解析来源 ${input.callerSource}）` +
        `不是节点「${nodeId}」第 ${round ?? '?'} 轮绑定的会话 ` +
        (bound
          ? `${input.boundPrefix ?? '无'}（${input.boundPending ? 'bindPending' : '已绑定'}）。权限模型不变，仅留证。`
          : '（本轮尚未绑定会话）。权限模型不变，仅留证。')
      : `回写被拒（${input.code}）：调用方会话 ${input.callerPrefix}（解析来源 ${input.callerSource}）` +
        `在节点「${nodeId}」第 ${round ?? '?'} 轮被拒` +
        (input.targetRound !== undefined && input.targetRound !== round ? `（目标轮次 ${input.targetRound}）` : '') +
        `；本轮绑定会话 ${input.boundPrefix ?? '无'}` +
        `（${input.boundPending ? 'bindPending' : bound ? '已绑定' : '本轮尚未绑定会话'}）。` +
        `${input.tool ? `工具 ${input.tool}。` : ''}权限模型不变，仅留证。`
    let activity: Activity | undefined
    let deduped = false
    await this.store.update((state) => {
      const current = this.getTicket(state, ticketId)
      const exists = state.activities.some((a) =>
        a.ticketId === ticketId
        && a.type === 'comment'
        && a.actor === 'host'
        && a.nodeId === nodeId
        && (round === undefined || a.round === round)
        && a.text.includes(`回写被拒（${input.code}）`)
        && a.text.includes(`调用方会话 ${input.callerPrefix}（`))
      if (exists) {
        deduped = true
        return
      }
      activity = this.pushActivity(state, {
        ticketId,
        type: 'comment',
        from: nodeId,
        actor: 'host',
        ...(round !== undefined ? { round } : {}),
        nodeId,
        text,
      })
      current.updatedAt = this.now()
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
   * 正向归属判定（同步、不抛错）：调用方是该项目某张未归档票的 owner（sessionId / sessionAliases），
   * 或创建过该项目未归档票的会话（creatorSessionId，仅项目级入口兜底）。
   */
  private callerBelongsToProjectInState(state: Store, projectId: string, actorSessionId: string | undefined): boolean {
    if (!actorSessionId) return false
    return state.tickets.some((t) =>
      !t.archived
      && t.projectId === projectId
      && this.isTicketOwnerForActor(t, actorSessionId),
    )
  }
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
   * #78 / #142：secrets 的项目归属判定——调用方必须是目标项目某张未归档票的 owner（项目级配置
   * 不再依赖某个会话的 main 身份；面板 / 宿主用户确认路径由宿主层校验）。归档项目 / 归档票排除。
   */
  private assertSecretCallerInState(state: Store, projectId: string, actorSessionId: string): string {
    const project = state.projects.find((p) => p.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    if (project.archived) throw new ServiceError('项目已归档，不能操作项目 secrets。', 422, 'project_archived')
    return this.callerOriginInState(state, projectId, actorSessionId, 'secret')
  }
  /**
   * 调用方归属（同步版，在 store.update 内使用）：认两类会话——
   * ① 目标项目某张未归档票的 owner（ticket.sessionId / sessionAliases）；
   * ② 创建过目标项目未归档票的会话（ticket.creatorSessionId，仅项目级入口，不含 ticket / secret scope）。
   * 返回活动里用的来源说明；不满足抛 403，调用方在事务里抛错 = 不写任何东西。
   */
  private callerOriginInState(
    state: Store,
    projectId: string,
    actorSessionId: string,
    scope: CallerScope,
  ): string {
    const project = state.projects.find((p) => p.id === projectId)
    const registryWorkspace = this.workspaceIdForSession(actorSessionId)
    // #163 §4.4：自动化身份先判，一律 403 automation_scope_denied——不得落到「票 owner 会话」分支。
    if (automationSessionFor(state, actorSessionId)) {
      throw new ServiceError('项目自动化会话不能执行此操作。', 403, 'automation_scope_denied')
    }
    // #161 安全审查 SB-1：项目有真实 workspaceId 时，DSH workspace registry 是硬边界——
    // 跨工作区的票 owner / 项目创建者不能覆盖 registry 的结论（拒绝且不写任何东西）。
    // 无 workspaceId 的兜底项目（project:<id>）没有可比较的工作区归属，按项目创建者 / 票 owner 关联授权。
    if (project && !project.archived && project.workspaceId && registryWorkspace && registryWorkspace !== projectScope(project)) {
      throw new ServiceError(
        '调用会话属于其它工作区，不能访问 / 修改这个项目的配置；本次未做任何修改。',
        403,
        CALLER_CODES[scope].mismatch,
      )
    }
    const bound = state.tickets.find((t) => !t.archived && t.projectId === projectId && this.isTicketOwnerForActor(t, actorSessionId))
    if (bound) return `票 #${bound.number} 的 owner 会话 ${shortSessionId(actorSessionId)}`
    if (project && !project.archived && project.creatorSessionId === actorSessionId) {
      return `项目创建会话 ${shortSessionId(actorSessionId)}`
    }
    // #161：工作区会话（registry 归属同一工作区，dutybot / 面板会话常见）可按本工作区授权配置本项目；
    // 跨工作区的会话在这里仍然拒绝。resolver 由宿主注入（工具 / 面板共用同一份 DSH workspace registry）。
    if (project && !project.archived && registryWorkspace === projectScope(project)) {
      return `工作区会话 ${shortSessionId(actorSessionId)}`
    }
    throw new ServiceError(CALLER_MISMATCH_MESSAGE, 403, CALLER_CODES[scope].mismatch)
  }
  /** #161：宿主注入的「会话 → DSH 工作区」解析器（同步读取 workspace registry；未注入时返回 undefined）。 */
  private sessionWorkspaceResolver: ((sessionId: string) => string | undefined) | undefined
  setSessionWorkspaceResolver(resolver: ((sessionId: string) => string | undefined) | undefined): void {
    this.sessionWorkspaceResolver = resolver
  }
  private workspaceIdForSession(actorSessionId: string): string | undefined {
    try {
      const resolved = this.sessionWorkspaceResolver?.(actorSessionId)
      return typeof resolved === 'string' && resolved.trim() ? resolved.trim() : undefined
    } catch {
      return undefined
    }
  }
  /**
   * #161 安全审查 SB-1 / 代码审查 r4：模板 / 环境 / 自动化作用域授权的唯一收口（零写入、纯读取 state）。
   *
   * - 目标作用域是真实工作区：DSH workspace registry 能解析出调用会话工作区时它就是硬边界——
   *   一致才放行（同工作区任意 AlFlow 会话可管理本工作区模板 / 环境），不一致一律拒绝，
   *   票 owner / 项目创建者不能覆盖；只有 registry 解析不出时才回退到同作用域内的项目 / 票关联佐证。
   * - 目标作用域是 `project:<projectId>` 兜底（项目没有 workspaceId，PRD D2）：没有可比较的工作区归属，
   *   要求调用会话是该项目的创建者 / 名下未归档票 owner / creator（关联）；其它工作区 / 其它项目会话拒绝。
   */
  assertCallerInScope(
    state: Store,
    actorSessionId: string,
    scope: string,
    code: string = CALLER_CODES.workflow.mismatch,
  ): string {
    const registryWorkspace = this.workspaceIdForSession(actorSessionId)
    const associatedInScope = (): boolean => state.projects.some((project) => (
      !project.archived
      && projectScope(project) === scope
      && this.callerAssociatedWithProject(state, actorSessionId, project.id)
    ))
    if (scope.startsWith(PROJECT_SCOPE_PREFIX)) {
      if (!associatedInScope()) {
        throw new ServiceError(
          '调用会话不属于这个项目作用域，不能访问 / 修改这里的模板或环境配置；本次未做任何修改。',
          403,
          code,
        )
      }
      return `项目关联会话 ${shortSessionId(actorSessionId)}`
    }
    if (registryWorkspace) {
      if (registryWorkspace !== scope) {
        throw new ServiceError(
          '调用会话属于其它工作区，不能访问 / 修改这个作用域的模板或环境配置；本次未做任何修改。',
          403,
          code,
        )
      }
      return `工作区会话 ${shortSessionId(actorSessionId)}`
    }
    if (!associatedInScope()) {
      throw new ServiceError(
        '调用会话不属于这个工作区 / 项目，不能访问 / 修改这里的模板或环境配置；本次未做任何修改。',
        403,
        code,
      )
    }
    return `关联会话 ${shortSessionId(actorSessionId)}`
  }
  /**
   * #161 安全审查 SB-1：建票入口授权（`alflow_create_ticket` / `createTicketGuidance` / `createTicket` /
   * 宿主 `ticket.create` 共用；创建即成为票 owner，因此必须先确认调用会话可作用于目标项目）。
   *
   * - 项目有真实 workspaceId：registry 能解析时必须与项目作用域一致（同工作区跨项目允许）；
   *   registry 解析不出时用项目创建者 / 名下未归档票 owner / creator 关联佐证；都没有 → 拒绝且不建票。
   * - 项目无 workspaceId（`project:<id>` 兜底）：会话有 registry 归属时要求与项目关联（不能让别的工作区会话
   *   借建票给自己造出关联）；双方都无 registry 归属时保留 #142 既有语义——任意已识别会话都可建票并成为 owner。
   */
  assertTicketCreatorInScope(state: Store, actorSessionId: string, project: Project): void {
    const scope = projectScope(project)
    const registryWorkspace = this.workspaceIdForSession(actorSessionId)
    const fail = (): ServiceError => new ServiceError(
      '调用会话不属于这个项目的工作区，不能在这里建票；请在项目所属工作区的会话里操作。本次未创建任务。',
      403,
      'ticket_caller_project_mismatch',
    )
    const associated = (): boolean => this.callerAssociatedWithProject(state, actorSessionId, project.id)
    if (!scope.startsWith(PROJECT_SCOPE_PREFIX)) {
      if (registryWorkspace) {
        if (registryWorkspace !== scope) throw fail()
        return
      }
      if (!associated()) throw fail()
      return
    }
    if (!registryWorkspace) return
    if (!associated()) throw fail()
  }
  /** 模板导入是全局资产、没有目标项目：调用方至少得是某张未归档票的 owner 或创建者。 */
  private orchestratorOriginInState(state: Store, actorSessionId: string): string {
    // #163 §4.4：模板导入是全局操作，自动化会话同样不得借「票 owner」分支放行。
    if (automationSessionFor(state, actorSessionId)) {
      throw new ServiceError('项目自动化会话不能执行此操作。', 403, 'automation_scope_denied')
    }
    const bound = state.tickets.find((t) => {
      if (t.archived || !this.isTicketOwnerForActor(t, actorSessionId)) return false
      const owner = state.projects.find((p) => p.id === t.projectId)
      return !owner?.archived
    })
    if (bound) return `票 #${bound.number} 的 owner 会话 ${shortSessionId(actorSessionId)}`
    const created = state.projects.find((p) => !p.archived && p.creatorSessionId === actorSessionId)
    if (created) return `项目「${created.name}」创建会话 ${shortSessionId(actorSessionId)}`
    throw new ServiceError('只有绑定了任务的 owner 会话或项目创建会话可以导入流程模板。', 403, IMPORT_CALLER_CODES.mismatch)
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
  /**
   * #161：调用会话是否与该项目关联（项目创建会话 / 该项目未归档票的 owner、创建者或别名）。
   * projectId 只能用来消歧，绝不能凭入参就越权读写其它工作区的模板 —— 工具层用它兜底授权。
   */
  callerAssociatedWithProject(state: Store, actorSessionId: string, projectId: string): boolean {
    const project = state.projects.find((p) => p.id === projectId)
    if (!project || project.archived) return false
    // #161 安全审查 SB-1：真实工作区项目上 registry 是硬边界——跨工作区会话即使拥有该项目票也不算关联。
    if (project.workspaceId) {
      const registryWorkspace = this.workspaceIdForSession(actorSessionId)
      if (registryWorkspace && registryWorkspace !== projectScope(project)) return false
    }
    if (project.creatorSessionId === actorSessionId) return true
    return state.tickets.some((t) => (
      !t.archived
      && t.projectId === projectId
      && (this.isTicketOwnerForActor(t, actorSessionId) || t.creatorSessionId === actorSessionId)
    ))
  }
  /**
   * #161：调用会话关联的全部模板作用域（未归档项目创建者 + 名下未归档票所在项目的作用域）。
   * 真实工作区会话通常只关联一个作用域；关联多个且没有 workspace registry 时会话层写工具必须用 projectId 消歧。
   */
  callerAssociatedScopes(state: Store, actorSessionId: string): string[] {
    const scopes = new Set<string>()
    for (const project of state.projects) {
      if (project.archived) continue
      if (this.callerAssociatedWithProject(state, actorSessionId, project.id)) scopes.add(projectScope(project))
    }
    return [...scopes]
  }
  /** 工具层项目级入口（alflow_list_automations / 项目配置等）：按项目校验调用方是该项目某张票的 owner。 */
  async assertProjectCaller(
    projectId: string,
    actorSessionId: string | undefined,
    scope: CallerScope,
    registryWorkspaceId?: string,
  ): Promise<string> {
    this.assertCallerIdentified(actorSessionId, scope)
    await this.assertActorRoundActive(actorSessionId)
    const { state } = await this.store.snapshot()
    const project = state.projects.find((p) => p.id === projectId)
    if (!project) throw new ServiceError('项目不存在。', 404, 'project_not_found')
    const registryWorkspace = registryWorkspaceId ?? this.workspaceIdForSession(actorSessionId!)
    // #161 安全审查 SB-1：registry 能解析且与项目（真实）工作区不一致 → 硬拒绝，不再落到票 owner /
    // 项目创建者关联。无 workspaceId 的兜底项目没有可比较的工作区归属，走下面的关联判定。
    if (project.workspaceId && registryWorkspace && registryWorkspace !== projectScope(project)) {
      throw new ServiceError(
        '调用会话属于其它工作区，不能访问 / 修改这个项目的配置；本次未做任何修改。',
        403,
        CALLER_CODES[scope].mismatch,
      )
    }
    // #161：调用会话的 DSH 工作区与本项目作用域一致 → 按本工作区授权（dutybot / 工作区会话不需要先拥有票）。
    if (registryWorkspace && !project.archived && projectScope(project) === registryWorkspace) {
      return `工作区会话 ${shortSessionId(actorSessionId!)}`
    }
    return this.callerOriginInState(state, projectId, actorSessionId!, scope)
  }
  /**
   * #142：票级写工具的统一归属校验（只读，不写任何东西）。
   *
   * 调用方必须是该票的 owner（ticket.sessionId 或 sessionAliases 别名）。
   * 解析不出调用会话 → ticket_caller_unidentified；票不存在 → ticket_not_found；
   * 不是 owner → ticket_not_owner（其它会话对票只读，可调用 alflow_reply_ticket 发消息）。
   *
   * 豁免：合并三件套的「本票合并节点未取代子会话」与节点子会话（allowProjectNode，交各入口按节点 / 轮次再校验）。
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
    if (options.allowProjectNode) {
      const binding = this.sessionRoundBindingInState(state, actorSessionId)
      if (binding) {
        const boundTicket = state.tickets.find((item) => item.id === binding.ticketId)
        if (boundTicket && boundTicket.projectId === ticket.projectId && !boundTicket.archived) {
          return { ticket, origin: `节点子会话 ${shortSessionId(actorSessionId!)}` }
        }
      }
    }
    if (this.isTicketOwnerForActor(ticket, actorSessionId)) {
      return { ticket, origin: `票 #${ticket.number} 的 owner 会话 ${shortSessionId(actorSessionId!)}` }
    }
    throw new ServiceError(TICKET_NOT_OWNER_MESSAGE, 403, TICKET_NOT_OWNER_CODE)
  }
  /** 票级只读 / 建票类入口（任意已识别会话可调用）：只校验票存在，不要求 owner。 */
  async readTicketCaller(ticketId: string, actorSessionId: string | undefined, scope: CallerScope = 'ticket'): Promise<Ticket> {
    this.assertCallerIdentified(actorSessionId, scope)
    const { state } = await this.store.snapshot()
    return this.getTicket(state, ticketId)
  }
  /**
   * 结果回写 / worktree 提交入口的分类判定（保留既有 record_* / commit_* 身份码）。
   * - 'target'：调用方是这张票的 owner（含别名），或绑定在票所属项目的节点子会话；
   * - 'other-project'：调用方绑在别的项目的节点轮次上，或只拥有别的项目的票；
   * - 'unrelated'：未绑定、也不拥有票的会话。
   */
  async ticketCallerAssociation(ticketId: string, actorSessionId: string): Promise<'target' | 'other-project' | 'unrelated'> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    if (!ticket) return 'unrelated'
    if (this.isTicketOwnerForActor(ticket, actorSessionId)) return 'target'
    const binding = this.sessionRoundBindingInState(state, actorSessionId)
    if (binding && binding.ticketId === ticket.id) return 'target'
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
    await this.assertActorRoundActive(input.actorSessionId)
    if (input.concludeMerge) {
      const actorLabel = (await this.sessionRoundBinding(input.actorSessionId))?.agentName || actor
      let concluded: Awaited<ReturnType<typeof this.concludeIntegrationMerge>>
      try {
        concluded = await this.concludeIntegrationMerge(ticketId, input.message, input.repositoryId?.trim() || undefined)
      } catch (error) {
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
    await this.reconcileMessages().catch((error) =>
      console.warn(`[alflow-workbench] 提交后验收 gate 对账失败：#${ticket.number}：${error instanceof Error ? error.message : String(error)}`),
    )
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
    /** #155：blocked 回写后把票置 blocked 的 moveTicket 失败原因（结果已写入，票仍未置 blocked）；不能静默吞掉。 */
    blockedTransitionError?: { code?: string; message: string }
  }> {
    if (!envelope.summary?.trim()) throw new ServiceError('结果摘要不能为空。')
    // #155：blocked 四要素报告（提供了就必须合法；合法时把票置 blocked 并写用户收件箱）。
    let blockedReportForResult: BlockedReport | undefined
    if (envelope.blockedReport !== undefined) {
      const parsed = normalizeBlockedReportInput(envelope.blockedReport)
      if (!parsed.ok) throw new ServiceError(parsed.message, 422, parsed.code)
      blockedReportForResult = parsed.report
    }
    if (envelope.questionIntervention !== undefined) {
      const classificationError = invalidClassificationReason(envelope.questionIntervention)
      if (classificationError) throw new ServiceError(classificationError, 422, 'invalid_ai_decision_classification')
    }
    // #70 N1：指纹证据 override 只给 main（node 回写带 overrideReason → main_override_forbidden）。
    const mainOverrideReason = normalizeMainOverrideReason(options.source === 'node' ? 'node' : 'main', options.mainOverrideReason)
    const smokeOverrideBypassed: string[] = []
    const allowSmokeOverride = (code: string): boolean => {
      if (!mainOverrideReason) return false
      smokeOverrideBypassed.push(code)
      return true
    }
    await this.assertActorRoundActive(options.actorSessionId)
    if ((options.source ?? 'main') === 'main') {
      const { state: before } = await this.store.snapshot()
      const beforeTicket = before.tickets.find((item) => item.id === envelope.ticketId)
      const beforeRef = beforeTicket?.nodeSessions?.[envelope.nodeId]
      const matchedBefore = !!beforeRef && !!beforeRef.supersededAt
        && (envelope.round === undefined || beforeRef.round === envelope.round)
        && (envelope.sessionId === undefined || beforeRef.sessionId === envelope.sessionId)
      if (matchedBefore) {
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
    const onBehalfOf = envelope.onBehalfOf ?? options.onBehalfOf
    const attestation = (envelope.attestation ?? options.attestation ?? '').trim()
    if (onBehalfOf && !attestation) {
      throw new ServiceError('代签必须附 attestation（≥20 字，说明依据）。', 422, 'attestation_required')
    }
    if (attestation && [...attestation].length < 20) {
      throw new ServiceError(`attestation 至少 20 字（当前 ${[...attestation].length} 字）：说明代签依据，例如子代理未绑定、依据其最终回复 / 报告文件。`, 422, 'attestation_too_short')
    }
    const attesting = !!onBehalfOf && !!attestation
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
        let repoHeads = await this.repositoryHeads(current)
        if (!repoHeads && current.worktree) {
          const primary = await runGit(project.repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${current.worktree.branch}`]).catch(() => undefined)
          if (primary) repoHeads = { primary }
        }
        const head = repoHeads?.primary
        const previewCurrent = !!preview && !!repoHeads
          && staleRepositoryIds(preview.commits, repoHeads, preview.commit).length === 0
        if (!preview || !head || !previewCurrent) {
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
      if (isDeployStep(step)) {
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
        assertValidDeployRev(deployRev)
        const trunk = mainBranchOf(project)
        const onMain = await checkCommitOnMain({ repoPath: project.repoPath, commit: deployRev, mainBranch: trunk, fetchRemote: true })
        if (!onMain.ok) {
          throw new ServiceError(`部署提交不在主干上，不能标记部署通过：${onMain.reason}`, 422, 'deploy_not_on_main')
        }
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
      const targetsOtherRound = envelope.round !== undefined || envelope.sessionId !== undefined
      const identityMismatch = options.actorSessionId
        ? historical || ref !== latest || ref.sessionId !== options.actorSessionId
        : targetsOtherRound
      if (options.source === 'node' && identityMismatch) {
        throw new ServiceError('绑定会话只能回写自己绑定的那一轮（已归档的轮次不允许改写）。', 409, 'record_round_mismatch')
      }
      const step = current.workflowSteps.find((s) => stepIdOf(s) === envelope.nodeId)
      const attested = attesting && options.source === 'main' && onBehalfOf!.round === ref.round
      if (step?.independent && options.source !== 'fallback') {
        if (attested) {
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
      const declaredOutputs = normalizeResultOutputs(envelope.outputs)
      if (declaredOutputs) ref.outputs = declaredOutputs
      else delete ref.outputs
      if (isDeployStep(step) && envelope.status === 'completed' && envelope.verdict !== 'fail') {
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
        resolveRoundInbox(state, current.id, envelope.nodeId, ref.round)
      }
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
      if (!historical && options.rateLimit && envelope.status === 'failed') {
        rateLimitOutcome = this.noteRateLimitStrikeInState(state, current, envelope.nodeId, this.now(), envelope.summary)
        ref.rateLimitedAt = this.now()
      } else if (!historical && current.rateLimit?.nodeId === envelope.nodeId) {
        if (ref.rateLimitedAt === undefined || envelope.status === 'completed') {
          delete current.rateLimit
          delete ref.rateLimitedAt
        }
      }
      ticket = current
    })
    if (verifiedDeploySha && verifiedDeployRev && !skipped && !historical) {
      const { state: afterResult } = await this.store.snapshot()
      const fresh = this.getTicket(afterResult, envelope.ticketId)
      const deployProject = afterResult.projects.find((p) => p.id === fresh.projectId)
      if (deployProject?.repoPath && isDeployStep(findStep(fresh.workflowSteps, envelope.nodeId))) {
        await this.appendReleaseDeployRecord(fresh, deployProject, verifiedDeployRev, verifiedDeploySha)
      }
    }
    // #155：子代理以 blocked 回写结果 + 结构化四要素报告 → 把票置 blocked（blockedFrom = 当前节点）；
    // 状态变成 blocked 后，recordResult 后续的 decision/advance 分支自然跳过。
    let blockedTransitionError: { code?: string; message: string } | undefined
    if (!skipped && !historical && envelope.status === 'blocked' && blockedReportForResult && ticket.status === envelope.nodeId) {
      try {
        const moved = await this.moveTicket({
          ticketId: ticket.id,
          to: 'blocked',
          actor: 'host',
          reason: `子代理回报阻塞：${clampInterventionText(blockedReportForResult.where, 200)}`,
          allowOpenRound: true,
          blockedReport: blockedReportForResult,
        })
        ticket = moved.ticket
        suggestedNext = { forward: [], backward: [] }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : undefined
        // 审查 B2：结果已写回、票却没置 blocked —— 必须把失败原因反馈给调用方，不能只 console.warn。
        blockedTransitionError = { ...(code ? { code } : {}), message }
        console.warn(
          `[alflow-workbench] blocked 上报落票失败：#${ticket.number} ${envelope.nodeId}：${message}`,
        )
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
      if (step?.gate !== true && !isMergeStep(step)) {
        try {
          const moved = await this.moveTicket({
            ticketId: ticket.id,
            to: next,
            actor: 'host',
            reason: '非 gate 节点 pass，自动流转到下一节点，等待宿主派发',
            transitionKey: `advance:${ticket.id}:${envelope.nodeId}:${next}:${envelope.round ?? ticket.nodeSessions?.[envelope.nodeId]?.round ?? 0}:${envelope.verdict}`,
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
          const destinationRisk = step && isMergeStep(step)
            ? undefined
            : targetStep && !isHumanWorkflowGate(current, targetStep)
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
          const questionsAsk = !envelope.verdict && envelope.status === 'blocked' && (envelope.questions?.length ?? 0) > 0
          let decisionKindForQuestions: DecisionKind | undefined
          let decisionReason = envelope.verdict
            ? '当前轮已有结论，但下一步不唯一，需要编排决定'
            : questionsAsk
              ? '子代理提出问题，等待用户回复'
              : `当前轮结果为 ${envelope.status}，需要编排决定下一步`
          if (questionsAsk) {
            // #155：节点 questions 按全局档位判定；自决时不生成「等用户回复」的用户决策，改 orchestration 决策并写审计。
            const tier = normalizeAiIntervention(state.settings?.aiIntervention)
            const verdict = judgeAiIntervention(tier, envelope.questionIntervention)
            if (verdict.action === 'self_decide') {
              this.pushAiDecision(state, current, {
                source: 'questions',
                request: (envelope.questions ?? []).join('\n'),
                tier,
                basis: verdict.basis,
                ...(envelope.questionIntervention?.decision !== undefined ? { decision: envelope.questionIntervention.decision } : {}),
                ...(envelope.questionIntervention?.rationale !== undefined ? { rationale: envelope.questionIntervention.rationale } : {}),
                nodeId: envelope.nodeId,
                round: ref.round,
              })
              decisionKindForQuestions = 'orchestration'
              decisionReason = '子代理提出问题；按 AI 介入频率档位由 AI 自决，不等待用户回复'
            }
          }
          pushWorkObligation(state, {
            ticket: current,
            kind: 'decision',
            nodeId: envelope.nodeId,
            dedupeKey: `decision:${current.id}:${envelope.nodeId}:${resultKey}:${envelope.verdict ?? envelope.status}`,
            reason: decisionReason,
            ...(decisionKindForQuestions ? { decisionKind: decisionKindForQuestions } : {}),
            now: this.now(),
          })
        }
      })
    }
    return {
      ticket, suggestedNext,
      ...(skipped ? { skipped: true } : {}),
      ...(resultSource ? { resultSource } : {}),
      ...(blockedTransitionError ? { blockedTransitionError } : {}),
    }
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
      const ticketNumber = (await this.store.snapshot()).state.tickets.find((t) => t.id === ticketId)?.number
      return await this.withMergeLocks(await this.mergeLockRepoPaths(ticketId), { ticketId, ...(ticketNumber !== undefined ? { ticketNumber } : {}) }, () =>
        this.revertMergedCommitUnlocked(ticketId, reason, actor))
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
    if (ticket.mergeAlreadyContained) {
      throw new ServiceError(
        `这张票的 mergedRev（${ticket.mergeAlreadyContained.containedBy.slice(0, 12)}）只是带入任务分支的合并提交，本次没有本票自己的合并提交，无需撤销。`,
        409,
        'nothing_to_revert',
      )
    }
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
   * #148 F2：worker 执行 `recover:*:stopped|bind` 前的二次校验（settlement watcher 补扫 / worker 共用同一套 outcome 判定）。
   * - 当前轮已结算（finishedAt）→ alreadySettled=true，worker 直接关闭工作项（closedReason=settled），不派发；
   * - 未结算但会话事件里有可解析的 ALFLOW_RESULT 块 → 走与 settlement 同款兜底回写（source=fallback）；
   * - 其余情况 settled=false，由调用方维持既有 recover 路由。
   * 只在 worker 即将执行 recover 时调用（读一次会话事件），不在每 tick 读。
   */
  async settleRoundFromSessionIfPossible(
    ticketId: string,
    nodeId: string,
    options: {
      readSession?: (sessionId: string) => Promise<{ events?: RoundEvent[] } | undefined>
      events?: RoundEvent[]
    } = {},
  ): Promise<{
    settled: boolean
    alreadySettled: boolean
    round?: number
    status?: 'completed' | 'failed'
    verdict?: 'pass' | 'fail'
    reason?: 'no_round' | 'superseded' | 'interrupted' | 'unbound' | 'no_events' | 'no_block' | 'not_auto_settleable' | 'runtime_interrupted'
  }> {
    const { state } = await this.store.snapshot()
    const ticket = state.tickets.find((t) => t.id === ticketId)
    const ref = ticket?.nodeSessions?.[nodeId]
    if (!ticket || !ref) return { settled: false, alreadySettled: false, reason: 'no_round' }
    if (ref.finishedAt) return { settled: false, alreadySettled: true, round: ref.round }
    if (ref.supersededAt) return { settled: false, alreadySettled: false, round: ref.round, reason: 'superseded' }
    if (ref.interruptedAt) return { settled: false, alreadySettled: false, round: ref.round, reason: 'interrupted' }
    if (!ref.sessionId) return { settled: false, alreadySettled: false, round: ref.round, reason: 'unbound' }
    let events = options.events
    if (!events && options.readSession) {
      try {
        events = (await options.readSession(ref.sessionId))?.events
      } catch {
        events = undefined
      }
    }
    if (!events) return { settled: false, alreadySettled: false, round: ref.round, reason: 'no_events' }
    // 只认「事件里有可解析结果块」：不能在 worker 里凭空用 goal / turn 信号替 main 做决定。
    if (!resultFromEvents(events).parsed) return { settled: false, alreadySettled: false, round: ref.round, reason: 'no_block' }
    const outcome = deriveRoundOutcome(events)
    if (outcome.runtimeInterrupted && !outcome.rateLimit) {
      return { settled: false, alreadySettled: false, round: ref.round, reason: 'runtime_interrupted' }
    }
    const step = ticket.workflowSteps.find((s) => stepIdOf(s) === nodeId)
    const choice = autoSettleOf(outcome, step?.gate === true)
    if (!choice.autoSettle || !choice.autoStatus) {
      return { settled: false, alreadySettled: false, round: ref.round, reason: 'not_auto_settleable' }
    }
    const usage = usageOf(events)
    await this.recordResult(
      {
        ticketId,
        nodeId,
        round: ref.round,
        status: choice.autoStatus,
        summary: outcome.summary,
        ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
        ...(outcome.outputs ? { outputs: outcome.outputs } : {}),
        ...(outcome.questions ? { questions: outcome.questions } : {}),
        ...(usage ? { usage } : {}),
      },
      { source: 'fallback', ...(outcome.rateLimit ? { rateLimit: true } : {}) },
    )
    return {
      settled: true,
      alreadySettled: false,
      round: ref.round,
      status: choice.autoStatus,
      ...(outcome.verdict ? { verdict: outcome.verdict } : {}),
    }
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
                  this.isTicketOwnerForActor(t, parentSessionId),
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
                  this.isTicketOwnerForActor(t, input.parentSessionId),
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
    options: { round?: number; reason?: string; detail?: string; title?: string } = {},
  ): Promise<InboxEvent | undefined> {
    let created: InboxEvent | undefined
    await this.store.update((state) => {
      const t = this.getTicket(state, ticketId)
      state.inbox ??= []
      const reason = options.reason?.trim() || 'missing_result'
      const round = options.round ?? t.nodeSessions?.[nodeId]?.round
      const dedupeKey = `${ticketId}:${nodeId}:${round ?? 'latest'}:${reason}`
      const existing = state.inbox.find((e) => e.dedupeKey === dedupeKey)
      created = appendMessageToState(state, {
        messageType: 'main.result_missing',
        factKey: dedupeKey,
        ticketId,
        ticketNumber: t.number,
        projectId: t.projectId,
        nodeId,
        ...(round !== undefined ? { round } : {}),
        title: [...(options.title?.trim() || '子代理结果缺失，需要处理')].slice(0, 80).join(''),
        actor: 'host',
        reason,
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
  /**
   * #136：接手环境就绪后关闭 handoff 环境未就绪这条 main.result_missing 事实。
   * 只收口 recipient=main 的 pending 记录：新记录用 reason 精确匹配，旧记录（#130 只把原因编进
   * factKey）按后缀兼容。关闭即离开 main 队列（listMainQueue 只返回 pending），并标已读。
   * 返回真正关闭的条数。未就绪的重检由 notifyResultMissing(reopen) 负责重开。
   */
  async resolveHandoffEnvironmentBlocker(ticketId: string): Promise<number> {
    let resolved = 0
    await this.store.update((state) => {
      const now = this.now()
      for (const e of state.inbox ?? []) {
        if (e.ticketId !== ticketId) continue
        if (e.messageType !== 'main.result_missing' || (e.status ?? 'pending') !== 'pending') continue
        if (!isHandoffEnvironmentBlocker(e)) continue
        if (closeCanonicalMessage(e, 'handoff_environment_ready', now)) {
          e.read = true
          resolved += 1
        }
      }
    })
    return resolved
  }
  activitiesOf(state: Store, ticketId: string): Activity[] {
    return state.activities.filter((a) => a.ticketId === ticketId).sort((a, b) => a.at - b.at)
  }

  // ── 内部 ──

  /**
   * #155：写一条 AI 自主决策审计（type='ai_decision'，结构化 aiDecision）。
   * 只记结论式决定 + 理由/证据；不写思考过程、不写凭据。时间由 pushActivity 的 at 落盘。
   */
  private pushAiDecision(
    state: Store,
    ticket: Ticket,
    input: {
      source: AiInterventionSource
      request: string
      tier: AiIntervention
      basis?: string
      decision?: unknown
      rationale?: unknown
      nodeId?: string
      round?: number
    },
  ): Activity {
    const fallback = defaultAiDecisionText(input.tier, input.source)
    const decision = clampInterventionText(input.decision, 4000) || fallback.decision
    const givenRationale = clampInterventionText(input.rationale, 6000)
    const basis = clampInterventionText(input.basis, 2000)
    const rationale = clampInterventionText([givenRationale, basis ? `（${basis}）` : ''].filter(Boolean).join(' '), 8000) || fallback.rationale
    const nodeId = input.nodeId ?? ticket.status
    const round = input.round ?? ticket.nodeSessions?.[nodeId]?.round
    return this.pushActivity(state, {
      ticketId: ticket.id,
      type: 'ai_decision',
      actor: 'host',
      text: `AI 自主决策：${clampInterventionText(decision, 300)}`,
      nodeId,
      ...(round !== undefined ? { round } : {}),
      aiDecision: {
        source: input.source,
        request: clampInterventionText(input.request, 4000),
        decision,
        rationale,
        tier: input.tier,
      },
    })
  }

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
      /** #155：AI 自主决策的结构化审计载荷（type='ai_decision'）。 */
      aiDecision?: Activity['aiDecision']
      /** 仅 result 活动：本轮声明的产出（#21）。 */
      outputs?: string[]
      /** #53：副作用语义去重键；同 ticketId + effectId + type 已存在 → 返回已有活动。 */
      effectId?: string
      /** #53：宿主自动流转语义幂等键；同 ticketId + transitionKey + type 已存在 → 返回已有活动。 */
      transitionKey?: string
      /** #53 审查 S-1：本机宿主审计密封（只有本机宿主写；远端同步的活动不会带）。 */
      hostAudit?: true
    },
  ): Activity {
    if (!input.ticketId && !input.projectId) throw new ServiceError('活动必须关联任务或项目。', 500, 'activity_scope')
    if (input.ticketId && (input.effectId !== undefined || input.transitionKey !== undefined)) {
      const hostReserved = (input.effectId !== undefined && isReservedEffectId(input.effectId))
        || (input.effectId === undefined && input.transitionKey !== undefined)
      const existing = [...state.activities].reverse().find((item) =>
        item.ticketId === input.ticketId
        && item.type === input.type
        && (input.effectId !== undefined
          ? item.effectId === input.effectId && (!hostReserved || item.hostAudit === true)
          : item.transitionKey === input.transitionKey && item.hostAudit === true))
      if (existing) return existing
    }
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
      ...(input.aiDecision ? { aiDecision: input.aiDecision } : {}),
      ...(input.outputs ? { outputs: input.outputs } : {}),
      ...(input.effectId !== undefined ? { effectId: input.effectId } : {}),
      ...(input.transitionKey !== undefined ? { transitionKey: input.transitionKey } : {}),
      ...(input.hostAudit === true ? { hostAudit: true as const } : {}),
    }
    state.activities.push(activity)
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
const GC_DAY_MS = 86_400_000
interface GcEvaluation {
  ticketId: string
  number?: number
  ticket?: Ticket
  project?: Project
  skip?: WorktreeGcSkipReason
  detail?: string
  sizeBytes?: number
  idleDays?: number
  main?: { path: string; branch: string; missing: boolean }
  repos?: { id: string; path: string; branch: string; repoPath: string; missing: boolean }[]
  droppedChanges?: boolean
  /** force 放弃的改动中包含被 git 忽略的文件。 */
  droppedIgnored?: boolean
}
/**
 * #59 审查 r2（B4）：canonical 路径 → 记录该路径的票（主 worktree + 各关联仓 worktree）。
 * 两个项目共用同一仓库时票号各自从 1 开始，prepare 按分支复用目录 → 两条记录指向同一路径；
 * GC 必须先查这张索引，被其它票占用的路径一律不删。
 */
interface GcPathOwners {
  byPath: Map<string, Set<string>>
}
async function collectGcPathOwners(state: Store): Promise<GcPathOwners> {
  const byPath = new Map<string, Set<string>>()
  const add = async (path: string | undefined, ticketId: string): Promise<void> => {
    if (!path) return
    const key = await canonicalPath(path)
    let set = byPath.get(key)
    if (!set) {
      set = new Set()
      byPath.set(key, set)
    }
    set.add(ticketId)
  }
  for (const t of state.tickets) {
    if (t.worktree?.path) await add(t.worktree.path, t.id)
    for (const ref of Object.values(t.repositoryWorktrees ?? {})) await add(ref?.path, t.id)
  }
  return { byPath }
}
/** 候选路径（canonical）与其它票记录的路径相同 / 互相嵌套 → 返回说明；否则 undefined。 */
function sharedGcPathConflict(owners: GcPathOwners | undefined, ticketId: string, paths: string[]): string | undefined {
  if (!owners) return undefined
  for (const key of paths) {
    for (const [otherPath, ids] of owners.byPath) {
      let otherTicket = false
      for (const id of ids) if (id !== ticketId) otherTicket = true
      if (!otherTicket) continue
      if (otherPath === key) return `${key} 同时被其它票记录`
      if (otherPath.startsWith(`${key}${sep}`)) return `${key} 内含其它票的 worktree ${otherPath}`
      if (key.startsWith(`${otherPath}${sep}`)) return `${key} 位于其它票的 worktree ${otherPath} 之内`
    }
  }
  return undefined
}
/** 复核前后要删的目标（主 worktree / 关联仓路径）一致；变了就 skip state_changed。 */
function sameGcTargets(a: GcEvaluation, b: GcEvaluation): boolean {
  if ((a.main?.path ?? '') !== (b.main?.path ?? '')) return false
  const key = (ev: GcEvaluation): string =>
    (ev.repos ?? [])
      .map((r) => r.path)
      .sort()
      .join('\n')
  return key(a) === key(b)
}
function hasGcWorktrees(t: Ticket): boolean {
  return !!t.worktree || Object.keys(t.repositoryWorktrees ?? {}).length > 0
}
/** 项目 → settings.cleanupAfterDays → 7 天。 */
function effectiveRetentionDays(project: Project | undefined, settings: WorkbenchSettings | undefined): number {
  return normalizeWorktreeRetentionDays(project?.worktreeRetentionDays)
    ?? normalizeWorktreeRetentionDays(settings?.cleanupAfterDays)
    ?? DEFAULT_WORKTREE_RETENTION_DAYS
}
/** 受管根：默认 worktrees 根 + 每个项目的 worktreesRoot（没有则仓库内 .dsh-worktrees/alflow-workbench）。 */
function managedWorktreeRoots(root: string, state: Store): string[] {
  const roots = new Set<string>([resolve(join(root, 'worktrees'))])
  for (const project of state.projects) {
    if (project.worktreesRoot) roots.add(resolve(project.worktreesRoot))
    else if (project.repoPath) roots.add(resolve(join(project.repoPath, '.dsh-worktrees', 'alflow-workbench')))
  }
  return [...roots]
}
/** 比较路径用：能 realpath 就用真实路径（macOS /var → /private/var），否则退回归一化路径。 */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return resolve(path)
  }
}
/** 某仓库 `git worktree list --porcelain` 的全部登记路径（含主检出）。读不到 → []。 */
async function listRegisteredWorktreePaths(repoPath: string): Promise<string[]> {
  try {
    const { stdout } = await runFile('git', ['worktree', 'list', '--porcelain'], { cwd: repoPath, maxBuffer: 8 * 1024 * 1024 })
    return String(stdout)
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => line.slice('worktree '.length).trim())
      .filter(Boolean)
  } catch {
    return []
  }
}
/**
 * 兜底孤儿：`git worktree list` 里登记了、却不在任何票的 worktree 记录里的 worktree。
 * 现实里存在旧布局 / 旧 mountPath 留下的关联仓 worktree（例如 t-N/dsh-workbench），只靠目录命名扫不到。
 * 永远只报不删；和目录扫描的孤儿按 realpath 去重。
 */
async function listOrphanGitWorktrees(state: Store, covered: Set<string>): Promise<{ path: string; bytes: number }[]> {
  const repoPaths = new Set<string>()
  for (const project of state.projects) {
    if (project.repoPath) repoPaths.add(resolve(project.repoPath))
    for (const binding of project.repositories ?? []) {
      if (binding.repoPath) repoPaths.add(resolve(binding.repoPath))
    }
  }
  if (repoPaths.size === 0) return []
  const coveredKeys = new Set<string>()
  for (const path of covered) coveredKeys.add(await canonicalPath(path))
  const out = new Map<string, { path: string; bytes: number }>()
  for (const repoPath of repoPaths) {
    const registered = await listRegisteredWorktreePaths(repoPath)
    if (registered.length === 0) continue
    const mainKey = await canonicalPath(repoPath)
    for (const path of registered) {
      const key = await canonicalPath(path)
      if (key === mainKey || coveredKeys.has(key) || out.has(key)) continue
      out.set(key, { path, bytes: await dirDiskUsage(path) })
    }
  }
  return [...out.values()]
}
/** 目录扫描 + git worktree list 两种来源合并后的 orphans（按 realpath 去重，字节降序）。 */
async function collectOrphanWorktrees(root: string, state: Store, covered: Set<string>): Promise<{ path: string; bytes: number }[]> {
  const merged = new Map<string, { path: string; bytes: number }>()
  for (const item of await listOrphanWorktreeDirs(managedWorktreeRoots(root, state), covered)) {
    merged.set(await canonicalPath(item.path), item)
  }
  for (const item of await listOrphanGitWorktrees(state, covered)) {
    const key = await canonicalPath(item.path)
    if (!merged.has(key)) merged.set(key, item)
  }
  return [...merged.values()].sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
}
/**
 * 发现嵌套在主 worktree 里、却不在 ticket.repositoryWorktrees 记录中的旧关联仓 worktree
 * （旧 mountPath 如 dsh-workbench）。不把它们当可展示的 repository 记录；只用于：
 * 1) GC 前检查 dirty（未提交改动默认不删）；2) 主 worktree 删除前先删它们，避免关联仓留下 prunable。
 */
async function discoverNestedLegacyWorktrees(
  project: Project,
  mainPath: string,
  recordedPaths: Set<string>,
  options: { owners?: GcPathOwners; ticketId?: string } = {},
): Promise<{ id: string; path: string; branch: string; repoPath: string; missing: boolean }[]> {
  const out: { id: string; path: string; branch: string; repoPath: string; missing: boolean }[] = []
  const mainKey = await canonicalPath(mainPath)
  const seen = new Set<string>()
  for (const path of recordedPaths) seen.add(await canonicalPath(path))
  for (const binding of project.repositories ?? []) {
    if (!binding.repoPath) continue
    for (const path of await listRegisteredWorktreePaths(binding.repoPath)) {
      const key = await canonicalPath(path)
      if (key === mainKey || !key.startsWith(mainKey + sep)) continue
      if (seen.has(key)) continue
      if (options.owners && options.ticketId) {
        const owners = options.owners.byPath.get(key)
        if (owners && [...owners].some((id) => id !== options.ticketId)) continue
      }
      seen.add(key)
      out.push({ id: `legacy:${key}`, path, branch: '', repoPath: binding.repoPath, missing: false })
    }
  }
  return out
}
/**
 * 受管根下不被任何票记录覆盖的「票级目录」（一层 = 项目/遗留命名，二层 = t-N）。
 * 只认带 .git 的 worktree 目录或 t-<n> 命名的目录（避免把关联仓 sibling 路径的中间层、docs-cache 当 orphan）。
 * 只报不删；字节数计入 totalBytes，但不归任何项目。
 */
async function listOrphanWorktreeDirs(roots: string[], covered: Set<string>): Promise<{ path: string; bytes: number }[]> {
  const seen = new Set<string>()
  const out: { path: string; bytes: number }[] = []
  for (const root of roots) {
    let level1: import('node:fs').Dirent[] = []
    try {
      level1 = await readdir(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const first of level1) {
      if (!first.isDirectory()) continue
      let level2: import('node:fs').Dirent[] = []
      try {
        level2 = await readdir(join(root, first.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const second of level2) {
        if (!second.isDirectory()) continue
        const path = resolve(join(root, first.name, second.name))
        if (seen.has(path) || covered.has(path)) continue
        const hasGit = await stat(join(path, '.git')).then(() => true).catch(() => false)
        if (!hasGit && !/^t-\d+/.test(second.name)) continue
        seen.add(path)
        out.push({ path, bytes: await dirDiskUsage(path) })
      }
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
}
/** 分支是否已并入基线：exit 0 → merged；exit 1 → unmerged；其它（含分支不存在）→ unknown。 */
async function worktreeBranchMerged(
  repoPath: string | undefined,
  branch: string | undefined,
  base: string | undefined,
): Promise<'merged' | 'unmerged' | 'unknown'> {
  if (!repoPath || !branch) return 'unknown'
  const baseBranch = base?.trim() || 'main'
  if (baseBranch.startsWith('-')) return 'unknown'
  try {
    await runFile('git', ['merge-base', '--is-ancestor', `refs/heads/${branch}`, baseBranch], { cwd: repoPath })
    return 'merged'
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? 'unmerged' : 'unknown'
  }
}
/** 按 §3.2 组装一条可清理候选（尺寸 = 主 + 关联仓之和；dirty = 任一仓库有改动）。 */
async function buildDiskUsageCandidate(
  t: Ticket,
  project: Project,
  now: number,
  retentionDays: number,
): Promise<DiskUsageCandidate> {
  const repositories: DiskUsageCandidate['repositories'] = []
  let sizeBytes = 0
  let dirty = false
  let ignored = false
  let merged: DiskUsageCandidate['merged'] = 'unknown'
  if (t.worktree) {
    sizeBytes += await dirDiskUsage(t.worktree.path)
    merged = await worktreeBranchMerged(project.repoPath, t.worktree.branch, mainBranchOf(project))
  }
  for (const [id, ref] of Object.entries(t.repositoryWorktrees ?? {})) {
    const binding = (project.repositories ?? []).find((b) => b.id === id)
    const size = await dirDiskUsage(ref.path)
    const status = await worktreeStatus(ref.path)
    const repoMerged = await worktreeBranchMerged(binding?.repoPath, ref.branch, binding?.baseBranch ?? mainBranchOf(project))
    sizeBytes += size
    dirty = dirty || status.dirty
    ignored = ignored || status.ignored > 0
    repositories.push({
      id,
      path: ref.path,
      sizeBytes: size,
      dirty: status.dirty,
      ignored: status.ignored > 0,
      merged: repoMerged,
    })
  }
  const ignorePaths: string[] = repositories.map((repo) => repo.path)
  if (t.worktree) {
    const recordedPaths = new Set(Object.values(t.repositoryWorktrees ?? {}).map((ref) => resolve(ref.path)))
    recordedPaths.add(resolve(t.worktree.path))
    for (const legacy of await discoverNestedLegacyWorktrees(project, t.worktree.path, recordedPaths)) {
      const status = await worktreeStatus(legacy.path)
      if (status.dirty) dirty = true
      if (status.ignored > 0) ignored = true
      ignorePaths.push(legacy.path)
    }
    const status = await worktreeStatus(t.worktree.path, { ignorePaths })
    dirty = dirty || status.dirty
    ignored = ignored || status.ignored > 0
  }
  return {
    ticketId: t.id,
    number: t.number,
    status: t.status,
    archived: t.archived === true,
    path: t.worktree?.path ?? '',
    sizeBytes,
    idleDays: Math.max(0, Math.floor((now - t.updatedAt) / GC_DAY_MS)),
    dirty,
    ignored,
    merged,
    pastRetention: now - t.updatedAt >= retentionDays * GC_DAY_MS,
    repositories,
  }
}
/** disk_usage 的 detail 只放一句摘要（≤ 1000 字）；完整清单在 payload。 */
function formatDiskUsageDetail(input: {
  projectName: string
  payload: DiskUsagePayload
  allOrphans: { path: string; bytes: number }[]
  allOrphansBytes: number
}): string {
  const { projectName, payload, allOrphans, allOrphansBytes } = input
  const head = payload.rule === 'total'
    ? `worktree 总占用 ${formatBytes(payload.totalBytes)} 超过阈值 ${formatBytes(payload.thresholdBytes)}（${projectName} ${formatBytes(payload.projectBytes)}）`
    : `worktree 占用 ${formatBytes(payload.projectBytes)} 超过阈值 ${formatBytes(payload.thresholdBytes)}（${projectName}）`
  const numbers = payload.candidates.slice(0, 5).map((c) => `#${c.number}`).join(' ')
  const listPart = payload.totalCandidates > 0
    ? `；可清理 ${payload.totalCandidates} 个共 ${formatBytes(payload.candidatesBytes)}` +
      `${numbers ? `：${numbers}${payload.totalCandidates > 5 ? ' 等' : ''}` : ''}`
    : '；暂无可清理的终态票'
  const orphanPart = allOrphans.length > 0
    ? `；另有 ${allOrphans.length} 个不受票管理的目录 ${formatBytes(allOrphansBytes)}`
    : ''
  return `${head}${listPart}${orphanPart}。alflow_gc_worktrees({dryRun:true}) 查看清单，确认后按 ticketIds 清理。`.slice(0, 1000)
}
/**
 * 评估一张票能否按当前模式 GC。只读（不动目录 / 不写 store）。
 * 保护态（not_final / parent_in_flight / running / env_active / locked / shared_with_ticket）不可被 force 越过；
 * dirty 与 ignored_files 只有 force 才放行。
 */
async function evaluateGcTicket(
  t: Ticket,
  project: Project | undefined,
  state: Store,
  now: number,
  options: { retention: boolean; force: boolean; owners?: GcPathOwners },
): Promise<GcEvaluation> {
  const base: GcEvaluation = { ticketId: t.id, number: t.number, ticket: t, project }
  if (!hasGcWorktrees(t)) return { ...base, skip: 'no_worktree' }
  if (!t.archived && !isFinalStatus(t.status)) return { ...base, skip: 'not_final' }
  if (t.parentId) {
    const parent = state.tickets.find((x) => x.id === t.parentId)
    if (parent && !parent.archived && !isFinalStatus(parent.status)) return { ...base, skip: 'parent_in_flight' }
  }
  if (t.executionState === 'running') return { ...base, skip: 'running' }
  if (Object.values(t.nodeSessions ?? {}).some((ref) => ref?.state === 'running')) return { ...base, skip: 'running' }
  if (t.env && HOLDING_STATUSES.includes(t.env.status)) return { ...base, skip: 'env_active' }
  if (!project) return { ...base, skip: 'repo_not_set' }
  if (options.retention && !isCleanupEligible(t, now, effectiveRetentionDays(project, state.settings) * GC_DAY_MS)) {
    return { ...base, skip: 'not_retention' }
  }
  const recordedCanonical: string[] = []
  if (t.worktree?.path) recordedCanonical.push(await canonicalPath(t.worktree.path))
  for (const ref of Object.values(t.repositoryWorktrees ?? {})) recordedCanonical.push(await canonicalPath(ref.path))
  const sharedRecorded = sharedGcPathConflict(options.owners, t.id, recordedCanonical)
  if (sharedRecorded) return { ...base, skip: 'shared_with_ticket', detail: sharedRecorded.slice(0, 300) }
  const repos: NonNullable<GcEvaluation['repos']> = []
  for (const [id, ref] of Object.entries(t.repositoryWorktrees ?? {})) {
    const binding = (project.repositories ?? []).find((b) => b.id === id)
    if (!binding?.repoPath) return { ...base, skip: 'related_repo_unbound' }
    repos.push({ id, path: ref.path, branch: ref.branch, repoPath: binding.repoPath, missing: false })
  }
  if (t.worktree) {
    const recordedPaths = new Set(repos.map((repo) => resolve(repo.path)))
    repos.push(...await discoverNestedLegacyWorktrees(project, t.worktree.path, recordedPaths, {
      owners: options.owners,
      ticketId: t.id,
    }))
  }
  const paths = [...(t.worktree ? [t.worktree.path] : []), ...repos.map((r) => r.path)]
  const allCanonical: string[] = []
  for (const p of paths) allCanonical.push(await canonicalPath(p))
  const sharedDiscovered = sharedGcPathConflict(options.owners, t.id, allCanonical)
  if (sharedDiscovered) return { ...base, skip: 'shared_with_ticket', detail: sharedDiscovered.slice(0, 300) }
  for (const path of paths) {
    if (await worktreeLockHeld(path, { now })) return { ...base, skip: 'locked' }
  }
  let mainMissing = false
  let anyDirty = false
  let anyIgnored = false
  if (t.worktree) {
    const status = await worktreeStatus(t.worktree.path, { ignorePaths: repos.map((r) => r.path) })
    mainMissing = status.missing
    anyDirty = status.dirty
    anyIgnored = status.ignored > 0
  }
  for (const repo of repos) {
    const status = await worktreeStatus(repo.path)
    repo.missing = status.missing
    if (status.dirty) anyDirty = true
    if (status.ignored > 0) anyIgnored = true
  }
  if (anyDirty && !options.force) return { ...base, skip: 'dirty' }
  if (anyIgnored && !options.force) {
    return {
      ...base,
      skip: 'ignored_files',
      detail: '存在被 git 忽略的文件（.env / node_modules / 构建产物 / 本地笔记等），默认保留；确需清理要 force',
    }
  }
  if (t.worktree && !mainMissing && !project.repoPath) return { ...base, skip: 'repo_not_set' }
  if (t.worktree && !mainMissing && (await worktreeHeadDetached(t.worktree.path))) {
    return { ...base, skip: 'detached_head' }
  }
  for (const repo of repos) {
    if (!repo.missing && (await worktreeHeadDetached(repo.path))) return { ...base, skip: 'detached_head' }
  }
  let sizeBytes = 0
  if (t.worktree) sizeBytes += await dirDiskUsage(t.worktree.path)
  for (const repo of repos) {
    if (repo.id.startsWith('legacy:')) continue
    sizeBytes += await dirDiskUsage(repo.path)
  }
  return {
    ...base,
    sizeBytes,
    idleDays: Math.max(0, Math.floor((now - t.updatedAt) / GC_DAY_MS)),
    main: t.worktree ? { path: t.worktree.path, branch: t.worktree.branch, missing: mainMissing } : undefined,
    repos,
    droppedChanges: (anyDirty || anyIgnored) && options.force,
    droppedIgnored: anyIgnored && options.force,
  }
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
