import type { NodeLoadSample } from '../../../shared/contract'

export type Pressure = 'none' | 'high'
const WINDOW = 3 * 60_000
const RECOVERY_FREE_PERCENT = 15

export function pressureOf(
  samples: readonly NodeLoadSample[],
  previous: Pressure = 'none',
  growingSwap?: WeakSet<NodeLoadSample>,
): Pressure {
  let pressure = previous
  let since: number | undefined
  let last: number | undefined
  for (const sample of samples) {
    const qualifies = pressure === 'none'
      ? sample.memoryFreePercent < 8 || (sample.memoryFreePercent < RECOVERY_FREE_PERCENT && growingSwap?.has(sample) === true)
      : sample.memoryFreePercent > RECOVERY_FREE_PERCENT
    if (!qualifies || (last !== undefined && sample.at - last > 4_000)) since = undefined
    if (qualifies) {
      since ??= sample.at
      if (sample.at - since >= WINDOW) {
        pressure = pressure === 'none' ? 'high' : 'none'
        since = undefined
      }
    }
    last = sample.at
  }
  return pressure
}

export function readSwap(source: string, platform: string): { usedBytes: number; usedPercent: number | undefined } | undefined {
  let total: number
  let used: number
  if (platform === 'darwin') {
    const value = (key: string): number => {
      const match = new RegExp(key + String.raw`\s*=\s*([\d.]+)([KMGT])`, 'i').exec(source)
      return match ? Number(match[1]) * 1024 ** ('KMGT'.indexOf(match[2]!.toUpperCase()) + 1) : NaN
    }
    total = value('total')
    used = value('used')
  } else if (platform === 'linux') {
    total = Number(/^SwapTotal:\s+(\d+)\s+kB$/m.exec(source)?.[1]) * 1024
    used = total - Number(/^SwapFree:\s+(\d+)\s+kB$/m.exec(source)?.[1]) * 1024
  } else return undefined
  if (!Number.isFinite(total) || !Number.isFinite(used) || used < 0 || used > total) return undefined
  return { usedBytes: used, usedPercent: total > 0 ? 100 * used / total : undefined }
}

export function swapUsedPercent(source: string, platform: string): number | undefined {
  return readSwap(source, platform)?.usedPercent
}
