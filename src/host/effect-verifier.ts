import type { WorkbenchService } from '../domain/service'
import type { Project, Ticket } from '../domain/types'
import type { RuntimeEffect } from '../runtime/types'
import {
  defaultVerifierProbe,
  verifyMerge,
  verifyNotify,
  verifyPush,
  type MergeVerificationRepository,
  type VerifierProbe,
  type VerifierVerdict,
} from '../runtime/verifiers'
import { INBOX_MAX } from '../store/json-store'

type HostState = Awaited<ReturnType<WorkbenchService['snapshot']>>['state']

type NotifyLookup = 'found' | 'missing' | 'trimmed' | 'session_mismatch'

/**
 * #53 审查 B-2：notify 自动核实只按「同票 + 同 messageHash + 同执行会话」在本机收件箱判。
 * 不再按调用方可控的 effectId 是否存在来猜（agent 写一条无关留言就能伪造「已执行」）。
 * 收件箱到达上限说明可能发生裁剪 → unknown（不能判 not_executed）；intent 缺 messageHash → 交给 verifyNotify 返回 unknown。
 */
function notifyLookup(state: HostState, ticketId: string, messageHash: string | undefined, sessionId: string | undefined): NotifyLookup | undefined {
  if (!messageHash) return undefined
  const inbox = state.inbox ?? []
  const hits = inbox.filter((item) =>
    item.ticketId === ticketId
    && item.type === 'agent_message'
    && Array.isArray(item.messageHashes)
    && item.messageHashes.includes(messageHash))
  if (hits.length > 0) {
    if (sessionId && !hits.some((item) => item.actorSessionId === sessionId)) return 'session_mismatch'
    return 'found'
  }
  if (inbox.length >= INBOX_MAX) return 'trimmed'
  return 'missing'
}

interface RepoDescriptor extends MergeVerificationRepository {
  mergedAt?: number
}

function targetBranch(project: Project | undefined): string {
  return project?.releaseBranch || project?.baseBranch || 'main'
}

function repoPathFor(project: Project | undefined, repositoryId: string): string | undefined {
  if (!project) return undefined
  if (repositoryId === 'primary') return project.repoPath
  return project.repositories?.find((item) => item.id === repositoryId)?.repoPath
}

function repositoryIds(ticket: Ticket, project: Project | undefined): string[] {
  const ids = ['primary', ...(project?.repositories?.map((item) => item.id) ?? [])]
  return [...new Set(ids)]
}

async function probeGit(probe: VerifierProbe, cwd: string, args: string[]): Promise<string | undefined> {
  return await probe.git(cwd, args)
}

/**
 * #53：把「运行账本 effect / 同步账本 side effect」翻译成宿主只读核实器的输入。
 * 所有 git / HTTP 探测都走注入的 VerifierProbe（测试可替换；默认只读）。
 */
export function createHostEffectVerifier(service: WorkbenchService, probe: VerifierProbe = defaultVerifierProbe) {
  async function stateOf(): Promise<HostState> {
    return (await service.snapshot()).state
  }

  async function mergeRepositoriesFromTicket(
    state: HostState,
    ticket: Ticket,
    project: Project | undefined,
    repoIds: string[],
  ): Promise<RepoDescriptor[] | undefined> {
    if (!project?.repoPath && !project?.repositories?.length) return undefined
    const out: RepoDescriptor[] = []
    for (const id of repoIds) {
      const repoPath = repoPathFor(project, id)
      if (!repoPath) return undefined
      const ref = id === 'primary' ? ticket.worktree?.branch : ticket.repositoryWorktrees?.[id]?.branch
      const branchHead = ref
        ? await probeGit(probe, repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${ref}`])
        : undefined
      const merged = id === 'primary'
        ? { mergedRev: ticket.mergedRev, mergedAt: ticket.mergedAt }
        : { mergedRev: ticket.repositoryMerges?.[id]?.mergedRev, mergedAt: ticket.repositoryMerges?.[id]?.mergedAt }
      out.push({
        repositoryId: id,
        repoPath,
        branchHead,
        targetBranch: targetBranch(project),
        ...merged,
      })
    }
    return out
  }

  /** 运行账本 effect（本机 tool watcher）：merge / push / notify。 */
  async function verifyRuntimeEffect(effect: RuntimeEffect): Promise<VerifierVerdict> {
    const state = await stateOf()
    const ticket = state.tickets.find((item) => item.id === effect.ticketId)
    const project = state.projects.find((item) => item.id === ticket?.projectId)
    const kind = effect.intent.kind
    if (kind === 'merge') {
      if (!ticket || !project) {
        return { outcome: 'unknown', verifier: 'merge', evidence: '任务 / 项目不存在，无法自动核实 merge。' }
      }
      const repositories = await mergeRepositoriesFromTicket(state, ticket, project, repositoryIds(ticket, project))
      if (!repositories) return { outcome: 'unknown', verifier: 'merge', evidence: '缺少仓库路径或任务分支，无法自动核实 merge。' }
      return await verifyMerge({
        repositories,
        ticketNumber: ticket.number,
        startedAt: effect.startedAt,
        mode: effect.intent.mode === 'squash' ? 'squash' : 'no-ff',
      }, probe)
    }
    if (kind === 'push') {
      const cwd = effect.intent.cwd
      const target = effect.intent.target?.split(':')
      const remote = target?.[0]
      const branch = target?.[1] ?? effect.intent.branch
      if (!cwd || !remote || !branch) {
        return { outcome: 'unknown', verifier: 'push', evidence: 'push 的 cwd / remote / branch 信息不完整。' }
      }
      return await verifyPush({ cwd, remote, branch, headBefore: effect.intent.headBefore }, probe)
    }
    if (kind === 'notify') {
      return await verifyNotify({
        ticketId: effect.ticketId ?? '',
        messageHash: effect.intent.messageHash,
        lookup: notifyLookup(state, effect.ticketId ?? '', effect.intent.messageHash, effect.sessionId),
      })
    }
    return {
      outcome: 'unknown',
      verifier: kind === 'deploy' ? 'deploy' : 'notify',
      evidence: `${kind} 在运行账本里没有可用的只读证据（无内置核实器），按 #35 交给 agent 确认。`,
    }
  }


  return {
    verifyRuntimeEffect,
  }
}
