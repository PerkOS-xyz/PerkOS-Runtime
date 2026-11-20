import { readTheme, hueColor, useThemeRevision } from '../theme'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { KnowledgeNoteView, KnowledgeScope } from '../../../shared/contract'
import sparkyHead from '../avatars/sparky-head.webp'
import { categoryHue } from './categories'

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
  /** How big it draws, when not by its count. */
  weight?: number
  hue?: number
  excerpt?: string
}
type Node = Item & { x: number; y: number; z: number }
interface Link { source: string; target: string; kind: 'category' | 'note' | 'hub' }
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

const radius = (node: Item): number => node.kind === 'center' ? 15 : node.kind === 'hub' ? 8 : node.kind === 'category' ? 4.5 + Math.sqrt(node.weight ?? node.count ?? 1) * 2.1 : 2.4

/** The notes of one scope as category spokes and note leaves around a center. */
function spokes(source: BrainScope, center: string, items: Item[], links: Link[], small: boolean): void {
  const groups = new Map<string, KnowledgeNoteView[]>()
  for (const note of source.notes) groups.set(note.category, [...(groups.get(note.category) ?? []), note])
  for (const [category, notes] of groups) {
    const id = `cat:${source.scope.id}:${category}`
    const hue = categoryHue(category)
    items.push({ id, kind: 'category', label: category, scopeId: source.scope.id, category, count: notes.length, ...(small ? { weight: Math.max(1, notes.length * 0.5) } : {}), hue })
    links.push({ source: center, target: id, kind: 'category' })
    for (const note of notes) {
      const noteId = `note:${source.scope.id}:${note.id}`
      items.push({ id: noteId, kind: 'note', label: note.title, scopeId: source.scope.id, category, noteId: note.id, hue, excerpt: note.excerpt })
      links.push({ source: id, target: noteId, kind: 'note' })
    }
  }
}

/** The scope at the center, with its categories and notes on a sphere. */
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
  const drag = useRef<{ id: number; x: number; y: number; yaw: number; pitch: number; moved: boolean } | undefined>(undefined)
  const [rotation, setRotation] = useState({ yaw: 0, pitch: 0 })
  const [turning, setTurning] = useState(false)
  const [zoom, setZoom] = useState(1)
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
    // Evenly space the surface nodes using a Fibonacci sphere.
    const nodes = items.map((item, index): Node => {
      if (index === 0) return { ...item, x: 0, y: 0, z: 0 }
      const y = 1 - (2 * index - 1) / (items.length - 1)
      const ring = Math.sqrt(1 - y * y)
      const angle = Math.PI / 4 + (index - 1) * GOLDEN_ANGLE
      return { ...item, x: ring * Math.sin(angle), y, z: ring * Math.cos(angle) }
    })
    return { nodes, links }
    // The content key stands for both inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])

  const parents = useMemo(() => {
    const map = new Map<string, string>()
    for (const link of data.links) map.set(link.target, link.source)
    return map
  }, [data])
  /** A node is lit when it is on the hovered (or focused) branch: its ancestors and descendants. */
  const lit = useCallback((id: string): boolean => {
    const target = hover ?? (focus === undefined ? undefined : `cat:${center.scope.id}:${focus}`)
    if (target === undefined) return true
    for (let current: string | undefined = id; current !== undefined; current = parents.get(current)) if (current === target) return true
    for (let current: string | undefined = target; current !== undefined; current = parents.get(current)) if (current === id) return true
    return false
  }, [hover, focus, parents, center.scope.id])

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
      setZoom(current => Math.min(6, Math.max(0.3, current * Math.exp(-delta * 0.002))))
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

  useThemeRevision()
  const theme = readTheme()
  const draw = useCallback((node: Node, ctx: CanvasRenderingContext2D, scale: number) => {
    const { x, y } = node
    const r = radius(node)
    const color = (alpha = 1) => hueColor(node.hue ?? theme('--knowledge-default-hue'), theme('--knowledge-category-sl'), alpha)
    ctx.save()
    ctx.globalAlpha = lit(String(node.id)) ? 1 : 0.12
    if (node.kind === 'center') {
      ctx.shadowColor = theme('--ember')
      ctx.shadowBlur = 30
      if (center.scope.kind === 'global' && face !== undefined) {
        ctx.beginPath()
        ctx.arc(x, y, r * 0.9, 0, Math.PI * 2)
        ctx.fillStyle = theme('--sparky-16')
        ctx.fill()
        ctx.shadowBlur = 0
        ctx.drawImage(face, x - r * 1.25, y - r * 1.25, r * 2.5, r * 2.5)
      } else {
        ctx.beginPath()
        ctx.moveTo(x, y - r)
        ctx.lineTo(x + r, y)
        ctx.lineTo(x, y + r)
        ctx.lineTo(x - r, y)
        ctx.closePath()
        const gradient = ctx.createLinearGradient(x - r, y - r, x + r, y + r)
        gradient.addColorStop(0, theme('--ember-soft'))
        gradient.addColorStop(1, theme('--ember'))
        ctx.fillStyle = gradient
        ctx.fill()
      }
    } else if (node.kind === 'hub') {
      ctx.shadowColor = theme('--ember')
      ctx.shadowBlur = hover === node.id ? 18 : 8
      ctx.beginPath()
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r, y)
      ctx.lineTo(x, y + r)
      ctx.lineTo(x - r, y)
      ctx.closePath()
      ctx.fillStyle = theme('--ember')
      ctx.fill()
    } else if (node.kind === 'category') {
      ctx.shadowColor = color()
      ctx.shadowBlur = hover === node.id ? 20 : 10
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = color(0.9)
      ctx.fill()
    } else {
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = color(hover === node.id ? 1 : 0.72)
      ctx.fill()
    }
    ctx.shadowBlur = 0
    const named = node.kind !== 'note' || hover === node.id || scale > 2.6
    if (named) {
      const text = node.kind === 'category' ? `${node.label} · ${node.count ?? 0}` : node.label
      const short = text.length > 30 ? `${text.slice(0, 29)}…` : text
      const big = node.kind === 'center' || node.kind === 'hub'
      ctx.font = `${big ? 700 : 500} ${Math.max(2.5, (big ? 12.5 : node.kind === 'category' ? 10.5 : 9) / scale)}px ${big ? "'Bricolage Grotesque', sans-serif" : "'IBM Plex Mono', monospace"}`
      // Labels point away from the center, so the middle of the star stays readable.
      const outward = node.kind === 'center' ? 1 : x >= 0 ? 1 : -1
      ctx.textAlign = node.kind === 'center' ? 'center' : outward > 0 ? 'left' : 'right'
      ctx.textBaseline = node.kind === 'center' ? 'top' : 'middle'
      const at = node.kind === 'center' ? x : x + outward * (r + 4 / scale)
      const top = node.kind === 'center' ? y + r + 4 / scale : y
      ctx.lineJoin = 'round'
      ctx.lineWidth = 3.2 / scale
      ctx.strokeStyle = theme('--graph-label-outline')
      ctx.strokeText(short, at, top)
      ctx.fillStyle = node.kind === 'category' ? color() : node.kind === 'note' ? theme('--graph-text') : theme('--graph-brain-text')
      ctx.fillText(short, at, top)
    }
    ctx.restore()
  }, [lit, hover, face, center.scope.kind, theme])

  const pixels = window.devicePixelRatio || 1
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    ctx.setTransform(pixels, 0, 0, pixels, 0, 0)
    ctx.clearRect(0, 0, size.width, size.height)
    ctx.translate(size.width / 2, size.height / 2)
    ctx.scale(zoom, zoom)
    const byId = new Map(projected.map(node => [node.id, node]))
    for (const link of data.links) {
      const source = byId.get(link.source)!
      const target = byId.get(link.target)!
      ctx.beginPath()
      ctx.moveTo(source.x, source.y)
      ctx.lineTo(target.x, target.y)
      ctx.strokeStyle = lit(link.target) && (hover !== undefined || focus !== undefined) ? theme('--line-ink-40') : theme('--line-ink-10')
      ctx.lineWidth = link.kind === 'hub' ? 1.1 : 0.7
      ctx.setLineDash(link.kind === 'hub' ? [3, 3] : [])
      ctx.stroke()
    }
    ctx.setLineDash([])
    for (const node of projected) draw(node, ctx, zoom)
  }, [data, draw, focus, hover, lit, pixels, projected, size, theme, zoom])

  const pick = (event: PointerEvent<HTMLCanvasElement>): Node | undefined => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = (event.clientX - bounds.left - size.width / 2) / zoom
    const y = (event.clientY - bounds.top - size.height / 2) / zoom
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

  const hoveredNote = projected.find(node => node.id === hover && node.kind === 'note')
  return (
    <div className="brain" ref={box} data-shown="true">
      <canvas
        ref={canvas}
        aria-label="Knowledge graph. Drag to turn the sphere."
        title={hoveredNote === undefined ? undefined : [hoveredNote.label, hoveredNote.excerpt].filter(Boolean).join('\n')}
        width={Math.round(size.width * pixels)}
        height={Math.round(size.height * pixels)}
        style={{ width: size.width, height: size.height, cursor: turning ? 'grabbing' : hover === undefined ? 'grab' : 'pointer' }}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current !== undefined) return
          drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, ...rotation, moved: false }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          const active = drag.current
          if (active === undefined) {
            const node = pick(event)
            setHover(node?.kind === 'center' ? undefined : node?.id)
          } else if (active.id === event.pointerId) {
            const dx = event.clientX - active.x
            const dy = event.clientY - active.y
            if (!active.moved && Math.hypot(dx, dy) < 4) return
            active.moved = true
            setTurning(true)
            setHover(undefined)
            setRotation({ yaw: active.yaw + dx * 0.012, pitch: active.pitch - dy * 0.012 })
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
    </div>
  )
}
