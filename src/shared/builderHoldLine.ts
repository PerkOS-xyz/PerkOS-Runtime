import type { BuilderHold } from './contract'

/** Why a computer holds new builder runs, in plain words. */
export function builderHoldText(hold: BuilderHold): string {
  if (hold.kind === 'installing') return 'Installing an update'
  if (hold.kind === 'work-folder') return hold.reason
  if (hold.kind === 'limit') return `Builder limit set to ${hold.limit}`
  if (hold.kind === 'load') return `Waiting for room: load ${Math.round(hold.load)} on ${hold.cores} cores (last minute)`
  if (hold.kind === 'memory') return `Waiting for room: ${Math.round(hold.freePercent)}% memory free`
  if (hold.kind === 'merge') return 'Waiting for room: merge checks have priority'
  if (hold.kind === 'disk') return hold.reason
  if (hold.reason === 'temperature') return 'Temperature pressure · Computer is too hot'

  const { memoryFreePercent, swapUsedPercent } = hold
  const memory = memoryFreePercent === undefined ? 'free memory not measured' : `${Math.round(memoryFreePercent)}% memory free`
  const swap = swapUsedPercent === undefined ? 'swap not measured' : `${Math.round(swapUsedPercent)}% swap used`
  return `Memory pressure · ${memory}, ${swap}`
}

export function builderHoldLine(hold: BuilderHold | undefined, limit: number | null): string | undefined {
  if (hold?.kind === 'installing') return builderHoldText(hold)
  if (limit !== 0 || hold === undefined) return undefined
  return builderHoldText(hold)
}
