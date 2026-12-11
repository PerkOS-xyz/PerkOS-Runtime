import { createHash } from 'node:crypto'
import type { LocalInferenceReceiptExport, LocalInferenceReservationUsage } from '../shared/contract'
import { field } from './core/json'
import { readJson, writeJson } from './core/store'

export const MAX_RECEIPT_MODEL_LENGTH = 256

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Reopen one observation, without reviving the reservation or settling an unfinished request. */
export function readInferenceReceipt(file: string): LocalInferenceReservationUsage | undefined {
  let saved: unknown
  try { saved = readJson(file, undefined) }
  // Silent: a missing or unreadable receipt leaves the panel without stored usage.
  catch { return undefined }
  if (field(saved, 'version') !== 1) return undefined
  const stored = field(saved, 'usage') as Partial<LocalInferenceReservationUsage> | undefined
  if (!stored) return undefined
  const { id, model, state, admitted, completed, failed, cancelled, upstreamRequests, upstreamElapsedMs, tokenUsage } = stored
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof model !== 'string' || model.length > MAX_RECEIPT_MODEL_LENGTH
    || (state !== 'active' && state !== 'ended' && state !== 'restarted')
    || !count(admitted) || !count(completed) || !count(failed) || !count(cancelled)
    || !count(upstreamRequests) || !count(upstreamElapsedMs)
    || completed + failed + cancelled > admitted || upstreamRequests > admitted) return undefined
  const usage: LocalInferenceReservationUsage = { id, model, state, admitted, completed, failed, cancelled, upstreamRequests, upstreamElapsedMs }
  if (tokenUsage && count(tokenUsage.counted) && count(tokenUsage.unreported) && count(tokenUsage.input) && count(tokenUsage.output)
    && tokenUsage.counted + tokenUsage.unreported <= completed) {
    const { counted, unreported, input, output } = tokenUsage
    usage.tokenUsage = { counted, unreported, input, output }
  }
  // A stop can be recorded ahead of the final result from an in-flight request.
  if (state === 'active' || completed + failed + cancelled < admitted) usage.state = 'restarted'
  return usage
}

/** The saved receipt and exported copy use the same projection of observed usage. */
function observedUsage(usage: LocalInferenceReservationUsage): LocalInferenceReservationUsage {
  const { id, model, state, admitted, completed, failed, cancelled, upstreamRequests, upstreamElapsedMs, tokenUsage } = usage
  const tokens = tokenUsage && { counted: tokenUsage.counted, unreported: tokenUsage.unreported, input: tokenUsage.input, output: tokenUsage.output }
  return { id, model, state, admitted, completed, failed, cancelled, upstreamRequests, upstreamElapsedMs: Math.round(upstreamElapsedMs), tokenUsage: tokens }
}

export function writeInferenceReceipt(file: string, usage: LocalInferenceReservationUsage): void {
  writeJson(file, { version: 1, usage: observedUsage(usage) })
}

export function inferenceReceiptExport(usage: LocalInferenceReservationUsage): LocalInferenceReceiptExport {
  const pendingRequests = usage.admitted - usage.completed - usage.failed - usage.cancelled
  const receipt = { version: 1 as const, usage: observedUsage(usage), pendingRequests }
  const sha256 = createHash('sha256').update(JSON.stringify(receipt), 'utf8').digest('hex')
  return { receipt, sha256 }
}
