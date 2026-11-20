import type { BuilderHold } from '../../../shared/contract'

export function builderHoldLine(hold: BuilderHold | undefined, limit: number | null): string | undefined {
  if (hold?.kind === 'installing') return 'Installing an update'
  if (limit !== 0 || hold === undefined) return undefined
  if (hold.kind === 'limit') return `Builder limit set to ${hold.limit}`
  if (hold.reason === 'temperature') return 'Temperature pressure · Computer is too hot'

  const { memoryFreePercent, swapUsedPercent } = hold
  const memory = memoryFreePercent === undefined ? 'free memory not measured' : `${Math.round(memoryFreePercent)}% memory free`
  const swap = swapUsedPercent === undefined ? 'swap not measured' : `${Math.round(swapUsedPercent)}% swap used`
  return `Memory pressure · ${memory}, ${swap}`
}
