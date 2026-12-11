import type { LocalInferenceReceiptExport } from '../../../shared/contract'

const RATE_SCALE = 1_000_000n
const COST_SCALE = RATE_SCALE * 1_000_000n
export const MAX_RATE_LENGTH = 16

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

function scaledRate(value: string): bigint | undefined {
  const text = value.trim()
  if (!/^(?:[0-9]{1,9}(?:\.[0-9]{1,6})?|\.[0-9]{1,6})$/.test(text)) return
  const [whole = '', fraction = ''] = text.split('.')
  return BigInt(whole || '0') * RATE_SCALE + BigInt(fraction.padEnd(6, '0'))
}

function minorAmount(amount: bigint, digits: number): string {
  if (digits === 0) return String(amount)
  const text = String(amount).padStart(digits + 1, '0')
  return text.slice(0, -digits) + '.' + text.slice(-digits)
}

export function estimateInferenceCost(tokens: Tokens, currencyCode: string, inputRate: string, outputRate: string): string | undefined {
  const input = scaledRate(inputRate)
  const output = scaledRate(outputRate)
  const currency = currencyCode.trim().toUpperCase()
  if (input === undefined || output === undefined || ![tokens.input, tokens.output].every(safeCount)
    || !Intl.supportedValuesOf('currency').includes(currency)) return
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits
  if (digits === undefined) return
  const exact = BigInt(tokens.input) * input + BigInt(tokens.output) * output
  const minor = (exact * (10n ** BigInt(digits)) + COST_SCALE / 2n) / COST_SCALE
  if (exact > 0n && minor === 0n) return 'Less than ' + currency + ' ' + minorAmount(1n, digits)
  return currency + ' ' + minorAmount(minor, digits)
}
