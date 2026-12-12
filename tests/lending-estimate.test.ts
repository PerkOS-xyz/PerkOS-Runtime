import { describe, expect, it } from 'vitest'
import type { LendingReconciliation } from '../src/shared/contract'
import { estimateLendingCost } from '../src/renderer/src/settings/lending-estimate'

const agreed: LendingReconciliation = {
  state: 'matched', matchedReceipts: 3, pendingClaims: 0, divergentClaims: 0, metering: 'agreed',
  observedUsage: { tasks: 2, tokens: 1_000_000, minutes: 2.5 },
}

describe('reconciled lending cost', () => {
  it('prices all agreed runs and divides by distinct accepted deliveries', () => {
    expect(estimateLendingCost(agreed, 'usd', '7', '2', '3')).toEqual({ total: 'USD 15.00', perAcceptedTask: 'USD 7.50' })
    expect(estimateLendingCost(agreed, 'JPY', '7', '2', '')).toEqual({ total: 'JPY 12', perAcceptedTask: 'JPY 6' })
  })

  it('reports total overhead before there is an accepted result', () => {
    expect(estimateLendingCost({ ...agreed, observedUsage: { ...agreed.observedUsage, tasks: 0 } }, 'USD', '7', '2', '')).toEqual({
      total: 'USD 12.00',
    })
  })

  it('includes confirmed revocations without counting them as deliveries', () => {
    const revokedOnly: LendingReconciliation = {
      ...agreed, matchedReceipts: 0, matchedRevocations: 1,
      observedUsage: { tasks: 0, tokens: 7, minutes: 0.02 },
    }
    expect(estimateLendingCost(revokedOnly, 'USD', '1000', '0', '0.25')).toEqual({ total: 'USD 0.26' })

    const mixed: LendingReconciliation = {
      ...agreed, matchedRevocations: 1,
      observedUsage: { tasks: 2, tokens: 1_500_000, minutes: 3.5 },
    }
    expect(estimateLendingCost(mixed, 'USD', '7', '2', '3')).toEqual({
      total: 'USD 20.50', perAcceptedTask: 'USD 10.25',
    })
  })

  it('rounds only after dividing and preserves metered fractional minutes', () => {
    const decimal = { ...agreed, observedUsage: { tasks: 2, tokens: 0, minutes: 4e-7 } }
    expect(estimateLendingCost(decimal, 'USD', '0', '1000000', '')).toEqual({ total: 'USD 0.40', perAcceptedTask: 'USD 0.20' })
    expect(estimateLendingCost(agreed, 'USD', '0', '0', '.013')).toEqual({
      total: 'USD 0.01', perAcceptedTask: 'USD 0.01',
    })
    expect(estimateLendingCost(agreed, 'USD', '0', '0', '.009')).toEqual({
      total: 'USD 0.01', perAcceptedTask: 'Less than USD 0.01',
    })
  })

  it('requires agreed meters and valid rates before displaying an amount', () => {
    expect(estimateLendingCost({ ...agreed, state: 'pending' }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, metering: 'different' }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, metering: undefined }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, matchedRevocations: 1, metering: 'different' }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, matchedRevocations: 1, pendingClaims: 1 }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, matchedRevocations: -1 }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, matchedReceipts: 0 }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, matchedReceipts: 0, matchedRevocations: 1 }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, observedUsage: { tasks: 4, tokens: 3, minutes: 1 } }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost({ ...agreed, observedUsage: { ...agreed.observedUsage, minutes: Number.POSITIVE_INFINITY } }, 'USD', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost(agreed, 'not-currency', '7', '2', '')).toBeUndefined()
    expect(estimateLendingCost(agreed, 'USD', '7', '-2', '')).toBeUndefined()
    expect(estimateLendingCost(agreed, 'USD', '7', '2', '0.0000001')).toBeUndefined()
  })
})
