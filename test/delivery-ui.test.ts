import { describe, expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  deviceDeliveryLabel,
  localDeliveryDeviceItems,
  shouldShowDeliveryTargets,
} from '../client/delivery'
import type { DeliveryTargetState } from '../client/api'
import type { DeviceRecord } from '../src/env/devices'
import type { Ticket } from '../src/domain/types'

function ticket(overrides: {
  status?:
    | 'req-review'
    | 'code-review'
    | 'qa-testing'
    | 'merge'
    | 'staging-deploy'
  commit?: string
  targets?: Record<string, DeliveryTargetState>
}) {
  return {
    status: overrides.status ?? 'req-review',
    mergedAt: undefined,
    deployedAt: undefined,
    delivery: {
      ...(overrides.commit ? { code: { commit: overrides.commit } } : {}),
      ...(overrides.targets ? { targets: overrides.targets } : {}),
    },
  }
}

describe('delivery status visibility', () => {
  it.each(['code-review', 'qa-testing', 'merge'] as const)(
    'shows device targets in %s once the ticket has a commit',
    (status) => {
      expect(shouldShowDeliveryTargets(ticket({ status, commit: 'abc123' }))).toBe(true)
    },
  )

  it('shows targets when verification exists even if the workflow uses a new custom stage', () => {
    expect(shouldShowDeliveryTargets(ticket({
      status: 'qa-testing',
      targets: { 'device:real': { status: 'verified' } },
    }))).toBe(true)
  })

  it('keeps targets hidden before a ticket has produced any code or verification', () => {
    expect(shouldShowDeliveryTargets(ticket({ status: 'req-review' }))).toBe(false)
  })

  it('renders an auto-registered real phone with its type and serial', () => {
    const device = {
      id: 'real-1',
      kind: 'real',
      serial: 'FEC0219A18013970',
      registeredAt: 1,
      lastSeenAt: 2,
      online: true,
    } satisfies DeviceRecord
    expect(deviceDeliveryLabel(device)).toBe('真机 · FEC0219A18013970')
  })

  it('keeps confirmed local devices visible even before package / bundle config is filled', () => {
    const items = localDeliveryDeviceItems([{
      id: 'real-local',
      kind: 'real',
      serial: 'FEC0219A18013970',
      online: true,
      registeredAt: 1,
      lastSeenAt: 2,
    }])
    expect(items).toEqual([expect.objectContaining({
      id: 'device:real-local',
      kind: 'android',
      online: true,
      configured: false,
      label: '真机 · FEC0219A18013970',
    })])
  })




})
