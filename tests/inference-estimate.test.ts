import { expect, it } from 'vitest'
import type { LocalInferenceReceiptExport, LocalInferenceReservationUsage } from '../src/shared/contract'
import { estimateInferenceCost, inferenceEstimateBasis } from '../src/renderer/src/settings/inference-estimate'

const usage: LocalInferenceReservationUsage = {
  id: 'reservation', model: 'fixture-model', state: 'ended',
  admitted: 4, completed: 2, failed: 1, cancelled: 1, upstreamRequests: 4, upstreamElapsedMs: 100,
  tokenUsage: { counted: 2, unreported: 0, input: 1_000_000, output: 1_000_000 },
}

function receipt(data: Partial<LocalInferenceReservationUsage> = {}, pendingRequests = 0): LocalInferenceReceiptExport {
  return { receipt: { version: 1, usage: { ...usage, ...data }, pendingRequests }, sha256: 'a'.repeat(64) }
}

it('reads only complete token counts from closed reconciled receipts', () => {
  for (const state of ['ended', 'restarted'] as const) {
    expect(inferenceEstimateBasis(receipt({ state }))).toEqual({ tokens: { input: 1_000_000, output: 1_000_000 } })
  }
  expect(inferenceEstimateBasis(undefined)).toEqual({ unavailable: 'A closed reservation receipt is required.' })
  expect(inferenceEstimateBasis(receipt({ state: 'active' }))).toEqual({ unavailable: 'Wait for the reservation to end.' })
  expect(inferenceEstimateBasis(receipt({ admitted: 5, state: 'restarted' }, 1))).toEqual({
    unavailable: 'Some requests still have no recorded outcome.',
  })
  expect(inferenceEstimateBasis(receipt({ admitted: 5 }))).toEqual({ unavailable: 'The receipt does not reconcile its request counts.' })
  expect(inferenceEstimateBasis(receipt({ admitted: Number.MAX_SAFE_INTEGER + 1 }))).toHaveProperty('unavailable')
  expect(inferenceEstimateBasis(receipt({ admitted: 2, completed: 0 }))).toEqual({ unavailable: 'The receipt has no completed generations.' })
})

it('requires observed safe input and output totals for every completed generation', () => {
  const tokens = usage.tokenUsage!
  for (const tokenUsage of [undefined, { ...tokens, counted: 1 }, { ...tokens, unreported: 1 },
    { ...tokens, input: Number.MAX_SAFE_INTEGER + 1 }, { ...tokens, output: -1 }, { ...tokens, output: 0.1 }]) {
    expect(inferenceEstimateBasis(receipt({ tokenUsage }))).toEqual({
      unavailable: 'Input and output token counts are required for every completed generation.',
    })
  }
  expect(inferenceEstimateBasis(receipt({ tokenUsage: { ...tokens, input: 0, output: 0 } }))).toEqual({ tokens: { input: 0, output: 0 } })
})

it('rounds the exact combined amount once to the chosen currency and keeps subunit amounts visible', () => {
  const million = { input: 1_000_000, output: 1_000_000 }
  expect(estimateInferenceCost(million, 'usd', '.1', '.205')).toBe('USD 0.31')
  expect(estimateInferenceCost(million, 'USD', '.004', '.004')).toBe('USD 0.01')
  expect(estimateInferenceCost(million, 'BHD', '1.2345', '0')).toBe('BHD 1.235')
  expect(estimateInferenceCost({ input: 100_000, output: 0 }, 'JPY', '15', '0')).toBe('JPY 2')
  expect(estimateInferenceCost({ input: 1, output: 0 }, 'USD', '0.000001', '0')).toBe('Less than USD 0.01')
  expect(estimateInferenceCost({ input: 0, output: 0 }, 'USD', '2.99', '3.99')).toBe('USD 0.00')
})

it('calculates safe large counts and rejects invalid rates, counts and currency codes', () => {
  expect(estimateInferenceCost({ input: Number.MAX_SAFE_INTEGER, output: 0 }, 'USD', '1', '0')).toBe('USD 9007199254.74')
  expect(estimateInferenceCost({ input: 1_000_000, output: 0 }, 'USD', '999999999.999999', '0')).toBe('USD 1000000000.00')
  for (const invalid of ['', '0.0000001', '1000000000', '1e3', '1,234', '-1']) {
    expect(estimateInferenceCost({ input: 2, output: 3 }, 'USD', invalid, '0')).toBeUndefined()
    expect(estimateInferenceCost({ input: 2, output: 3 }, 'USD', '0', invalid)).toBeUndefined()
  }
  expect(estimateInferenceCost({ input: Number.MAX_SAFE_INTEGER + 1, output: 0 }, 'USD', '0', '0')).toBeUndefined()
  expect(estimateInferenceCost({ input: 2, output: 3 }, 'ZZZ', '0', '0')).toBeUndefined()
})
