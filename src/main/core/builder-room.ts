/** How long the load readings are averaged, so one spike does not flip the decision. */
export const LOAD_SMOOTHING_MS = 30_000
/** How often a builder may be added while room reopens: two a minute. */
export const RAMP_STEP_MS = 30_000

/**
 * Decides builder room from the last minute of load: it smooths the 1-minute load a little and, after a hold,
 * lets the allowed builders rise by one every {@link RAMP_STEP_MS} instead of all at once.
 */
export class BuilderRoom {
  private readings: { at: number; load: number }[] = []
  private ramping = false
  private ceiling = -1
  private rampedAt = 0

  /** @returns the average of the 1-minute load over the last {@link LOAD_SMOOTHING_MS}, including `load` read at `now`. */
  smooth(load: number, now: number): number {
    const last = this.readings.at(-1)
    if (last === undefined || now - last.at >= 1_000) this.readings.push({ at: now, load })
    else last.load = load
    while (this.readings.length > 1 && now - this.readings[0]!.at >= LOAD_SMOOTHING_MS) this.readings.shift()
    return this.readings.reduce((sum, reading) => sum + reading.load, 0) / this.readings.length
  }

  /**
   * @param limit - the builders allowed once there is room.
   * @param running - the builders working now.
   * @param held - whether something holds builders back at the moment.
   * @returns how many builders may run now.
   */
  allow(limit: number, running: number, held: boolean, now: number): number {
    if (held) {
      this.ramping = true
      this.ceiling = -1
      return 0
    }
    if (!this.ramping) return limit
    if (this.ceiling < 0) {
      this.ceiling = running + 1
      this.rampedAt = now
    } else if (now - this.rampedAt >= RAMP_STEP_MS) {
      this.ceiling = Math.min(this.ceiling + 1, running + 1)
      this.rampedAt = now
    }
    if (this.ceiling >= limit) this.ramping = false
    return Math.min(limit, this.ceiling)
  }

  retryIn(now: number): number {
    return this.ramping ? Math.max(0, this.rampedAt + RAMP_STEP_MS - now) : Infinity
  }
}
