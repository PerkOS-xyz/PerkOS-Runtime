import type { LocalInferenceReceiptExport } from '../../../shared/contract'

import { costLabel, PRICE_SCALE, scaledRate } from './cost-format'
export { MAX_RATE_LENGTH } from './cost-format'

type Tokens = { input: number; output: number }
type CostBasis = { tokens: Tokens } | { unavailable: string }

const safeCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

export function inferenceEstimateBasis(receipt: LocalInferenceReceiptExport | undefined): CostBasis {
  if (receipt === undefined || receipt.receipt.version !== 1) return { unavailable: 'A closed reservation receipt is required.' }
  const { usage, pendingRequests } = receipt.receipt
  if (usage.state === 'active') return { unavailable: 'Wait for the reservation to end.' }
  const { admitted, completed, failed, cancelled, tokenUsage } = usage
  if ((usage.state !== 'ended' && usage.state !== 'restarted') || ![admitted, completed, failed, cancelled, pendingRequests].every(safeCount)
    || BigInt(completed) + BigInt(failed) + BigInt(cancelled) + BigInt(pendingRequests) !== BigInt(admitted)) {
    return { unavailable: 'The receipt does not reconcile its request counts.' }
  }
  if (pendingRequests > 0) return { unavailable: 'Some requests still have no recorded outcome.' }
  if (completed === 0) return { unavailable: 'The receipt has no completed generations.' }
  if (tokenUsage === undefined || tokenUsage.counted !== completed || tokenUsage.unreported !== 0
    || ![tokenUsage.input, tokenUsage.output].every(safeCount)) {
    return { unavailable: 'Input and output token counts are required for every completed generation.' }
  }
  return { tokens: { input: tokenUsage.input, output: tokenUsage.output } }
}

export function estimateInferenceCost(tokens: Tokens, currencyCode: string, inputRate: string, outputRate: string): string | undefined {
  const input = scaledRate(inputRate)
  const output = scaledRate(outputRate)
  if (input === undefined || output === undefined || ![tokens.input, tokens.output].every(safeCount)) return
  const exact = BigInt(tokens.input) * input + BigInt(tokens.output) * output
  return costLabel(exact, PRICE_SCALE * 1_000_000n, currencyCode)
}
