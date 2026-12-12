import type { LendingReconciliation } from '../../../shared/contract'
import { costLabel, PRICE_SCALE, scaledRate } from './cost-format'

type LendingEstimate = { total: string; perAcceptedTask?: string }

/** Keep the meter's decimal representation until rounding the final monetary amounts. */
function decimalRatio(value: number): { numerator: bigint; denominator: bigint } {
  const [decimal = '0', exponent = '0'] = String(value).split('e')
  const [whole = '0', fraction = ''] = decimal.split('.')
  const digits = BigInt(whole + fraction)
  const scale = Number(exponent) - fraction.length
  return scale >= 0 ? { numerator: digits * 10n ** BigInt(scale), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-scale) }
}

export function estimateLendingCost(result: LendingReconciliation, currencyCode: string, tokenRate: string, minuteRate: string,
  otherCosts: string): LendingEstimate | undefined {
  if (result.state !== 'matched' || result.metering !== 'agreed' || result.pendingClaims !== 0 || result.divergentClaims !== 0) return
  const { matchedReceipts, matchedRevocations = 0 } = result
  if (!Number.isSafeInteger(matchedReceipts) || matchedReceipts < 0 || !Number.isSafeInteger(matchedRevocations) || matchedRevocations < 0
    || (matchedReceipts === 0 && matchedRevocations === 0)) return
  const { tasks, tokens, minutes } = result.observedUsage
  if (!Number.isSafeInteger(tasks) || tasks < 0 || tasks > matchedReceipts
    || !Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(minutes) || minutes < 0) return
  const perMillion = scaledRate(tokenRate)
  const perMinute = scaledRate(minuteRate)
  const overhead = scaledRate(otherCosts.trim() === '' ? '0' : otherCosts)
  if (perMillion === undefined || perMinute === undefined || overhead === undefined) return

  const execution = decimalRatio(minutes)
  const million = 1_000_000n
  const numerator = BigInt(tokens) * perMillion * execution.denominator
    + execution.numerator * perMinute * million + overhead * million * execution.denominator
  const denominator = PRICE_SCALE * million * execution.denominator
  const total = costLabel(numerator, denominator, currencyCode)
  if (total === undefined) return
  return tasks === 0 ? { total } : { total, perAcceptedTask: costLabel(numerator, denominator * BigInt(tasks), currencyCode) }
}
