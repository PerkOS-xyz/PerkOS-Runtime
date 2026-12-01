import { describe, expect, it } from 'vitest'
import { ROUTING_VERSION, routeMoves, whyNot, type RouteInput, type RouterStatus } from '../src/shared/routing'
import { BuilderRoom, LOAD_SMOOTHING_MS, RAMP_STEP_MS } from '../src/main/core/builder-room'
import { builderTargetLimit } from '../src/main/core/capacity'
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

  it('ranks ramping computers by the target room while checking starts against the ramp ceiling', () => {
    const now = 1_000
    const ramping = (nodeId: string, setting: number): RouterStatus => {
      const room = new BuilderRoom()
      const targetLimit = builderTargetLimit(setting, 14)
      room.allow(targetLimit, 0, true, 0)
      const limit = room.allow(targetLimit, 0, false, now)
      expect(limit).toBe(1)
      return {
        version: ROUTING_VERSION, at: now, nodeId, name: nodeId, stopped: false, updating: false, updatePending: false,
        takes: true, limit, targetLimit, working: 0, queued: 0, builderLoad: { load: 0, cores: 14 },
        builders: [{ id: 'builder', name: 'Builder', runtime: 'fake', free: true }],
        projects: { p: { folder: true, held: false, builders: ['builder'] } },
      }
    }
    const wide = ramping('z', 8)
    const narrow = ramping('a', 3)
    const plan: RouteInput = {
      project: { id: 'p' }, now, agents: {}, refused: new Set(), promised: {},
      board: [{ id: 'ready', projectId: 'p', ownerNode: 'owner', name: 'Ready', prompt: '',
        priority: 'Medium', status: 'Backlog', createdAt: 0, updatedAt: 0 }],
      statuses: { owner: { ...narrow, nodeId: 'owner', limit: 0 }, z: wide, a: narrow },
    }
    expect(routeMoves(plan).moves).toMatchObject([{ to: { nodeId: 'z' }, rule: 'capacity' }])
    const reserved = { ...plan, promised: { z: { slots: 1, agents: [] } } }
    expect(whyNot('z', reserved)).toBe('no free slot')
    expect(routeMoves(reserved).moves).toMatchObject([{ to: { nodeId: 'a' } }])
  })
})
