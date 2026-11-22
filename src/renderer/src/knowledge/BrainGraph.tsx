import { readTheme, useThemeRevision } from '../theme'
// @ts-expect-error d3-force-3d 3.0.6 does not ship TypeScript declarations.
import { forceLink, forceManyBody, forceSimulation } from 'd3-force-3d'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { KnowledgeNoteView, KnowledgeScope } from '../../../shared/contract'
import sparkyHead from '../avatars/sparky-head.webp'
import { drawGraphDiamond, drawGraphDot, drawGraphFace, drawGraphSquare, graphColor } from '../graphDrawing'

/** One scope and its notes, as the brain draws them. */
export interface BrainScope {
  scope: Pick<KnowledgeScope, 'id' | 'kind' | 'label'> & Partial<Pick<KnowledgeScope, 'projectId' | 'orgId'>>
  notes: KnowledgeNoteView[]
}

type Kind = 'center' | 'hub' | 'category' | 'note'
interface Item {
  id: string
  kind: Kind
  label: string
  scopeId: string
  category?: string
  noteId?: string
  count?: number
  relatedCount?: number
  /** How big it draws, when not by its count. */
  weight?: number
  excerpt?: string
}
type Node = Item & { x: number; y: number; z: number }
interface Link { source: string; target: string; kind: 'category' | 'note' | 'hub' | 'related' }
const linkDistance = { hub: 140, category: 55, note: 16, related: 30 }
const labelPriority = { center: 0, hub: 1, category: 2, note: 3 }
const initialView = { zoom: 1, panX: 0, panY: 0 }
const initialRotation = { yaw: 0, pitch: 0 }
const depthScale = (node: Node): number => node.kind === 'center' ? 1 : 0.9 + node.z * 0.2

interface LabelBox { left: number; right: number; top: number; bottom: number }
const overlaps = (a: LabelBox, b: LabelBox): boolean =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

const radius = (node: Item, depthScale = 1): number => {
  if (node.kind === 'category') return Math.min(9, (4.5 + Math.sqrt(node.weight ?? node.count ?? 1) * 2.1) * depthScale)
  if (node.kind === 'note' && node.relatedCount) return Math.min(6, 2.4 + 0.6 * Math.sqrt(node.relatedCount))
  return (node.kind === 'center' ? 15 : node.kind === 'hub' ? 8 : 2.4) * depthScale
}

/** The notes of one scope as category spokes and note leaves around a center. */
function spokes(source: BrainScope, center: string, items: Item[], links: Link[], small: boolean): void {
  const groups = new Map<string, KnowledgeNoteView[]>()
  for (const note of source.notes) {
    const group = groups.get(note.category)
    if (group) group.push(note)
    else groups.set(note.category, [note])
  }
  for (const [category, notes] of groups) {
    const id = `cat:${source.scope.id}:${category}`
    items.push({ id, kind: 'category', label: category, scopeId: source.scope.id, category, count: notes.length, ...(small ? { weight: Math.max(1, notes.length * 0.5) } : {}) })
    links.push({ source: center, target: id, kind: 'category' })
    for (const note of notes) {
      const noteId = `note:${source.scope.id}:${note.id}`
      items.push({ id: noteId, kind: 'note', label: note.title, scopeId: source.scope.id, category, noteId: note.id, excerpt: note.excerpt })
      links.push({ source: id, target: noteId, kind: 'note' })
    }
  }
}

export function layoutBrain(center: BrainScope, satellites: BrainScope[]): { nodes: Node[]; links: Link[] } {
  const items: Item[] = []
  const links: Link[] = []
  const middle = `scope:${center.scope.id}`
  items.push({ id: middle, kind: 'center', label: center.scope.kind === 'global' ? 'Global' : center.scope.label, scopeId: center.scope.id })
  spokes(center, middle, items, links, false)
  for (const satellite of satellites) {
    const hub = `scope:${satellite.scope.id}`
    items.push({ id: hub, kind: 'hub', label: satellite.scope.label, scopeId: satellite.scope.id, count: satellite.notes.length })
    links.push({ source: middle, target: hub, kind: 'hub' })
    spokes(satellite, hub, items, links, true)
  }

  const notesById = new Map(items.filter(item => item.kind === 'note').map(item => [item.id, item]))
  const related: Link[] = []
  const pairs = new Set<string>()
  for (const { scope, notes } of [center, ...satellites]) {
    for (const note of notes) {
      const source = notesById.get(`note:${scope.id}:${note.id}`)!
      for (const ref of [...(note.links ?? []), ...(note.related ?? [])]) {
        const target = notesById.get(`note:${ref.scopeId}:${ref.id}`)
        if (target === undefined || target === source) continue
        const pair = JSON.stringify([source.id, target.id].sort())
        if (pairs.has(pair)) continue
        pairs.add(pair)
        related.push({ source: source.id, target: target.id, kind: 'related' })
        source.relatedCount = (source.relatedCount ?? 0) + 1
        target.relatedCount = (target.relatedCount ?? 0) + 1
      }
    }
  }

  // In 3D, D3 seeds missing coordinates deterministically from the node index.
  const positions = items.map(({ id, kind }, index) => index === 0
    ? { id, kind, x: 0, y: 0, z: 0, fx: 0, fy: 0, fz: 0 }
    : { id, kind, x: NaN, y: NaN, z: NaN })
  const simulation = forceSimulation(positions, 3).stop()
  // The link force replaces endpoint IDs with node objects.
  simulation.force('links', forceLink(links.map(link => ({ ...link })))
    .id((node: Pick<Item, 'id'>) => node.id)
    .distance((link: Link) => linkDistance[link.kind]))
  if (related.length > 0) {
    simulation.force('related', forceLink(related.map(link => ({ ...link })))
      .id((node: Pick<Item, 'id'>) => node.id)
      .distance(linkDistance.related)
      .strength(0.15))
  }
  simulation.force('charge', forceManyBody()
    .strength((node: Pick<Item, 'kind'>) => node.kind === 'note' ? -14 : node.kind === 'center' ? 0 : -60))
  simulation.tick(300)

  const scale = positions.reduce((max, { x, y, z }) => Math.max(max, Math.hypot(x, y, z)), 0) || 1
  return { nodes: items.map((item, index) => {
    const { x, y, z } = positions[index]!
    return { ...item, x: x / scale, y: y / scale, z: z / scale }
  }), links: [...links, ...related] }
}

/** The scope at the center, with its categories and notes in 3D clusters. */
export function BrainGraph({ center, satellites = [], focus, onCategory, onNote, onScope }: {
  center: BrainScope
  satellites?: BrainScope[]
  /** A category to light, with its notes. */
  focus?: string
  onCategory: (scopeId: string, category: string) => void
  onNote: (scopeId: string, noteId: string) => void
  onScope?: (scope: BrainScope['scope']) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; yaw: number; pitch: number; panX: number; panY: number; pan: boolean; moved: boolean } | undefined>(undefined)
  const [rotation, setRotation] = useState(initialRotation)
  const [turning, setTurning] = useState(false)
  const [view, setView] = useState(initialView)
  const { zoom, panX, panY } = view
  const [size, setSize] = useState({ width: 600, height: 400 })
  const [hover, setHover] = useState<string | undefined>()
  const [face, setFace] = useState<HTMLImageElement | undefined>()

  useEffect(() => {
    const image = new Image()
    image.onload = () => setFace(image)
    image.src = sparkyHead
    return () => { image.onload = null }
  }, [])

  const content = JSON.stringify([center, satellites])
  const data = useMemo(() => {
    return layoutBrain(center, satellites)
    // The content key stands for both inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])

  const parents = useMemo(() => {
    const map = new Map<string, string>()
    for (const link of data.links) {
      if (link.kind !== 'related') map.set(link.target, link.source)
    }
    return map
  }, [data])
  const hoveredNeighbors = useMemo(() => {
    const neighbors = new Set<string>()
    if (hover === undefined) return neighbors
    for (const link of data.links) {
      if (link.kind !== 'related') continue
      if (link.source === hover) neighbors.add(link.target)
      if (link.target === hover) neighbors.add(link.source)
    }
    return neighbors
  }, [data, hover])

  /** Light the active branch and the hovered note's direct neighbors. */
  const lit = useCallback((id: string): boolean => {
    const target = hover ?? (focus === undefined ? undefined : `cat:${center.scope.id}:${focus}`)
    if (target === undefined || hoveredNeighbors.has(id)) return true
    for (let current: string | undefined = id; current !== undefined; current = parents.get(current)) if (current === target) return true
    for (let current: string | undefined = target; current !== undefined; current = parents.get(current)) if (current === id) return true
    return false
  }, [hover, focus, hoveredNeighbors, parents, center.scope.id])

  useEffect(() => {
    const element = box.current
    if (element === null) return
    const measure = (): void => setSize({ width: element.clientWidth, height: element.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const element = canvas.current
    if (element === null) return
    const wheel = (event: WheelEvent): void => {
      event.preventDefault()
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1)
      const bounds = element.getBoundingClientRect()
      const x = event.clientX - bounds.left - bounds.width / 2
      const y = event.clientY - bounds.top - bounds.height / 2
      setView(current => {
        const zoom = Math.min(12, Math.max(0.3, current.zoom * Math.exp(-delta * 0.002)))
        if (zoom === current.zoom) return current
        const ratio = zoom / current.zoom
        return { zoom, panX: x + (current.panX - x) * ratio, panY: y + (current.panY - y) * ratio }
      })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  const projected = useMemo(() => {
    const sphereRadius = Math.max(0, Math.min(size.width, size.height) / 2 - 48)
    const { yaw, pitch } = rotation
    const cosYaw = Math.cos(yaw), sinYaw = Math.sin(yaw)
    const cosPitch = Math.cos(pitch), sinPitch = Math.sin(pitch)
    return data.nodes.map(node => {
      const x = node.x * cosYaw + node.z * sinYaw
      const depth = node.z * cosYaw - node.x * sinYaw
      const y = node.y * cosPitch - depth * sinPitch
      const z = node.y * sinPitch + depth * cosPitch
      const perspective = 1 / (1 - z * 0.32)
      return { ...node, x: x * sphereRadius * perspective, y: y * sphereRadius * perspective, z }
    }).sort((a, b) => a.z - b.z)
  }, [data, rotation, size])

  const labelOrder = useMemo(() => [...projected].sort((a, b) =>
    labelPriority[a.kind] - labelPriority[b.kind] || (b.count ?? 0) - (a.count ?? 0)
  ), [projected])

  useThemeRevision()
  const theme = readTheme()
  const draw = useCallback((node: Node, ctx: CanvasRenderingContext2D) => {
    const { x, y } = node
    const r = radius(node, depthScale(node))
    const hovered = hover === node.id
    const category = node.kind === 'category'
    ctx.save()
    ctx.globalAlpha = (lit(node.id) ? 1 : 0.25) * (node.kind === 'center' ? 1 : 0.76 + node.z * 0.24)
    if (node.kind === 'center') {
      drawGraphFace(ctx, x, y, r, theme(graphColor.sparky), face, 36)
    } else if (node.kind === 'hub') {
      drawGraphDiamond(ctx, x, y, r, theme(graphColor.project))
    } else if (category) {
      drawGraphSquare(ctx, x, y, r, theme(graphColor.business), node.label, theme, hovered)
    } else {
      drawGraphDot(ctx, x, y, r, theme(graphColor.task), hovered ? 10 : 5)
    }
    ctx.restore()
  }, [lit, hover, face, theme])

  const pixels = window.devicePixelRatio || 1
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    ctx.setTransform(pixels, 0, 0, pixels, 0, 0)
    ctx.clearRect(0, 0, size.width, size.height)
    const originX = size.width / 2 + panX
    const originY = size.height / 2 + panY
    ctx.translate(originX, originY)
    ctx.scale(zoom, zoom)
    const byId = new Map(projected.map(node => [node.id, node]))
    for (const link of data.links) {
      const source = byId.get(link.source)!
      const target = byId.get(link.target)!
      ctx.beginPath()
      ctx.moveTo(source.x, source.y)
      ctx.lineTo(target.x, target.y)
      const related = link.kind === 'related'
      const highlighted = related
        ? link.source === hover || link.target === hover
        : lit(link.target) && (hover !== undefined || focus !== undefined)
      ctx.strokeStyle = theme(highlighted ? '--line-ink-28' : '--line-ink-10')
      ctx.lineWidth = related ? 0.5 : 0.7
      ctx.globalAlpha = related && !highlighted ? 0.75 : 1
      ctx.stroke()
    }
    ctx.globalAlpha = 1
    for (const node of projected) draw(node, ctx)

    ctx.setTransform(pixels, 0, 0, pixels, 0, 0)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.lineJoin = 'round'
    ctx.lineWidth = 3.2
    ctx.strokeStyle = theme('--graph-label-outline')
    const measureLabel = (node: Node) => {
      const fontSize = (node.kind === 'note' ? 9 : 11) * depthScale(node)
      const font = `${node.kind === 'category' ? 600 : 500} ${fontSize}px 'IBM Plex Mono', monospace`
      const x = originX + node.x * zoom
      const y = originY + (node.y + radius(node, depthScale(node)) * (node.kind === 'center' ? 1.35 : 1.25)) * zoom + 2
      ctx.font = font
      const metrics = ctx.measureText(node.label)
      const padding = ctx.lineWidth / 2
      const box = {
        left: x - (metrics.actualBoundingBoxLeft ?? metrics.width / 2) - padding,
        right: x + (metrics.actualBoundingBoxRight ?? metrics.width / 2) + padding,
        top: y - (metrics.actualBoundingBoxAscent ?? 0) - padding,
        bottom: y + (metrics.actualBoundingBoxDescent ?? fontSize) + padding,
      }
      return { node, font, x, y, box }
    }
    const paintLabel = ({ node, font, x, y }: ReturnType<typeof measureLabel>): void => {
      ctx.font = font
      ctx.globalAlpha = (lit(node.id) ? 1 : 0.25) * (node.kind === 'center' ? 1 : 0.76 + node.z * 0.24)
      ctx.fillStyle = theme(node.kind === 'category' ? '--graph-business-text' : '--graph-text')
      ctx.strokeText(node.label, x, y)
      ctx.fillText(node.label, x, y)
    }

    const centerLabel = measureLabel(labelOrder[0]!)
    const hovered = hover === undefined ? undefined : byId.get(hover)
    const hoveredLabel = hovered === undefined || hovered.kind === 'center' ? undefined : measureLabel(hovered)
    const occupied = [centerLabel.box]
    if (hoveredLabel !== undefined) {
      // Reserve space for hover before placing optional labels.
      if (overlaps(hoveredLabel.box, centerLabel.box)) {
        const offset = centerLabel.box.bottom - hoveredLabel.box.top
        hoveredLabel.y += offset
        hoveredLabel.box.top = centerLabel.box.bottom
        hoveredLabel.box.bottom += offset
      }
      occupied.push(hoveredLabel.box)
    }
    if (hovered?.kind !== 'center') paintLabel(centerLabel)
    for (const node of labelOrder) {
      if (node.kind === 'center' || node === hovered || node.z < -0.2 || (node.kind === 'note' && zoom < 2.5)) continue
      const label = measureLabel(node)
      const { box } = label
      if (box.right <= 0 || box.left >= size.width || box.bottom <= 0 || box.top >= size.height) continue
      if (occupied.some(placed => overlaps(placed, box))) continue
      occupied.push(box)
      paintLabel(label)
    }
    if (hoveredLabel !== undefined) paintLabel(hoveredLabel)
    else if (hovered?.kind === 'center') paintLabel(centerLabel)
    ctx.globalAlpha = 1
  }, [data, draw, focus, hover, labelOrder, lit, panX, panY, pixels, projected, size, theme, zoom])

  const pick = (event: Pick<PointerEvent<HTMLCanvasElement>, 'currentTarget' | 'clientX' | 'clientY'>): Node | undefined => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = (event.clientX - bounds.left - size.width / 2 - panX) / zoom
    const y = (event.clientY - bounds.top - size.height / 2 - panY) / zoom
    let hit: Node | undefined
    let nearest = Infinity
    for (const node of projected) {
      const distance = Math.hypot(x - node.x, y - node.y)
      if (distance <= radius(node) + 3 && distance <= nearest) {
        hit = node
        nearest = distance
      }
    }
    return hit
  }

  const endDrag = (event: PointerEvent<HTMLCanvasElement>): void => {
    if (drag.current?.id !== event.pointerId) return
    drag.current = undefined
    setTurning(false)
  }

  const categories = data.nodes.filter(node => node.kind === 'category').length
  const notes = data.nodes.filter(node => node.kind === 'note').length
  const projects = satellites.filter(item => item.scope.kind === 'project').length
  const otherScopes = satellites.length - projects
  const countLine = [
    ...(projects > 0 ? [`${projects} ${projects === 1 ? 'project' : 'projects'}`] : []),
    ...(otherScopes > 0 ? [`${otherScopes} ${otherScopes === 1 ? 'scope' : 'scopes'}`] : []),
    `${categories} ${categories === 1 ? 'category' : 'categories'}`,
    `${notes} ${notes === 1 ? 'note' : 'notes'}`,
  ].join(' · ')
  const hoveredNote = projected.find(node => node.id === hover && node.kind === 'note')
  return (
    <div className="brain" ref={box} data-shown="true">
      <canvas
        ref={canvas}
        aria-label="Knowledge graph. Drag to rotate. Shift-drag to pan. Double-click empty space to reset."
        title={hoveredNote === undefined ? undefined : [hoveredNote.label, hoveredNote.excerpt].filter(Boolean).join('\n')}
        width={Math.round(size.width * pixels)}
        height={Math.round(size.height * pixels)}
        style={{ width: size.width, height: size.height, cursor: turning ? 'grabbing' : hover === undefined ? 'grab' : 'pointer' }}
        onDoubleClick={event => {
          if (pick(event) !== undefined) return
          setView(initialView)
          setRotation(initialRotation)
          setHover(undefined)
        }}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current !== undefined) return
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, ...rotation, panX, panY, pan: event.shiftKey, moved: false }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          const active = drag.current
          if (active === undefined) {
            const node = pick(event)
            setHover(node?.id)
          } else if (active.id === event.pointerId) {
            const dx = event.clientX - active.x
            const dy = event.clientY - active.y
            if (!active.moved && Math.hypot(dx, dy) < 4) return
            active.moved = true
            setTurning(true)
            setHover(undefined)
            if (active.pan) setView(current => ({ ...current, panX: active.panX + dx, panY: active.panY + dy }))
            else setRotation({ yaw: active.yaw + dx * 0.012, pitch: active.pitch - dy * 0.012 })
          }
        }}
        onPointerLeave={() => setHover(undefined)}
        onLostPointerCapture={endDrag}
        onPointerCancel={endDrag}
        onPointerUp={event => {
          const active = drag.current
          if (active?.id !== event.pointerId) return
          endDrag(event)
          if (active.moved || Math.hypot(event.clientX - active.x, event.clientY - active.y) >= 4) return
          const node = pick(event)
          if (node?.kind === 'category' && node.category !== undefined) onCategory(node.scopeId, node.category)
          else if (node?.kind === 'note' && node.noteId !== undefined) onNote(node.scopeId, node.noteId)
          else if (node?.kind === 'hub') {
            const satellite = satellites.find(item => item.scope.id === node.scopeId)
            if (satellite !== undefined) onScope?.(satellite.scope)
          }
        }}
      />
      <div className="home-legend" role="group" aria-label="Knowledge graph legend">
        <span data-kind="sparky">Sparky</span>
        {satellites.length > 0 && <span data-kind="project">{otherScopes === 0 ? 'Projects' : 'Scopes'}</span>}
        {categories > 0 && <span data-kind="business">Categories</span>}
        {notes > 0 && <span data-kind="task">Notes</span>}
      </div>
      <p className="home-map-stats">{countLine}</p>
    </div>
  )
}
