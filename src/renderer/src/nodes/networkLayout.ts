/** Where everything on the network map sits, in one coordinate frame. Pure: no DOM. */

export const CARD_W = 224
export const CARD_H = 172
/** How far outside its card an agent's ring runs. */
export const RING = 46
/** The distance between two agents along the ring. */
export const STEP = 78
/** The most agents shown around one card; the rest fold into one "+N" point. */
export const MAX_AGENTS = 10
export const ORB = 40
export const LABEL_W = 76
export const LABEL_H = 18
const LABEL_GAP = 4
/** Room kept around the orb for its halo. */
const ORB_BOX = ORB + 8
const PAD = 24
const CARD_MARGIN = 8

export interface Box { x: number; y: number; w: number; h: number }
export interface LayoutCard extends Box { id: string }
export interface LayoutAgent {
  computerId: string
  /** The agent drawn here; absent on the "+N" point. */
  botId?: string
  /** How many agents the "+N" point stands for. */
  more?: number
  /** The orb's centre. */
  x: number
  y: number
  label: 'above' | 'below'
  labelBox: Box
  /** The nearest point of its card, where a tether ends. */
  anchor: { x: number; y: number }
}
export interface LayoutLine { id: string; x1: number; y1: number; x2: number; y2: number }
export interface NetworkLayout {
  width: number
  height: number
  cards: LayoutCard[]
  agents: LayoutAgent[]
  lines: LayoutLine[]
}

export interface LayoutComputer {
  id: string
  here: boolean
  agents: Array<{ bot: { id: string } }>
}

type Side = 'top' | 'right' | 'bottom' | 'left'

const PERIMETER = 2 * CARD_W + 2 * CARD_H + 2 * Math.PI * RING
const QUARTER = (Math.PI * RING) / 2

/** Where each side's middle is along the ring, clockwise from the top middle. */
const SIDE_AT: Record<Side, number> = {
  top: 0,
  right: CARD_W / 2 + QUARTER + CARD_H / 2,
  bottom: PERIMETER / 2,
  left: PERIMETER - (CARD_W / 2 + QUARTER + CARD_H / 2),
}

/** A point on the ring around a card centred at the origin, `s` along it clockwise from the top middle. */
export function ringPoint(s: number): { x: number; y: number } {
  const hw = CARD_W / 2
  const hh = CARD_H / 2
  let rest = ((s % PERIMETER) + PERIMETER) % PERIMETER
  const arc = (cx: number, cy: number, from: number) => {
    const angle = from + rest / RING
    return { x: cx + RING * Math.cos(angle), y: cy + RING * Math.sin(angle) }
  }
  if (rest <= hw) return { x: rest, y: -hh - RING }
  rest -= hw
  if (rest <= QUARTER) return arc(hw, -hh, -Math.PI / 2)
  rest -= QUARTER
  if (rest <= CARD_H) return { x: hw + RING, y: -hh + rest }
  rest -= CARD_H
  if (rest <= QUARTER) return arc(hw, hh, 0)
  rest -= QUARTER
  if (rest <= CARD_W) return { x: hw - rest, y: hh + RING }
  rest -= CARD_W
  if (rest <= QUARTER) return arc(-hw, hh, Math.PI / 2)
  rest -= QUARTER
  if (rest <= CARD_H) return { x: -hw - RING, y: hh - rest }
  rest -= CARD_H
  if (rest <= QUARTER) return arc(-hw, -hh, Math.PI)
  rest -= QUARTER
  return { x: -hw + rest, y: -hh - RING }
}

/** The side whose outward direction is closest to (dx, dy), screen coordinates. */
function sideFacing(dx: number, dy: number): Side {
  if (Math.abs(dy) >= Math.abs(dx)) return dy <= 0 ? 'top' : 'bottom'
  return dx < 0 ? 'left' : 'right'
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

interface Placed {
  card: LayoutCard
  agents: LayoutAgent[]
}

function place(computer: LayoutComputer, cx: number, cy: number, side: Side): Placed {
  const card: LayoutCard = { id: computer.id, x: cx - CARD_W / 2, y: cy - CARD_H / 2, w: CARD_W, h: CARD_H }
  const shown = computer.agents.length > MAX_AGENTS ? computer.agents.slice(0, MAX_AGENTS) : computer.agents
  const more = computer.agents.length - shown.length
  const count = shown.length + (more > 0 ? 1 : 0)
  const agents: LayoutAgent[] = []
  for (let index = 0; index < count; index += 1) {
    const point = ringPoint(SIDE_AT[side] + (index - (count - 1) / 2) * STEP)
    const x = cx + point.x
    const y = cy + point.y
    // Above its orb only on the top edge, so a label never sits between the orb and its card.
    const label = point.y < -CARD_H / 2 ? 'above' : 'below'
    const labelBox: Box = {
      x: x - LABEL_W / 2,
      y: label === 'above' ? y - ORB / 2 - LABEL_GAP - LABEL_H : y + ORB / 2 + LABEL_GAP,
      w: LABEL_W,
      h: LABEL_H,
    }
    const anchor = { x: Math.min(card.x + card.w, Math.max(card.x, x)), y: Math.min(card.y + card.h, Math.max(card.y, y)) }
    const bot = shown[index]?.bot
    agents.push({ computerId: computer.id, ...(bot === undefined ? { more } : { botId: bot.id }), x, y, label, labelBox, anchor })
  }
  return { card, agents }
}

function boxesOf(placed: Placed): Box[] {
  const { card } = placed
  return [
    { x: card.x - CARD_MARGIN, y: card.y - CARD_MARGIN, w: card.w + 2 * CARD_MARGIN, h: card.h + 2 * CARD_MARGIN },
    ...placed.agents.flatMap(agent => [{ x: agent.x - ORB_BOX / 2, y: agent.y - ORB_BOX / 2, w: ORB_BOX, h: ORB_BOX }, agent.labelBox]),
  ]
}

function clashes(all: Placed[]): boolean {
  const boxes = all.map(boxesOf)
  for (let a = 0; a < boxes.length; a += 1) {
    for (let b = a + 1; b < boxes.length; b += 1) {
      for (const one of boxes[a]!) {
        for (const other of boxes[b]!) {
          if (overlaps(one, other)) return true
        }
      }
    }
  }
  return false
}

/** Join the strongest pairs first, preserving adjacencies already made on the arc. */
export function reviewOrder(computers: LayoutComputer[], mergerId: string, pairs: { builder: string; reviewer: string; count: number }[]): string[] {
  const groups = computers.filter(computer => computer.id !== mergerId).map(computer => [computer.id])
  const weights = new Map<string, { a: string; b: string; weight: number }>()
  for (const { builder, reviewer, count } of pairs) {
    const [a, b] = builder < reviewer ? [builder, reviewer] : [reviewer, builder]
    const key = JSON.stringify([a, b])
    const pair = weights.get(key) ?? { a, b, weight: 0 }
    pair.weight += count
    weights.set(key, pair)
  }
  for (const { a, b } of [...weights.values()].sort((left, right) => right.weight - left.weight)) {
    const first = groups.findIndex(ids => ids[0] === a || ids.at(-1) === a)
    const second = groups.findIndex(ids => ids[0] === b || ids.at(-1) === b)
    if (first < 0 || second < 0 || first === second) continue
    const left = groups[first]!
    const right = groups[second]!
    if (left.at(-1) !== a) left.reverse()
    if (right[0] !== b) right.reverse()
    groups[Math.min(first, second)] = [...left, ...right]
    groups.splice(Math.max(first, second), 1)
  }
  return groups.flat()
}

/**
 * Lay the map out: the merger bottom centre with its agents below, the other computers evenly on an arc above it,
 * left to right in `order` (the computers' own order by default). The arc grows until nothing overlaps.
 */
export function networkLayout(computers: LayoutComputer[], mergerId: string, order?: string[]): NetworkLayout {
  const merger = computers.find(item => item.id === mergerId) ?? computers[0]
  if (merger === undefined) return { width: 0, height: 0, cards: [], agents: [], lines: [] }
  const rest = computers.filter(item => item !== merger)
  const ranked = order === undefined ? rest : [...rest].sort((a, b) => rank(order, a.id) - rank(order, b.id))
  const angles = ranked.map((_, index) => Math.PI - ((index + 1) * Math.PI) / (ranked.length + 1))
  let radius = CARD_H + 2 * RING + 40
  let placed: Placed[] = []
  for (let attempt = 0; attempt < 400; attempt += 1) {
    placed = [
      place(merger, 0, 0, 'bottom'),
      ...ranked.map((computer, index) => {
        const dx = Math.cos(angles[index]!)
        const dy = -Math.sin(angles[index]!)
        return place(computer, dx * radius, dy * radius, sideFacing(dx, dy))
      }),
    ]
    if (!clashes(placed)) break
    radius += 12
  }
  const boxes = placed.flatMap(boxesOf)
  const minX = Math.min(...boxes.map(box => box.x)) - PAD
  const minY = Math.min(...boxes.map(box => box.y)) - PAD
  const maxX = Math.max(...boxes.map(box => box.x + box.w)) + PAD
  const maxY = Math.max(...boxes.map(box => box.y + box.h)) + PAD
  const shift = <T extends { x: number; y: number }>(item: T): T => ({ ...item, x: round(item.x - minX), y: round(item.y - minY) })
  const cards = placed.map(item => shift(item.card))
  const agents = placed.flatMap(item => item.agents).map(agent => ({ ...shift(agent), labelBox: shift(agent.labelBox), anchor: shift(agent.anchor) }))
  const centre = (id: string) => {
    const card = cards.find(item => item.id === id)!
    return { x: card.x + card.w / 2, y: card.y + card.h / 2 }
  }
  const here = computers.find(item => item.here)
  const lines = here === undefined ? [] : computers.filter(item => item !== here).map(item => {
    const from = centre(here.id)
    const to = centre(item.id)
    return { id: item.id, x1: from.x, y1: from.y, x2: to.x, y2: to.y }
  })
  return { width: round(maxX - minX), height: round(maxY - minY), cards, agents, lines }
}

function rank(order: string[], id: string): number {
  const index = order.indexOf(id)
  return index < 0 ? order.length : index
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}
