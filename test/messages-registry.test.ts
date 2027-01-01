// #130 消息治理：统一消息注册表、写入校验、确定性 id 与 legacy 分类。
import { describe, expect, it } from 'vitest'
import {
  ACK_MESSAGE_TTL_MS,
  MESSAGE_REGISTRY,
  MESSAGE_REGISTRY_LIST,
  MESSAGE_TYPES,
  classifyLegacyInbox,
  deterministicMessageId,
  getMessageEntry,
  registryIntegrityErrors,
  validateMessageWrite,
} from '../src/domain/messages'

describe('#130 注册表完整性', () => {
  it('#142 注册表条目数（user 11、main 10 含 dsh 2、log 10、local 1；R-8 新增 user.owner_rebound；#56 新增 main.needs_mapping；#150 新增 user.preview_cleaned）', () => {
    const counts = { user: 0, main: 0, log: 0, local: 0, dsh: 0 }
    for (const e of MESSAGE_REGISTRY_LIST) counts[e.recipient] += 1
    expect(counts).toEqual({ user: 11, main: 10, log: 10, local: 1, dsh: 2 })
    expect(MESSAGE_TYPES).toHaveLength(34)
    expect(registryIntegrityErrors()).toEqual([])
  })

  it('每个条目都有 recipient / legacy / resolveCondition / actionPolicy / channels', () => {
    for (const e of MESSAGE_REGISTRY_LIST) {
      expect(e.recipient, e.messageType).toBeTruthy()
      expect(e.resolveCondition, e.messageType).toBeTruthy()
      expect(e.actionPolicy, e.messageType).toBeTruthy()
      expect(e.channels.length, e.messageType).toBeGreaterThan(0)
      expect(e.resolveCondition, e.messageType).not.toBe('')
    }
    expect(MESSAGE_REGISTRY['user.acceptance']).toBeTruthy()
    expect(MESSAGE_REGISTRY['log.unknown_legacy']).toBeTruthy()
    expect(MESSAGE_REGISTRY['user.blocking_failure']).toBeTruthy()
  })

  it('user 类型全部声明默认/白名单动作；ack 型只给 user.release_result 30 天 TTL', () => {
    for (const e of MESSAGE_REGISTRY_LIST.filter((x) => x.recipient === 'user')) {
      expect(e.actionPolicy.mode === 'fixed' ? !!e.actionPolicy.default : true, e.messageType).toBe(true)
    }
    const withTtl = MESSAGE_REGISTRY_LIST.filter((e) => e.ttlMs !== undefined).map((e) => e.messageType)
    expect(withTtl).toEqual(['user.release_result'])
    expect(ACK_MESSAGE_TTL_MS).toBe(30 * 24 * 60 * 60_000)
  })

  it('8 类 InboxType 都有 legacy 映射目标（写入注册表 legacyType 或分类器处理）', () => {
    const types = ['task_stuck', 'task_timeout', 'user_action_required', 'disk_usage', 'env_ready', 'env_failed', 'agent_message', 'main_changed'] as const
    for (const type of types) {
      const result = classifyLegacyInbox({ type, detail: 'x', actor: 'host' })
      expect(getMessageEntry(result.messageType), `${type} -> ${result.messageType}`).toBeTruthy()
    }
  })
})

describe('#130 写入校验', () => {
  it('未登记 messageType 拒绝', () => {
    const v = validateMessageWrite({ messageType: 'user.not_registered', factKey: 'f', ticketId: 't', detail: 'x' })
    expect(v.ok).toBe(false)
    expect(v.errors[0]?.code).toBe('unknown_message_type')
  })

  it('user 类型缺 whatUserMustDo / action 拒绝；固定动作可补默认', () => {
    const missing = validateMessageWrite({ messageType: 'user.review', factKey: 'f', ticketId: 't', detail: 'x' })
    expect(missing.ok).toBe(false)
    expect(missing.errors.map((e) => e.code)).toContain('action_required')
    expect(missing.errors.map((e) => e.code)).toContain('what_user_must_do_required')

    const blank = validateMessageWrite({ messageType: 'user.review', factKey: 'f', ticketId: 't', detail: 'x', whatUserMustDo: '   ', action: { label: '回复', focus: 'reply' } })
    expect(blank.ok).toBe(false)
    expect(blank.errors.map((e) => e.code)).toContain('what_user_must_do_required')

    const fixed = validateMessageWrite({ messageType: 'user.question', factKey: 'f', ticketId: 't', detail: 'x' })
    expect(fixed.ok).toBe(true)
    expect(fixed.fields!.action).toMatchObject({ label: '回复', target: { surface: 'ticket', focus: 'reply' } })
    expect(fixed.fields?.whatUserMustDo).toBeTruthy()
  })

  it('非法 label / focus / 多 action 拒绝；review 只允许 回复 或 查看交付物', () => {
    for (const action of [
      { label: '请查看详情', focus: 'reply' },
      { label: '回复', focus: 'deliverable' },
      { label: '查看交付物', focus: 'confirm' },
    ]) {
      const v = validateMessageWrite({ messageType: 'user.review', factKey: 'f', ticketId: 't', whatUserMustDo: '看交付物', action })
      expect(v.ok, JSON.stringify(action)).toBe(false)
    }
    const ok = validateMessageWrite({ messageType: 'user.review', factKey: 'f', ticketId: 't', whatUserMustDo: '看交付物并确认', action: { label: '查看交付物', focus: 'deliverable' } })
    expect(ok.ok).toBe(true)
    expect(ok.fields?.action?.target).toMatchObject({ surface: 'ticket', focus: 'deliverable' })

    const confirm = validateMessageWrite({ messageType: 'user.confirm', factKey: 'f', ticketId: 't', whatUserMustDo: '确认方向', action: { label: '去确认', focus: 'confirm' } })
    expect(confirm.ok).toBe(true)
    expect(confirm.fields?.action?.target).toMatchObject({ focus: 'confirm' })
  })

  it('main/log 不允许携带用户 action / whatUserMustDo', () => {
    const v = validateMessageWrite({ messageType: 'main.result_missing', factKey: 'f', ticketId: 't', action: { label: '回复', focus: 'reply' }, whatUserMustDo: '处理' })
    expect(v.ok).toBe(false)
    expect(v.errors.map((e) => e.code)).toContain('user_fields_on_non_user')
    expect(validateMessageWrite({ messageType: 'main.env_failed', factKey: 'f', ticketId: 't' }).ok).toBe(true)
  })

  it('local / dsh 类型不写入本地队列', () => {
    expect(validateMessageWrite({ messageType: 'user.app_update', factKey: 'f' }).ok).toBe(false)
    expect(validateMessageWrite({ messageType: 'main.subagent_settled', factKey: 'f' }).ok).toBe(false)
  })

  it('确定性 id 由 scope + factKey 派生、跨调用稳定且 ≤120', () => {
    const a = deterministicMessageId('p1', 'ticket:t1:acceptance:n1')
    const b = deterministicMessageId('p1', 'ticket:t1:acceptance:n1')
    const c = deterministicMessageId('p1', 'ticket:t1:acceptance:n2')
    const d = deterministicMessageId('p2', 'ticket:t1:acceptance:n1')
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    expect(a).not.toBe(d)
    expect(a.length).toBeLessThanOrEqual(120)
    expect(a.startsWith('msg_')).toBe(true)
  })
})

describe('#130 legacy 分类（附录 B）', () => {
  const base = { type: 'user_action_required', detail: 'x', actor: 'host' }

  it('运维/系统类一律不成为用户待办', () => {
    expect(classifyLegacyInbox({ ...base, type: 'env_ready' })).toMatchObject({ messageType: 'log.env_ready', recipient: 'log' })
    expect(classifyLegacyInbox({ ...base, type: 'env_failed' })).toMatchObject({ messageType: 'main.env_failed', recipient: 'main', status: 'pending' })
    expect(classifyLegacyInbox({ ...base, type: 'disk_usage' })).toMatchObject({ messageType: 'main.disk_usage', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, type: 'main_changed' })).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log' })
    expect(classifyLegacyInbox({ ...base, type: 'task_stuck', degradedFrom: 'main_changed' })).toMatchObject({
      messageType: 'log.unknown_legacy', recipient: 'log', degradedFrom: 'main_changed',
    })
    expect(classifyLegacyInbox({ ...base, type: 'unknown_type' })).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log' })
    expect(classifyLegacyInbox({ ...base, type: '' })).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log' })
  })

  it('user_action_required 各 producer 按文案/键路由', () => {
    expect(classifyLegacyInbox({ ...base, dedupeKey: 'status_flap:p1', detail: '两台设备间来回覆盖' })).toMatchObject({ messageType: 'main.status_conflict', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, detail: '节点「开发」的自动续跑已停止：超时' })).toMatchObject({ messageType: 'main.resume_blocked', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, reason: 'missing_result', detail: '子代理结束但没有可解析的 ALFLOW_RESULT' })).toMatchObject({ messageType: 'main.result_missing', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, dedupeKey: 't1:dev:2:gate_missing_verdict', detail: '任意' })).toMatchObject({ messageType: 'main.result_missing', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, detail: '测试环境：真机被 #1 占用，2 张票在排队（#2）' })).toMatchObject({ messageType: 'main.env_contention', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, detail: '检测到结果未确认的副作用：e1' })).toMatchObject({ messageType: 'main.resume_blocked', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, detail: '任意未知提醒' })).toMatchObject({ messageType: 'log.unknown_legacy', recipient: 'log' })
  })

  it('等待用户决策：明确问题模式（无上下文也保留）与当前 openQuestion 校验', () => {
    const input = { ...base, ticketId: 't1', detail: '等待用户决策：选 A 还是 B？' }
    expect(classifyLegacyInbox(input)).toMatchObject({
      messageType: 'user.question', recipient: 'user', status: 'pending',
      legacyType: 'user_action_required', resolveCondition: 'question.answered',
    })
    expect(classifyLegacyInbox(input).action).toMatchObject({ label: '回复', target: { surface: 'ticket', ticketId: 't1', focus: 'reply' } })
    expect(classifyLegacyInbox(input, { hasOpenQuestion: true })).toMatchObject({ messageType: 'user.question', status: 'pending' })
    expect(classifyLegacyInbox(input, { hasOpenQuestion: false })).toMatchObject({ messageType: 'user.question', status: 'withdrawn' })
    expect(classifyLegacyInbox(input, { ticketFinal: true })).toMatchObject({ status: 'withdrawn' })
  })

  it('agent_message：host info 按来源转 main/log；main review/feedback 仅在当前有效时保留', () => {
    expect(classifyLegacyInbox({ ...base, type: 'agent_message', kind: 'info', actor: 'host', detail: '已自动续跑 1 次' })).toMatchObject({ messageType: 'log.auto_resume', recipient: 'log' })
    expect(classifyLegacyInbox({ ...base, type: 'agent_message', kind: 'info', actor: 'host', detail: '启动恢复清单' })).toMatchObject({ messageType: 'log.startup_recovery', recipient: 'log' })
    expect(classifyLegacyInbox({ ...base, type: 'agent_message', kind: 'info', actor: 'host', title: '副作用结果待确认，已交由 agent 核实' })).toMatchObject({ messageType: 'main.effect_confirm', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, type: 'agent_message', kind: 'info', actor: 'host', title: '环境模板可能配置错误' })).toMatchObject({ messageType: 'main.env_template_hint', recipient: 'main' })
    expect(classifyLegacyInbox({ ...base, type: 'agent_message', kind: 'info', actor: 'host', detail: '进展' })).toMatchObject({ messageType: 'log.progress', recipient: 'log' })

    const review = { ...base, type: 'agent_message', kind: 'review', actor: 'main', ticketId: 't1', detail: '看交付物' }
    expect(classifyLegacyInbox(review)).toMatchObject({ messageType: 'main.child_question', recipient: 'main' })
    expect(classifyLegacyInbox(review, { isLatestReview: true })).toMatchObject({ messageType: 'user.review', recipient: 'user', status: 'pending' })
    expect(classifyLegacyInbox(review, { isLatestReview: true, gateKind: 'acceptance' })).toMatchObject({ messageType: 'user.acceptance', recipient: 'user' })
    expect(classifyLegacyInbox(review, { isLatestReview: false })).toMatchObject({ messageType: 'user.review', status: 'withdrawn' })
    expect(classifyLegacyInbox(review, { ticketArchived: true })).toMatchObject({ status: 'withdrawn' })

    const feedback = { ...base, type: 'agent_message', kind: 'feedback', actor: 'main', ticketId: 't1', detail: '确认方向' }
    const normalized = classifyLegacyInbox(feedback, { isLatestReview: true })
    expect(normalized).toMatchObject({ messageType: 'user.confirm', recipient: 'user' })
    expect(normalized.action).toMatchObject({ label: '去确认', target: { focus: 'confirm' } })
  })

  it('归档/终态/孤儿票下分类仍保留原类型但关闭（不用 read 代替关闭）', () => {
    for (const result of [
      classifyLegacyInbox({ ...base, type: 'env_failed' }, { ticketArchived: true }),
      classifyLegacyInbox({ ...base, type: 'disk_usage' }, { ticketExists: false }),
    ]) {
      expect(result.status).not.toBe('pending')
    }
  })
})
