import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * #53：宿主按 intent 的只读核实器。
 * 只读：本模块只跑 git 只读命令 / HTTP GET，不写 git、不部署、不发送。
 * `outcome` 采用与 RuntimeEffect 一致的口径：executed / not_executed / unknown。
 */
export type VerifierOutcome = 'executed' | 'not_executed' | 'unknown'

export interface VerifierVerdict {
  outcome: VerifierOutcome
  verifier: 'merge' | 'push' | 'notify' | 'deploy'
  evidence: string
  details?: Record<string, unknown>
}

export interface VerifierProbe {
  /** git 只读命令；失败返回 undefined（超时 / 非 git 目录 / 命令错误）。 */
  git(cwd: string, args: string[], timeoutMs?: number): Promise<string | undefined>
  /** `git merge-base --is-ancestor`：true / false / undefined（无法判定）。 */
  isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean | undefined>
  lsRemote(cwd: string, remote: string, branch: string): Promise<string | undefined>
  http?(url: string, timeoutMs?: number): Promise<{ status: number; text: string } | undefined>
}

async function gitRead(cwd: string, args: string[], timeoutMs = 10_000): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 })
    return stdout.trim()
  } catch {
    return undefined
  }
}

async function ancestorRead(cwd: string, ancestor: string, descendant: string): Promise<boolean | undefined> {
  try {
    await execFileAsync('git', ['-C', cwd, 'merge-base', '--is-ancestor', ancestor, descendant], { timeout: 5_000 })
    return true
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    return code === 1 ? false : undefined
  }
}

export const defaultVerifierProbe: VerifierProbe = {
  git: gitRead,
  isAncestor: ancestorRead,
  async lsRemote(cwd, remote, branch) {
    const out = await gitRead(cwd, ['ls-remote', '--heads', remote, `refs/heads/${branch}`], 10_000)
    if (!out) return undefined
    const head = out.split(/\s+/)[0]
    return head && /^[0-9a-f]{7,64}$/i.test(head) ? head : undefined
  },
  async http(url, timeoutMs = 5_000) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(url, { signal: controller.signal })
        return { status: response.status, text: (await response.text()).slice(0, 4_000) }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return undefined
    }
  },
}

function short(value: string | undefined): string {
  return value ? value.slice(0, 12) : '无'
}

export interface MergeVerificationRepository {
  repositoryId: string
  /** 仓库（主仓 / 关联仓）的 git 目录。 */
  repoPath: string
  /** 任务分支（待合并）HEAD。 */
  branchHead?: string
  /** 合并的目标分支（通常是 main）。 */
  targetBranch: string
  /** 本次意图开始前记录的目标 HEAD（用于证明「主干没动」）。 */
  targetHeadBefore?: string
  /** 该仓库自己的票面合并记录（多仓库；缺省用 input.mergedRev / input.mergedAt）。 */
  mergedRev?: string
  mergedAt?: number
}

export interface MergeVerificationInput {
  repositories: MergeVerificationRepository[]
  ticketNumber?: number
  /** begin 时的毫秒时间戳。 */
  startedAt: number
  /** 票面合并记录（primary 的 mergedRev / mergedAt）。 */
  mergedRev?: string
  mergedAt?: number
  /** no-ff 默认；squash 用 mergedRev 的祖先关系判定（分支 head 本来就不是主干祖先）。 */
  mode?: 'no-ff' | 'squash'
  /** 是否配置了 origin。undefined = 探测 `git remote get-url origin`。 */
  hasOrigin?: boolean
}

async function backupRefsAfter(probe: VerifierProbe, repoPath: string, ticketNumber: number | undefined, startedAt: number): Promise<{ found: boolean; refs: string[]; fresh: boolean }> {
  if (ticketNumber === undefined) return { found: false, refs: [], fresh: false }
  const out = await probe.git(repoPath, ['for-each-ref', '--format=%(refname) %(creatordate:unix)', `refs/alflow/pre-merge/t-${ticketNumber}-*`])
  if (!out) return { found: false, refs: [], fresh: false }
  const lines = out.split('\n').map((line) => line.trim()).filter(Boolean)
  const parsed = lines.map((line) => {
    const [ref, at] = line.split(/\s+/)
    const seconds = Number(at)
    return { ref: ref ?? '', at: Number.isFinite(seconds) ? seconds * 1000 : undefined }
  })
  // 备份 ref 在合并前一刻打，允许 2 秒时钟误差。
  return {
    found: parsed.length > 0,
    refs: parsed.map((item) => item.ref),
    fresh: parsed.some((item) => item.at !== undefined && item.at >= startedAt - 2_000),
  }
}

/**
 * merge 核实决策表（PRD §5.2）：
 *  - executed = 本地祖先成立（squash 用 mergedRev 祖先）+ 本次开始后有备份 ref（或 mergedAt ≥ beginAt）+ 有 origin 时远端 head 含合并提交 + 票面 mergedRev。
 *  - not_executed = head 不是目标祖先 + 无新备份 ref + mergedAt 未变 + 目标 HEAD 仍等于开始前记录。
 *  - 其它（含「本地已合、origin 未推」）= unknown。
 * 多仓聚合：全部 executed → executed；全部 not_executed → not_executed；混合 → unknown。
 */
export async function verifyMerge(input: MergeVerificationInput, probe: VerifierProbe = defaultVerifierProbe): Promise<VerifierVerdict> {
  if (input.repositories.length === 0) {
    return { outcome: 'unknown', verifier: 'merge', evidence: '没有可核实的仓库（缺少 intent.repositories）。' }
  }
  const perRepo: Array<{ verdict: VerifierOutcome; line: string }> = []
  for (const repo of input.repositories) {
    const evidence: string[] = []
    const repoPath = repo.repoPath
    const targetBranch = repo.targetBranch
    let hasOrigin = input.hasOrigin
    if (hasOrigin === undefined) {
      // #53 审查 P1-3：区分「确认没有 origin」与「探测失败（超时 / 权限 / 非 git 目录）」。
      // `git remote` 成功且输出为空 = 确认无远端；返回 undefined = 探测失败 → 不能当成无 origin
      // （那会跳过远端证据，把「本地已合、origin 未推」误判 executed）。探测失败一律 unknown。
      const remotes = await probe.git(repoPath, ['remote'])
      if (remotes === undefined) {
        perRepo.push({
          verdict: 'unknown',
          line: `${repo.repositoryId}: unknown · 探测 origin 失败（git remote 不可用），无法判断远端证据`,
        })
        continue
      }
      hasOrigin = remotes.split(/\s+/).includes('origin')
    }
    const mergedRev = repo.mergedRev ?? input.mergedRev
    const mergedAt = repo.mergedAt ?? input.mergedAt
    const targetNow = await probe.git(repoPath, ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}`])
    evidence.push(`targetHead=${short(targetNow)}${repo.targetHeadBefore ? `（开始前 ${short(repo.targetHeadBefore)}）` : ''}`)
    evidence.push(`branchHead=${short(repo.branchHead)}`)
    evidence.push(`mergedRev=${short(mergedRev)}`)
    evidence.push(`mergedAt=${mergedAt ?? '无'}`)
    let ancestor: boolean | undefined
    if (input.mode === 'squash') {
      ancestor = mergedRev && targetNow
        ? await probe.isAncestor(repoPath, mergedRev, targetBranch)
        : undefined
      evidence.push(`squash mergedRev 是 ${targetBranch} 祖先=${ancestor ?? '未知'}`)
    } else {
      ancestor = repo.branchHead && targetNow
        ? await probe.isAncestor(repoPath, repo.branchHead, targetBranch)
        : undefined
      evidence.push(`${targetBranch} 已含 ${short(repo.branchHead)}=${ancestor ?? '未知'}`)
    }
    const backup = await backupRefsAfter(probe, repoPath, input.ticketNumber, input.startedAt)
    const mergedAtChanged = mergedAt !== undefined && mergedAt >= input.startedAt
    evidence.push(`备份 ref=${backup.found ? backup.refs.join('、') : '无'}（本次新增=${backup.fresh}）`)
    evidence.push(`mergedAt≥beginAt=${mergedAtChanged}`)
    let originOk: boolean | undefined
    if (hasOrigin) {
      const remoteHead = await probe.lsRemote(repoPath, 'origin', targetBranch)
      evidence.push(`origin/${targetBranch}=${short(remoteHead)}`)
      if (remoteHead && mergedRev) {
        originOk = remoteHead === mergedRev
          || await probe.isAncestor(repoPath, mergedRev, remoteHead) === true
        evidence.push(`origin 含 mergedRev=${originOk}`)
      } else if (remoteHead && repo.branchHead) {
        originOk = await probe.isAncestor(repoPath, repo.branchHead, remoteHead) === true
      }
      if (originOk === undefined) evidence.push('origin 证据不足')
    } else {
      evidence.push('无 origin（跳过远端祖先判断）')
    }
    let verdict: VerifierOutcome = 'unknown'
    if (ancestor === true && (backup.fresh || mergedAtChanged) && (!hasOrigin || originOk === true) && mergedRev) {
      verdict = 'executed'
    } else if (
      ancestor === false
      && !backup.fresh
      && !mergedAtChanged
      && repo.targetHeadBefore !== undefined
      && targetNow !== undefined
      && targetNow === repo.targetHeadBefore
    ) {
      verdict = 'not_executed'
    }
    perRepo.push({ verdict, line: `${repo.repositoryId}: ${verdict} · ${evidence.join('；')}` })
  }
  const outcomes = perRepo.map((item) => item.verdict)
  const outcome: VerifierOutcome = outcomes.every((item) => item === 'executed')
    ? 'executed'
    : outcomes.every((item) => item === 'not_executed')
      ? 'not_executed'
      : 'unknown'
  return {
    outcome,
    verifier: 'merge',
    evidence: perRepo.map((item) => item.line).join('\n').slice(0, 2_000),
    details: { repositories: perRepo.map((item) => ({ verdict: item.verdict })) },
  }
}

export interface PushVerificationInput {
  cwd: string
  remote: string
  branch: string
  /** 调用前本地 HEAD 记录。 */
  headBefore?: string
  /** 当前本地 HEAD；缺省探测 `git rev-parse HEAD`。 */
  localHead?: string
}

/** push：远端 == 本地 HEAD → executed；远端 == headBefore 且 ≠ 本地 HEAD → not_executed；其它 unknown。 */
export async function verifyPush(input: PushVerificationInput, probe: VerifierProbe = defaultVerifierProbe): Promise<VerifierVerdict> {
  const localHead = input.localHead ?? await probe.git(input.cwd, ['rev-parse', 'HEAD'])
  const remoteHead = await probe.lsRemote(input.cwd, input.remote, input.branch)
  const line = `ls-remote ${input.remote}/${input.branch}=${short(remoteHead)}；本地 HEAD=${short(localHead)}；headBefore=${short(input.headBefore)}`
  if (localHead && remoteHead === localHead) {
    return { outcome: 'executed', verifier: 'push', evidence: `远端 ${input.remote}/${input.branch} 已等于本地 HEAD ${short(localHead)}。${line}` }
  }
  if (input.headBefore && remoteHead === input.headBefore && remoteHead !== localHead) {
    return { outcome: 'not_executed', verifier: 'push', evidence: `远端仍等于调用前的 ${short(input.headBefore)}，本地 HEAD 为 ${short(localHead)}，未推送。${line}` }
  }
  return { outcome: 'unknown', verifier: 'push', evidence: `无法证明 push 结果。${line}` }
}

export interface NotifyVerificationInput {
  ticketId: string
  /**
   * #53 审查 B-2：预期内容摘要 sha256(kind + '\n' + title + '\n' + message)。
   * 缺 messageHash → unknown（不按调用方可控的 effectId 是否存在来猜）。
   */
  messageHash?: string
  /**
   * 宿主按内容 + 写入会话在本机收件箱查到的事实（见 host/effect-verifier）：
   *  - found：同票 + 同 messageHash（给出执行会话时还要同会话）的留言存在 → executed
   *  - missing：收件箱账本完好、明确没有该内容的留言 → not_executed
   *  - session_mismatch：内容命中但写入会话不是执行会话 → unknown
   *  - trimmed：收件箱可能被裁剪、无法判定 → unknown
   */
  lookup?: 'found' | 'missing' | 'trimmed' | 'session_mismatch'
}

/**
 * #53 审查 B-2 / 安全 S-1：notify 只按内容摘要 + 写入会话判定，不再看 effectId 是否存在
 * （effectId 是调用方完全可控的键，agent 写一条无关留言就能伪造「已执行」）。
 */
export async function verifyNotify(input: NotifyVerificationInput): Promise<VerifierVerdict> {
  if (!input.messageHash) {
    return {
      outcome: 'unknown',
      verifier: 'notify',
      evidence: 'intent 缺 messageHash（内容摘要），无法按内容核实 notify，按 #35 交给 agent 确认。',
    }
  }
  const digest = input.messageHash.slice(0, 32)
  if (input.lookup === 'found') {
    return { outcome: 'executed', verifier: 'notify', evidence: `收件箱存在同票、同 messageHash=${digest}… 的留言。` }
  }
  if (input.lookup === 'missing') {
    return { outcome: 'not_executed', verifier: 'notify', evidence: `收件箱账本完好且不存在 messageHash=${digest}… 的留言。` }
  }
  if (input.lookup === 'session_mismatch') {
    return {
      outcome: 'unknown',
      verifier: 'notify',
      evidence: '存在同 messageHash 的留言，但写入会话不是该 effect 的执行会话；无法确认是本次通知，按 #35 交给 agent 确认。',
    }
  }
  return {
    outcome: 'unknown',
    verifier: 'notify',
    evidence: '未能取得可判定的 notify 内容核实结果（收件箱可能已被裁剪）；按 #35 交给 agent 确认。',
  }
}

export interface DeployVerificationInput {
  /** 健康检查 URL（只读 GET）。 */
  healthUrl?: string
  /** 版本接口 URL（只读 GET），返回文本 / JSON；需匹配 expectedCommit / expectedVersion。 */
  versionUrl?: string
  expectedCommit?: string
  expectedVersion?: string
}

/** deploy：health 通过且 version 含 intent 的 commit / 版本 → executed；否则 unknown（永不自动判未执行）。 */
export async function verifyDeploy(input: DeployVerificationInput, probe: VerifierProbe = defaultVerifierProbe): Promise<VerifierVerdict> {
  if (!probe.http || !input.healthUrl || !input.versionUrl || (!input.expectedCommit && !input.expectedVersion)) {
    return { outcome: 'unknown', verifier: 'deploy', evidence: '缺少 health / version 地址或期望 commit / 版本，无法自动证实。' }
  }
  const health = await probe.http(input.healthUrl)
  const version = await probe.http(input.versionUrl)
  const healthOk = !!health && health.status >= 200 && health.status < 300
  const text = version?.text ?? ''
  const versionOk = !!version && version.status >= 200 && version.status < 300
    && ((!!input.expectedCommit && text.includes(input.expectedCommit)) || (!!input.expectedVersion && text.includes(input.expectedVersion)))
  const evidence = `health=${health?.status ?? '超时'}；version=${version?.status ?? '超时'}；期望=${input.expectedCommit ?? input.expectedVersion ?? '无'}；匹配=${versionOk}`
  if (healthOk && versionOk) return { outcome: 'executed', verifier: 'deploy', evidence }
  return { outcome: 'unknown', verifier: 'deploy', evidence }
}
