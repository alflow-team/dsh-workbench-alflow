// #150 S2：按 PRD §4.6 的 JSON 夹具跑一次响应映射（S1 的 preview-api.md 未落，不依赖 S1 部署）。
import { describe, expect, it } from 'vitest'
import fixture from './fixtures/remote-preview-contract.json'
import type { RemotePreviewRecord } from '../src/domain/types'
import { remotePreviewOnResponse } from '../src/domain/remote-preview'

const NOW = 1_800_000_000_000
const base = (over: Partial<RemotePreviewRecord> = {}): RemotePreviewRecord => ({ state: 'deploying', since: NOW - 1000, ...over })

describe('PRD §4.6 JSON 夹具', () => {
  it('200 → ready(remote)', () => {
    const next = remotePreviewOnResponse(base(), { now: NOW, status: fixture.uploadOk.status, body: fixture.uploadOk.body })
    expect(next).toMatchObject({ state: 'ready', readyMode: 'remote', runId: 'fixture-run-1', expiresAt: 1800000000000 })
  })

  it('200 cleaned → notice（票号可展示）', () => {
    const next = remotePreviewOnResponse(base(), { now: NOW, status: fixture.uploadCleaned.status, body: fixture.uploadCleaned.body })
    expect(next.notice?.count).toBe(2)
    expect(next.notice?.tickets).toEqual([{ ticketId: 'other-1', number: 12 }, { ticketId: 'other-2', number: 15 }])
  })

  it('200 degrade → ready(local)，两条 reason 分开', () => {
    expect(remotePreviewOnResponse(base(), { now: NOW, status: 200, body: fixture.degradeStorage.body })).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'storage' })
    expect(remotePreviewOnResponse(base(), { now: NOW, status: 200, body: fixture.degradeActive.body })).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'active' })
  })

  it('400 → failed(invalid_query)；401 → unpaired；429 → limited（retryAt）', () => {
    expect(remotePreviewOnResponse(base(), { now: NOW, status: 400, body: fixture.invalidQuery.body }).failedReason).toBe('invalid_query')
    expect(remotePreviewOnResponse(base(), { now: NOW, status: 401, body: fixture.unauthorized.body }).state).toBe('unpaired')
    expect(remotePreviewOnResponse(base(), { now: NOW, status: 429, body: fixture.limited.body })).toMatchObject({ state: 'limited', retryAt: NOW + 120_000 })
  })

  it('413（JSON 或 Nginx HTML）→ ready(local, too_large)；5xx → failed(server)', () => {
    expect(remotePreviewOnResponse(base(), { now: NOW, status: fixture.tooLarge.status, body: fixture.tooLarge.body })).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large', max: 10485760 })
    expect(remotePreviewOnResponse(base(), { now: NOW, status: fixture.tooLargeHtml.status, body: undefined })).toMatchObject({ state: 'ready', readyMode: 'local', readyReason: 'too_large' })
    expect(remotePreviewOnResponse(base(), { now: NOW, status: fixture.serverError.status, body: undefined }).failedReason).toBe('server')
  })
})
