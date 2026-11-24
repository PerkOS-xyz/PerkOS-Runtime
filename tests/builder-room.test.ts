import { describe, expect, it } from 'vitest'
import { BuilderRoom, LOAD_SMOOTHING_MS, RAMP_STEP_MS } from '../src/main/core/builder-room'
import { builderCapacity } from '../src/main/core/work'

describe('builder room from the last minute of load', () => {
  it('ignores a high 15-minute average when the 1-minute load is low', () => {
    // 14 cores: 1 minute 7.3 (52%), while 5 and 15 minutes (112%, 147%) are not read at all.
    const room = new BuilderRoom()
    const load = room.smooth(7.3, 0)
    const { limit } = builderCapacity(8, 14, load)
    expect(limit).toBe(8)
    expect(room.allow(limit, 4, false, 0)).toBe(8)
  })

  it('does not flip on one spike but follows a lasting rise', () => {
    const room = new BuilderRoom()
    for (let at = 0; at < 20_000; at += 2_000) room.smooth(8, at)
    const spiked = room.smooth(40, 20_000)
    expect(spiked / 14).toBeLessThan(2)
    let last = spiked
    for (let at = 22_000; at <= 20_000 + 2 * LOAD_SMOOTHING_MS; at += 2_000) last = room.smooth(40, at)
    expect(last).toBe(40)
    expect(builderCapacity(8, 14, last).limit).toBe(0)
  })

  it('ramps up one builder every half minute after a hold', () => {
    const room = new BuilderRoom()
    expect(room.allow(8, 4, true, 0)).toBe(0)
    expect(room.allow(8, 4, false, 1_000)).toBe(5)
    expect(room.allow(8, 4, false, 1_000 + RAMP_STEP_MS - 1)).toBe(5)
    expect(room.allow(8, 5, false, 1_000 + RAMP_STEP_MS)).toBe(6)
    expect(room.allow(8, 6, false, 1_000 + 2 * RAMP_STEP_MS)).toBe(7)
    expect(room.allow(8, 7, false, 1_000 + 3 * RAMP_STEP_MS)).toBe(8)
    expect(room.allow(8, 8, false, 1_000 + 3 * RAMP_STEP_MS + 1)).toBe(8)
  })

  it('starts the ramp again when a hold returns', () => {
    const room = new BuilderRoom()
    room.allow(8, 4, true, 0)
    room.allow(8, 4, false, 1_000)
    expect(room.allow(8, 5, true, 2_000)).toBe(0)
    expect(room.allow(8, 5, false, 3_000)).toBe(6)
  })

  it('does not accumulate extra starts while the queue is idle', () => {
    const room = new BuilderRoom()
    room.allow(8, 4, true, 0)
    room.allow(8, 4, false, 1)
    expect(room.allow(8, 4, false, 1 + 4 * RAMP_STEP_MS)).toBe(5)
    expect(room.allow(8, 5, false, 2 + 4 * RAMP_STEP_MS)).toBe(5)
    expect(room.retryIn(2 + 4 * RAMP_STEP_MS)).toBe(RAMP_STEP_MS - 1)
    expect(room.allow(8, 5, false, 1 + 5 * RAMP_STEP_MS)).toBe(6)
  })

  it('does not ramp when nothing was held', () => {
    expect(new BuilderRoom().allow(3, 0, false, 0)).toBe(3)
  })
})
