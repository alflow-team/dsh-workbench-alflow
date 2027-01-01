import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { isAbsolute, resolve as resolvePath } from 'node:path'
import { promisify } from 'node:util'
import type {
  RuntimeEffect,
  RuntimeEffectIntent,
  RuntimeEffectKind,
  RuntimeEffectResult,
  RuntimeEffectState,
} from './types'
import { unresolvedEffect } from './types'
import type { RuntimeStore } from './store'
import { notifyMessageHash } from '../domain/effect-ids'

const execFileAsync = promisify(execFile)

export interface ToolEffectExecution {
  callId: string
  name: string
  arguments: unknown
  agent?: {
    id?: string
    session?: { id?: string; header?: { id?: string; cwd?: string } }
  }
  signal?: AbortSignal
}

export interface ToolEffectResult {
  isError?: boolean
  value?: unknown
  content?: unknown
  error?: { message?: string; info?: { code?: string } }
}

export interface GitEvidence {
  head?: string
  branch?: string
  remote?: string
  remoteBranch?: string
}

export interface EffectProbe {
  inspectGit(cwd: string): Promise<GitEvidence | undefined>
  readRemoteHead?(input: { cwd: string; remote: string; branch: string }): Promise<string | undefined>
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** #35：按 kind 的核实建议；投递给 main 的指令、工具返回提示和工具描述共用这一张表。 */
export const EFFECT_VERIFICATION_ADVICE: Record<RuntimeEffectKind, string> = {
  merge: 'alflow_merge_check；git ls-remote origin <主干>；主干祖先关系；备份 ref refs/alflow/pre-merge/*；票面 mergedRev',
  push: 'git ls-remote origin <分支> 与本地 HEAD 比对；祖先关系',
  commit: 'git log / git status 核对本地提交；HEAD 前后对比',
  pr: '远端分支；gh pr list --head <分支>；复用已有 PR',
  deploy: '健康检查；版本接口；目标机器实际版本；alflow_verify_delivery',
  notify: 'alflow_list_inbox；活动流发送记录',
  other: '按操作对象直接查询实际结果',
}

/** 同步服务 side-effect 类型（跨设备 hold）的核实建议。 */
export const SYNC_EFFECT_VERIFICATION_ADVICE: Record<'deploy' | 'merge' | 'pr' | 'notify' | 'acceptance', string> = {
  deploy: EFFECT_VERIFICATION_ADVICE.deploy,
  merge: EFFECT_VERIFICATION_ADVICE.merge,
  pr: EFFECT_VERIFICATION_ADVICE.pr,
  notify: EFFECT_VERIFICATION_ADVICE.notify,
  acceptance: '重新执行只读验收；alflow_verify_delivery',
}

/**
 * 规则 D（#35）：证据不足时由 main 直接给结论，不升级给用户。
 * 唯一判定维度——重复执行是否有害且不可逆。
 */
export const CONSERVATIVE_OUTCOME: Record<RuntimeEffectKind, 'executed' | 'not_executed'> = {
  merge: 'executed',
  push: 'executed',
  pr: 'executed',
  deploy: 'executed',
  notify: 'executed',
  commit: 'not_executed',
  other: 'not_executed',
}

export const SYNC_CONSERVATIVE_OUTCOME: Record<keyof typeof SYNC_EFFECT_VERIFICATION_ADVICE, 'executed' | 'not_executed'> = {
  deploy: 'executed',
  merge: 'executed',
  pr: 'executed',
  notify: 'executed',
  acceptance: 'not_executed',
}

export const CONSERVATIVE_RULE_LINES: readonly string[] = [
  '拿不到证据时按保守规则直接给结论，不要询问用户：',
  '  merge / push / pr / deploy / notify → 已执行（evidence 写「证据不足，按已执行处理：…」）',
  '  commit / other / acceptance → 未执行（evidence 写「证据不足，按未执行处理：…」）',
]

function startedAtLabel(value: number | undefined): string {
  return value === undefined ? '未知' : new Date(value).toISOString()
}

function effectLine(effect: Pick<RuntimeEffect, 'id' | 'intent'> & { startedAt?: number }, advice: string): string {
  const intent = effect.intent
  return [
    `- effectId=${effect.id} · kind=${intent.kind} · tool=${intent.toolName}`
      + `${intent.target ? ` · target=${intent.target}` : ''}${intent.cwd ? ` · cwd=${intent.cwd}` : ''}`
      + ` · 开始于 ${startedAtLabel(effect.startedAt)}`,
    `  摘要：${intent.summary}`,
    `  建议：${advice}`,
  ].join('\n')
}

export const EFFECT_CONFIRMATION_TOOL = 'alflow_confirm_side_effect'

/**
 * #35：运行时 unknown 的提示段，直接附在工具返回里——模型就在同一轮，不必再发 steer。
 * 文本只含脱敏后的摘要（summary 已经过 redactCommand）。
 */
export function buildEffectConfirmationHint(ticketId: string | undefined, effects: readonly RuntimeEffect[]): string {
  if (effects.length === 0) return ''
  return [
    `[AlFlow host effect confirmation] 这不是用户发来的新消息。以下外部操作在结果回写前中断，系统不会自动重试：`,
    ...effects.map((effect) => effectLine(effect, EFFECT_VERIFICATION_ADVICE[effect.intent.kind])),
    '宿主将自动核实（≤ 2 个心跳周期）；核实不了再按下列保守规则处理：',
    ...CONSERVATIVE_RULE_LINES,
    `如须人工确认，可对每一条调用 ${EFFECT_CONFIRMATION_TOOL}(ticketId${ticketId ? `=${ticketId}` : ''}, effectId, outcome: executed | not_executed, evidence)。`,
    '确认只解除阻塞；是否回滚、是否重做由你按流程决定。',
  ].join('\n')
}

/** 把提示段追加到工具结果上，尽量保持平台原有的结果形状。 */
export function appendEffectHint(result: ToolEffectResult, hint: string): ToolEffectResult {
  if (!hint) return result
  if (Array.isArray(result.content)) {
    return { ...result, content: [...result.content, { type: 'text', text: hint }] }
  }
  if (result.error) {
    return { ...result, error: { ...result.error, message: `${result.error.message ?? ''}\n${hint}`.trim() } }
  }
  const value = objectOf(result.value)
  if (value) return { ...result, value: { ...value, effectConfirmation: hint } }
  return { ...result, content: [{ type: 'text', text: hint }] }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const keys = Object.keys(value as Record<string, unknown>).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(',')}}`
}

export function argumentsHash(value: unknown): string {
  return createHash('sha256').update(stableJson(value)).digest('hex')
}

const SECRET_FLAG = /((?:--?(?:token|password|passwd|secret|api[-_]?key|authorization|auth)\s+|=))([^\s]+)/gi
const BEARER = /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi
// 密码段允许为空：GitHub 安装令牌常用 https://x-access-token:@host（用户名即令牌）的形式。
const URL_CREDENTIAL = /(https?:\/\/)([^/@\s]+:[^/@\s]*@)/gi

/** Keep enough text for a user to understand a command without persisting secrets. */
export function redactCommand(value: string): string {
  return value
    .replace(URL_CREDENTIAL, '$1***@')
    .replace(BEARER, '$1***')
    .replace(SECRET_FLAG, '$1***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

function commandOf(args: unknown): string {
  const raw = objectOf(args)
  const command = raw?.command ?? raw?.cmd
  return typeof command === 'string' ? command : ''
}

/**
 * Shell heredoc bodies are data/script input, not the top-level shell command.
 * Keeping them in classifier input makes a read-only Python inspection that
 * merely mentions `staging-deploy` look like a deployment. Preserve the
 * command line before `<<DELIMITER` and drop only the body through its closing
 * delimiter. Anything ambiguous still falls back to the conservative path.
 */
function commandWithoutHeredocBodies(command: string): string {
  const kept: string[] = []
  let delimiter = ''
  let stripTabs = false
  for (const line of command.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
    if (delimiter) {
      const candidate = stripTabs ? line.replace(/^\t+/, '') : line
      if (candidate === delimiter) delimiter = ''
      continue
    }
    const marker = /<<(-)?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/u.exec(line)
    if (!marker) {
      kept.push(line)
      continue
    }
    delimiter = marker[3]!
    stripTabs = marker[1] === '-'
    kept.push(line.slice(0, marker.index))
  }
  return kept.join('\n')
}

function shellKind(command: string): RuntimeEffectKind | undefined {
  const text = commandWithoutHeredocBodies(command)
  if (/\bgit\b[^;&|]*\bcommit\b/i.test(text)) return 'commit'
  if (/\bgit\b[^;&|]*\bpush\b/i.test(text)) return 'push'
  if (/\bgh\s+pr\s+create\b/i.test(text)) return 'pr'
  if (
    /\b(?:kubectl\s+apply|helm\s+(?:upgrade|install|uninstall)|terraform\s+(?:apply|destroy)|docker\s+push|podman\s+push|npm\s+publish|pnpm\s+publish|yarn\s+npm\s+publish)\b/i.test(text)
    // A deploy/release CLI must be the command at a shell segment boundary.
    // Matching the bare word anywhere treats package names and ticket node ids
    // such as `staging-deploy` inside read-only scripts as deployments.
    || /(?:^|[;&|]\s*)(?:(?:sudo|env)\s+(?:\S+\s+)*)?(?:deploy|release)\b[^;&|]*(?:--prod|production|staging)/i.test(text)
    || /\b(?:rsync|scp)\b[^;&|]*\s(?:[^/\s]+@)?[^:\s]+:/i.test(text)
  ) return 'deploy'
  return undefined
}

/** Background shell actions have no single tool result to reconcile after a crash. */
export function highRiskRequiresForeground(args: unknown): boolean {
  const raw = objectOf(args)
  if (raw?.run_in_background === true) return true
  const command = typeof raw?.command === 'string'
    ? raw.command
    : typeof raw?.cmd === 'string'
      ? raw.cmd
      : ''
  if (!command) return false
  return /\b(?:nohup|setsid|disown)\b/i.test(command)
    || /(?:^|[^&])&\s*(?:$|[\r\n;])/.test(command)
}

const EXACT_TOOL_KIND: Record<string, RuntimeEffectKind> = {
  alflow_merge: 'merge',
  alflow_notify_user: 'notify',
  // P0-3 宿主代提交：按 commit 取 HEAD 前后证据，成功落 committed；本地提交不产生 hold。
  alflow_commit_worktree: 'commit',
}

export function classifyToolEffect(toolName: string, args: unknown): {
  kind: RuntimeEffectKind
  summary: string
  target?: string
} | undefined {
  const exact = EXACT_TOOL_KIND[toolName]
  if (exact) {
    const intent = objectOf(args) ?? {}
    const ticket = typeof intent.ticketId === 'string' ? ` ticket=${intent.ticketId}` : ''
    const node = typeof intent.nodeId === 'string' ? ` node=${intent.nodeId}` : ''
    // P2-11：hold 精确到 target——merge / notify = 票；commit_worktree = 票 + 仓库。
    const target = exact === 'commit'
      ? `${intent.ticketId ?? ''}:${intent.repositoryId ?? 'primary'}`
      : typeof intent.ticketId === 'string'
        ? intent.ticketId
        : undefined
    return { kind: exact, summary: `${toolName}${ticket}${node}`.slice(0, 300), ...(target ? { target } : {}) }
  }
  const command = commandOf(args)
  if (!command) return undefined
  const kind = shellKind(command)
  if (!kind) return undefined
  return {
    kind,
    summary: redactCommand(command),
  }
}

/**
 * P2-11：未确认副作用只拦截「同 kind 且同 target」的后续操作。
 * - commit / push：target = 仓库工作目录（push 还要求 remote:branch 相同）；
 * - merge / notify / deploy / pr：target = ticketId 或目标实例；
 * - 无法确定 target 的旧记录按原行为（同 kind 即拦截）。
 */
export function effectBlocksIntent(
  effect: Pick<RuntimeEffect, 'intent'>,
  next: { kind: RuntimeEffectKind; cwd?: string; target?: string },
): boolean {
  const intent = effect.intent
  if (intent.kind !== next.kind) return false
  const sameCwd = !intent.cwd || !next.cwd || intent.cwd === next.cwd
  if (intent.kind === 'commit' || intent.kind === 'push') {
    if (!sameCwd) return false
    if (intent.kind === 'push' && intent.target && next.target && intent.target !== next.target) return false
    return true
  }
  if (intent.target && next.target) return intent.target === next.target
  if (!intent.target && !next.target) return true
  // 一侧没有 target：只在能证明是同一工作区时拦截。
  return !!intent.cwd && !!next.cwd && intent.cwd === next.cwd
}

function commandWords(command: string): string[] {
  // This parser is only for safe evidence lookup. Classification and the tool
  // itself still receive the real command; any ambiguous shape stays unknown.
  const words: string[] = []
  const re = /"([^"]*)"|'([^']*)'|([^\s]+)/g
  for (const match of command.matchAll(re)) words.push(match[1] ?? match[2] ?? match[3] ?? '')
  return words
}

function gitCommandParts(command: string): { subcommand: 'commit' | 'push'; args: string[]; cwdHint?: string } | undefined {
  const match = /\bgit(?:\.exe)?\b([^;&|\r\n]*)/i.exec(command)
  if (!match) return undefined
  const words = commandWords(`git${match[1] ?? ''}`)
  let index = 1
  let cwdHint: string | undefined
  while (index < words.length) {
    const word = words[index]!
    if (word === '-C' || word === '-c' || word.startsWith('--git-dir') || word.startsWith('--work-tree')) {
      const value = words[index + 1]
      if (word === '-C') cwdHint = value
      index += value === undefined ? 1 : 2
      continue
    }
    if (word.startsWith('-')) {
      index += 1
      continue
    }
    if (word === 'commit' || word === 'push') return { subcommand: word, args: words.slice(index + 1), cwdHint }
    return undefined
  }
  return undefined
}

/** Resolve the last shell `cd` that precedes an absolute/relative path in the tested command shape. */
function cwdAfterCd(command: string, initial: string | undefined): string | undefined {
  let cwd = initial
  const cd = /(?:^|[\n;&|])\s*(?:cd|Set-Location|sl)\s+(?:(?:--|-Path)\s+)?(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/gi
  for (const match of command.matchAll(cd)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? ''
    if (!raw) continue
    if (isAbsolute(raw)) cwd = raw
    else if (cwd && !raw.startsWith('~')) cwd = resolvePath(cwd, raw)
  }
  return cwd
}

/**
 * Find the repository used by the first `git commit/push` segment. Prefer an
 * explicit `git -C`, otherwise inherit the nearest preceding `cd`. This is
 * intentionally conservative: callers still keep unknown state when probe
 * evidence is missing.
 */
export function inferGitCwd(command: string, initial?: string): string | undefined {
  for (const match of command.matchAll(/\bgit(?:\.exe)?\b([^;&|\r\n]*)/gi)) {
    const parts = gitCommandParts(`git${match[1] ?? ''}`)
    if (!parts) continue
    let cwd = cwdAfterCd(command.slice(0, match.index ?? 0), initial)
    if (parts.cwdHint) {
      if (isAbsolute(parts.cwdHint)) cwd = parts.cwdHint
      else if (cwd && !parts.cwdHint.startsWith('~')) cwd = resolvePath(cwd, parts.cwdHint)
    }
    return cwd
  }
  return initial
}

function pushTarget(args: string[]): { remote?: string; branch?: string } {
  const positional: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!
    if (word.startsWith('-')) {
      // 这些选项的下一个词是选项值，不是 remote / refspec；不跳过会把 `--token xxx` 的值当成 remote。
      if (['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--token', '--password', '--secret'].includes(word)) index += 1
      continue
    }
    positional.push(word)
  }
  const remote = positional[0]
  const ref = positional[1]
  const branch = ref?.replace(/^\+/, '').replace(/^refs\/heads\//, '').split(':').at(-1)
  return {
    ...(remote ? { remote } : {}),
    ...(branch ? { branch } : {}),
  }
}

function errorMessage(result: ToolEffectResult): string | undefined {
  const value = objectOf(result.value)
  if (typeof value?.stderr === 'string' && value.stderr.trim()) {
    return redactCommand(value.stderr)
  }
  if (Array.isArray(result.content)) {
    const text = result.content
      .filter((block): block is { text?: unknown } => !!block && typeof block === 'object')
      .map((block) => typeof block.text === 'string' ? block.text : '')
      .filter(Boolean)
      .join('\n')
    if (text.trim()) return redactCommand(text)
  }
  return typeof result.error?.message === 'string' ? redactCommand(result.error.message) : undefined
}

/**
 * Convert a dispatched tool outcome into durable evidence.
 *
 * A success returned by DSH is explicit evidence for normal tools. Shell
 * commands additionally need exit code 0; background/promoted commands yield
 * immediately and remain unknown until another reconciler sees their outcome.
 */
export function classifyToolResult(
  toolName: string,
  result: ToolEffectResult,
  before?: GitEvidence,
): {
  state: Extract<RuntimeEffectState, 'committed' | 'unknown'>
  result: RuntimeEffectResult
} {
  const value = objectOf(result.value)
  const exitCode = value?.exitCode
  const jobId = value?.jobId
  if (result.isError) {
    return {
      state: 'unknown',
      result: {
        ...(exitCode === null || typeof exitCode === 'number' ? { exitCode } : {}),
        ...(errorMessage(result) ? { error: errorMessage(result) } : {}),
        detail: '工具返回错误；动作可能已经部分或全部发生。',
      },
    }
  }
  if (jobId && typeof jobId === 'string') {
    return {
      state: 'unknown',
      result: { detail: `后台任务 ${jobId.slice(0, 80)} 只确认已启动，外部结果尚未确认。` },
    }
  }
  if (exitCode !== undefined) {
    if (exitCode === 0) {
      return { state: 'committed', result: { exitCode: 0 } }
    }
    return {
      state: 'unknown',
      result: {
        exitCode: exitCode === null ? null : typeof exitCode === 'number' ? exitCode : null,
        ...(errorMessage(result) ? { error: errorMessage(result) } : {}),
        detail: '命令没有以退出码 0 完成；不能断定副作用是否已发生。',
      },
    }
  }
  // Plugin-owned action tools either return success after the action or throw.
  return { state: 'committed', result: { detail: `${toolName} 明确返回成功。` } }
}

export async function inspectGit(cwd: string): Promise<GitEvidence | undefined> {
  try {
    const [{ stdout: head }, { stdout: branch }] = await Promise.all([
      execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { timeout: 3_000 }),
      execFileAsync('git', ['-C', cwd, 'branch', '--show-current'], { timeout: 3_000 }),
    ])
    return {
      ...(head.trim() ? { head: head.trim() } : {}),
      ...(branch.trim() ? { branch: branch.trim() } : {}),
    }
  } catch {
    return undefined
  }
}

export async function readRemoteHead(input: { cwd: string; remote: string; branch: string }): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', input.cwd, 'ls-remote', '--heads', input.remote, `refs/heads/${input.branch}`],
      { timeout: 10_000 },
    )
    const head = stdout.trim().split(/\s+/)[0]
    return head && /^[0-9a-f]{7,64}$/i.test(head) ? head : undefined
  } catch {
    return undefined
  }
}

export const defaultEffectProbe: EffectProbe = {
  inspectGit,
  readRemoteHead,
}

function baseCwd(exec: ToolEffectExecution, resolved?: string): string | undefined {
  const raw = objectOf(exec.arguments)
  const explicit = raw?.workdir ?? raw?.cwd
  if (typeof explicit === 'string') {
    if (isAbsolute(explicit)) return explicit
    if (resolved) return resolvePath(resolved, explicit)
  }
  return resolved ?? exec.agent?.session?.header?.cwd
}

function enrichIntent(
  classified: { kind: RuntimeEffectKind; summary: string; target?: string },
  exec: ToolEffectExecution,
  git: GitEvidence | undefined,
  gitCwd?: string,
): RuntimeEffectIntent {
  const command = commandOf(exec.arguments)
  const parts = gitCommandParts(command)
  const targetParts = parts?.subcommand === 'push' ? pushTarget(parts.args) : {}
  // shell push 用 remote:branch；插件自有工具（merge / notify / commit_worktree）用 classifyToolEffect 给出的 target（票 / 票+仓库）。
  // shell 命令里的 remote 可能带凭据（https://user:token@host），落账本和投递给 main 前先脱敏。
  const shellTarget = targetParts.remote
    ? redactCommand(targetParts.branch ? `${targetParts.remote}:${targetParts.branch}` : targetParts.remote)
    : undefined
  const target = shellTarget ?? classified.target
  const cwd = gitCwd ?? baseCwd(exec)
  const mergeMode = classified.kind === 'merge' && exec.name === 'alflow_merge'
    ? (objectOf(exec.arguments)?.mode === 'squash' ? 'squash' as const : 'no-ff' as const)
    : undefined
  // #53 审查 B-2：notify 自动核实按内容摘要（而不是调用前不可知的 effectId）判定。
  const notifyArgs = classified.kind === 'notify' && exec.name === 'alflow_notify_user'
    ? objectOf(exec.arguments)
    : undefined
  const messageHash = notifyArgs
    ? notifyMessageHash(notifyArgs.kind, notifyArgs.title, notifyArgs.message)
    : undefined
  return {
    kind: classified.kind,
    toolName: exec.name,
    summary: classified.summary,
    argumentsHash: argumentsHash(exec.arguments),
    ...(cwd ? { cwd } : {}),
    ...(git?.head ? { headBefore: git.head } : {}),
    ...(git?.branch ? { branch: git.branch } : {}),
    ...(target ? { target } : {}),
    ...(mergeMode ? { mode: mergeMode } : {}),
    ...(messageHash ? { messageHash } : {}),
  }
}

/**
 * Hook factory for DSH's public `tools/execute` waterfall.
 *
 * The record is fsynced before `next()` dispatches the tool body. A write
 * failure throws and therefore prevents the body from running.
 */
export function createToolEffectWatcher(input: {
  store: RuntimeStore
  probe?: EffectProbe
  now?: () => number
  resolveSession?: (exec: ToolEffectExecution) => string | undefined
  /** DSH's actual current working directory for this Agent, which can differ from the persisted parent header. */
  resolveCwd?: (exec: ToolEffectExecution) => string | undefined | Promise<string | undefined>
  resolveRun?: (sessionId: string) => Promise<{ id: string; ticketId: string } | undefined>
  warn?: (message: string) => void
  /** #35：有 effect 变成 unknown 时通知宿主（宿主据此延后安排一次交给 main 的恢复波次）。 */
  onUnknown?: (effect: RuntimeEffect) => void
}) {
  const probe = input.probe ?? defaultEffectProbe
  const now = input.now ?? (() => Date.now())
  const warn = input.warn ?? ((message: string) => console.warn(`[alflow-workbench] ${message}`))

  return {
    async wrap(exec: ToolEffectExecution, next: () => Promise<ToolEffectResult>): Promise<ToolEffectResult> {
      const sessionId = exec.agent?.id
        ?? exec.agent?.session?.id
        ?? exec.agent?.session?.header?.id
        ?? input.resolveSession?.(exec)
      if (!sessionId) return next()
      const classified = classifyToolEffect(exec.name, exec.arguments)
      if (!classified) return next()
      if (highRiskRequiresForeground(exec.arguments)) {
        throw new Error(
          `${exec.name} 的 ${classified.kind} 属于高风险外部操作，必须前台执行，不能在结果未知时转入后台任务。`,
        )
      }

      let resolvedCwd: string | undefined
      try {
        resolvedCwd = await input.resolveCwd?.(exec)
      } catch (error) {
        warn(`读取会话真实工作目录失败，回退 Session header：${error instanceof Error ? error.message : String(error)}`)
      }
      const initialCwd = baseCwd(exec, resolvedCwd)
      const cwd = classified.kind === 'commit' || classified.kind === 'push'
        ? inferGitCwd(commandOf(exec.arguments), initialCwd)
        : initialCwd
      const before = cwd && (classified.kind === 'commit' || classified.kind === 'push')
        ? await probe.inspectGit(cwd)
        : undefined
      const intent = enrichIntent(classified, exec, before, cwd)
      // P2-11：只被「同 kind 且同 target」的未确认副作用拦截；别的仓库 / 别的票的操作照常放行。
      const pending = Object.values((await input.store.read()).effects).filter((effect) =>
        effect.sessionId === sessionId && unresolvedEffect(effect) && effectBlocksIntent(effect, intent))
      if (pending.length > 0) {
        const labels = pending.map((effect) =>
          `${effect.intent.kind}「${effect.intent.summary}」（effectId=${effect.id}）`).join('、')
        throw new Error(
          `该会话有结果未确认的同类副作用（同一仓库 / 同一目标）：${labels}。`
          + `请先调用 ${EFFECT_CONFIRMATION_TOOL} 核实并确认实际结果（outcome + evidence），确认前不能再次执行同类高风险操作。`,
        )
      }

      const run = await input.resolveRun?.(sessionId).catch((error: unknown) => {
        warn(`查找副作用所属 Run 失败：${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })
      let effect
      try {
        effect = await input.store.startEffect({
          sessionId,
          callId: exec.callId,
          intent,
          now: now(),
          ...(run ? { runId: run.id, ticketId: run.ticketId } : {}),
        })
      } catch (error) {
        // Fail closed. An unlogged risky action cannot be reconciled after a
        // crash, so it must not reach the tool body.
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`无法持久化副作用记录，已阻止 ${exec.name}：${message}`)
      }

      try {
        const result = await next()
        const classifiedResult = classifyToolResult(exec.name, result, before)
        let resultPatch = classifiedResult.result
        let finalState: Exclude<RuntimeEffectState, 'started'> = classifiedResult.state
        let confirmation: RuntimeEffect['confirmation']
        if (cwd && (intent.kind === 'commit' || intent.kind === 'push' || classified.kind === 'merge')) {
          const after = await probe.inspectGit(cwd).catch(() => undefined)
          if (after?.head) resultPatch = { ...resultPatch, headAfter: after.head }
          // A commit has deterministic local evidence: compare the actual
          // repository HEAD even when the shell exited non-zero. A failure
          // after `git commit` still proves execution; a failure before it
          // proves no new commit. Waiting for restart confirmation is only
          // necessary when this probe is unavailable.
          if (intent.kind === 'commit' && before?.head && after?.head) {
            const confirmedAt = now()
            if (after.head === before.head) {
              const evidence = `执行后 HEAD 仍为 ${before.head.slice(0, 12)}，没有产生新提交。`
              finalState = 'reconciled'
              confirmation = { outcome: 'not_executed', evidence, confirmedAt, decidedBy: 'host' }
              resultPatch = { ...resultPatch, detail: `自动对账：${evidence}` }
            } else {
              const evidence = `HEAD 已从 ${before.head.slice(0, 12)} 变为 ${after.head.slice(0, 12)}。`
              if (classifiedResult.state === 'unknown') {
                finalState = 'reconciled'
                confirmation = { outcome: 'executed', evidence, confirmedAt, decidedBy: 'host' }
                resultPatch = { ...resultPatch, detail: `自动对账：${evidence}` }
              }
            }
          } else if (intent.kind === 'commit' && finalState === 'unknown') {
            // P2-11：worktree 内的本地 commit 没有外部副作用，HEAD 取证失败（如 cd 失败 exit 128）
            // 只记审计，不产生 hold；push / deploy / merge / notify 的未知结果仍然 hold。
            const confirmedAt = now()
            finalState = 'reconciled'
            confirmation = {
              outcome: 'unknown_local',
              evidence: '本地 commit 结果未确认，但本地提交可由 git log / reset 核对与回退，不阻塞会话。',
              confirmedAt,
              decidedBy: 'host',
            }
            resultPatch = { ...resultPatch, detail: '本地提交：结果未知但不作为外部副作用 hold（unknown_local）。' }
          }
        }
        const finished = await input.store.finishEffect(effect.id, {
          state: finalState,
          result: resultPatch,
          ...(confirmation ? { confirmation } : {}),
          now: now(),
        })
        if (finished && unresolvedEffect(finished)) {
          input.onUnknown?.(finished)
          return appendEffectHint(result, buildEffectConfirmationHint(run?.ticketId, [finished]))
        }
        return result
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const finished = await input.store.finishEffect(effect.id, {
          state: 'unknown',
          result: { error: redactCommand(message), detail: '工具调用抛出异常；副作用结果未知。' },
          now: now(),
        }).then((value) => {
          if (value && unresolvedEffect(value)) input.onUnknown?.(value)
          return value
        }).catch((storeError: unknown) => {
          warn(`记录副作用异常失败：${storeError instanceof Error ? storeError.message : String(storeError)}`)
        })
        if (finished && unresolvedEffect(finished) && error instanceof Error) {
          // 模型只能看到异常文本，把确认指令一并带上（不改写原始错误码）。
          error.message = `${message}\n${buildEffectConfirmationHint(run?.ticketId, [finished])}`
        }
        throw error
      }
    },
  }
}

export interface ReconcileEffectResult {
  outcome: 'executed' | 'not_executed' | 'unknown'
  evidence: string
  result?: RuntimeEffectResult
}

/**
 * Use local or explicitly configured read-only evidence. Network failures and
 * ambiguous target parsing always remain unknown.
 */
export async function reconcileEffect(effect: RuntimeEffect, probe: EffectProbe = defaultEffectProbe): Promise<ReconcileEffectResult> {
  if (!unresolvedEffect(effect)) {
    return { outcome: 'unknown', evidence: '副作用记录不是 unknown 状态。' }
  }
  const cwd = effect.intent.cwd
  if (!cwd) return { outcome: 'unknown', evidence: '没有工作目录，无法核对外部结果。' }
  const git = await probe.inspectGit(cwd)
  const before = effect.intent.headBefore
  if (effect.intent.kind === 'commit') {
    if (!before || !git?.head) return { outcome: 'unknown', evidence: '调用前后 Git HEAD 证据不完整。' }
    if (git.head !== before) {
      return {
        outcome: 'executed',
        evidence: `HEAD 已从 ${before.slice(0, 12)} 变为 ${git.head.slice(0, 12)}。`,
        result: { headAfter: git.head },
      }
    }
    return {
      outcome: 'not_executed',
      evidence: `当前 HEAD 仍为调用前的 ${before.slice(0, 12)}，没有产生新提交。`,
      result: { headAfter: git.head },
    }
  }
  if (effect.intent.kind === 'push') {
    const target = effect.intent.target?.split(':')
    const remote = target?.[0]
    const branch = target?.[1] ?? effect.intent.branch ?? git?.branch
    if (!remote || !branch || !git?.head || !probe.readRemoteHead) {
      return { outcome: 'unknown', evidence: 'push 的 remote / branch / 本地 HEAD 信息不完整。' }
    }
    const remoteHead = await probe.readRemoteHead({ cwd, remote, branch })
    if (!remoteHead) return { outcome: 'unknown', evidence: '无法读取远端分支，不能证明 push 是否完成。' }
    if (remoteHead === git.head) {
      return {
        outcome: 'executed',
        evidence: `远端 ${remote}/${branch} 已等于本地 HEAD ${git.head.slice(0, 12)}。`,
        result: { headAfter: git.head, remoteHead },
      }
    }
    return {
      outcome: 'unknown',
      evidence: `远端 ${remote}/${branch} 为 ${remoteHead.slice(0, 12)}，本地 HEAD 为 ${git.head.slice(0, 12)}，无法排除未推送或并发更新。`,
      result: { headAfter: git.head, remoteHead },
    }
  }
  return {
    outcome: 'unknown',
    evidence: `${effect.intent.kind} 没有通用幂等证据，需要确认实际外部结果。`,
  }
}

export async function autoReconcileUnknownEffects(input: {
  store: RuntimeStore
  effects: readonly RuntimeEffect[]
  probe?: EffectProbe
  now?: () => number
}): Promise<{ reconciled: RuntimeEffect[]; pending: RuntimeEffect[] }> {
  const now = input.now ?? (() => Date.now())
  const reconciled: RuntimeEffect[] = []
  const pending: RuntimeEffect[] = []
  for (const effect of input.effects) {
    if (!unresolvedEffect(effect)) continue
    const outcome = await reconcileEffect(effect, input.probe)
    if (outcome.outcome === 'unknown') {
      pending.push(effect)
      continue
    }
    const confirmedOutcome = outcome.outcome
    const evidence = outcome.evidence
    const updated = await input.store.updateEffect(effect.id, (current) => {
      current.state = 'reconciled'
      current.result = {
        ...current.result,
        ...outcome.result,
        detail: `自动对账：${evidence}`,
      }
      current.confirmation = {
        outcome: confirmedOutcome,
        evidence,
        confirmedAt: now(),
        decidedBy: 'host',
      }
    }, now())
    if (updated) reconciled.push(updated)
  }
  return { reconciled, pending }
}
