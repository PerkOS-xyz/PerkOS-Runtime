import { describe, expect, it } from 'vitest'
import { CARD_H, CARD_W, networkLayout, ORB, type Box, type NetworkLayout } from '../src/renderer/src/nodes/networkLayout'

const computer = (id: string, agents: number, here = false) => ({ id, here, agents: Array.from({ length: agents }, (_, index) => ({ bot: { id: `${id}-${index}` } })) })
const centre = (layout: NetworkLayout, id: string) => {
  const card = layout.cards.find(item => item.id === id)!
  return { x: card.x + card.w / 2, y: card.y + card.h / 2 }
}
const outside = (box: Box, x: number, y: number) => {
  const dx = Math.max(box.x - x, 0, x - (box.x + box.w))
  const dy = Math.max(box.y - y, 0, y - (box.y + box.h))
  return Math.hypot(dx, dy)
}
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const orbBox = (point: { x: number; y: number }): Box => ({ x: point.x - ORB / 2, y: point.y - ORB / 2, w: ORB, h: ORB })

describe('networkLayout', () => {
  it('puts the merger bottom centre with its agents below, and one other computer top centre', () => {
    const layout = networkLayout([computer('here', 3, true), computer('studio', 4)], 'studio')
    expect(layout.cards.every(card => card.w === CARD_W && card.h === CARD_H)).toBe(true)
    const merger = centre(layout, 'studio')
    const other = centre(layout, 'here')
    expect(merger.y).toBeGreaterThan(other.y)
    expect(Math.abs(merger.x - other.x)).toBeLessThan(1)
    const card = layout.cards.find(item => item.id === 'studio')!
    for (const agent of layout.agents.filter(item => item.computerId === 'studio')) {
      expect(agent.y).toBeGreaterThan(card.y + card.h)
      expect(agent.label).toBe('below')
    }
    // The other computer's agents face away from the merger: above it, labels above their orbs.
    const top = layout.cards.find(item => item.id === 'here')!
    for (const agent of layout.agents.filter(item => item.computerId === 'here')) {
      expect(agent.y).toBeLessThan(top.y)
      expect(agent.label).toBe('above')
      expect(agent.labelBox.y + agent.labelBox.h).toBeLessThanOrEqual(agent.y - ORB / 2)
    }
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThan(0)
  })

  it('sets the others evenly on an arc, left to right in the given order', () => {
    const computers = [computer('here', 2, true), computer('a', 2), computer('b', 2), computer('c', 2)]
    const layout = networkLayout(computers, 'here', ['c', 'a', 'b'])
    const [c, a, b] = ['c', 'a', 'b'].map(id => centre(layout, id))
    const merger = centre(layout, 'here')
    expect(c!.x).toBeLessThan(a!.x)
    expect(a!.x).toBeLessThan(b!.x)
    const radii = [c, a, b].map(point => Math.hypot(point!.x - merger.x, point!.y - merger.y))
    expect(Math.max(...radii) - Math.min(...radii)).toBeLessThan(1)
    for (const point of [c, a, b]) expect(point!.y).toBeLessThan(merger.y)
    // One line from this computer to each linked computer.
    expect(layout.lines.map(line => line.id).sort()).toEqual(['a', 'b', 'c'])
    expect(layout.lines.every(line => line.x1 === merger.x && line.y1 === merger.y)).toBe(true)
  })

  it('rings agents 46 px outside the card, 78 px apart, and folds more than 10 into one point', () => {
    const layout = networkLayout([computer('here', 14, true)], 'here')
    const card = layout.cards[0]!
    const points = layout.agents
    expect(points).toHaveLength(11)
    expect(points.filter(point => point.botId !== undefined)).toHaveLength(10)
    expect(points.at(-1)).toMatchObject({ more: 4 })
    for (const point of points) expect(outside(card, point.x, point.y)).toBeCloseTo(46, 0)
    for (let index = 1; index < points.length; index += 1) {
      const gap = Math.hypot(points[index]!.x - points[index - 1]!.x, points[index]!.y - points[index - 1]!.y)
      expect(gap).toBeLessThanOrEqual(78.5)
      expect(gap).toBeGreaterThan(60)
    }
    // Never a label between an orb and its card.
    for (const point of points) {
      const label = point.labelBox
      expect(outside(card, label.x + label.w / 2, label.y + label.h / 2)).toBeGreaterThan(outside(card, point.x, point.y) - 1)
    }
  })

  it('grows the arc until nothing overlaps, and the stage holds everything', () => {
    const computers = [computer('here', 10, true), computer('a', 12), computer('b', 10), computer('c', 9), computer('d', 10)]
    const layout = networkLayout(computers, 'b')
    const boxes = (id: string) => [
      ...layout.cards.filter(card => card.id === id),
      ...layout.agents.filter(agent => agent.computerId === id).flatMap(agent => [orbBox(agent), agent.labelBox]),
    ]
    const ids = computers.map(item => item.id)
    for (let one = 0; one < ids.length; one += 1) {
      for (let other = one + 1; other < ids.length; other += 1) {
        for (const a of boxes(ids[one]!)) for (const b of boxes(ids[other]!)) expect(overlaps(a, b)).toBe(false)
      }
    }
    const all = ids.flatMap(boxes)
    expect(Math.min(...all.map(box => box.x))).toBeGreaterThanOrEqual(0)
    expect(Math.min(...all.map(box => box.y))).toBeGreaterThanOrEqual(0)
    expect(Math.max(...all.map(box => box.x + box.w))).toBeLessThanOrEqual(layout.width)
    expect(Math.max(...all.map(box => box.y + box.h))).toBeLessThanOrEqual(layout.height)
  })
})
