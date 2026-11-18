import { readTheme, hueColor, useThemeRevision } from '../theme'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from 'react-force-graph-2d'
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
type Node = NodeObject<Item>
type Link = LinkObject<Node, { kind: 'category' | 'note' | 'hub' }>

const idOf = (end: string | number | Node | undefined): string => (typeof end === 'object' && end !== null ? String(end.id) : String(end))
const radius = (node: Item): number => node.kind === 'center' ? 15 : node.kind === 'hub' ? 8 : node.kind === 'category' ? 4.5 + Math.sqrt(node.weight ?? node.count ?? 1) * 2.1 : 2.4

/** The notes of one scope as category spokes and note leaves around a center. */
function spokes(source: BrainScope, center: string, items: Item[], links: Link[], small: boolean): void {
  const groups = new Map<string, KnowledgeNoteView[]>()
  for (const note of source.notes) groups.set(note.category, [...(groups.get(note.category) ?? []), note])
  for (const [category, notes] of groups) {
    const id = `cat:${source.scope.id}:${category}`
    const hue = categoryHue(category)
    items.push({ id, kind: 'category', label: category, scopeId: source.scope.id, category, count: notes.length, ...(small ? { weight: Math.max(1, notes.length * 0.5) } : {}), hue })
    links.push({ source: center, target: id, kind: 'category' } as Link)
    for (const note of notes) {
      const noteId = `note:${source.scope.id}:${note.id}`
      items.push({ id: noteId, kind: 'note', label: note.title, scopeId: source.scope.id, category, noteId: note.id, hue, excerpt: note.excerpt })
      links.push({ source: id, target: noteId, kind: 'note' } as Link)
    }
  }
}

/**
 * A scope's knowledge as a star: the scope at the center, its categories as
 * spokes sized by how much they hold, and every note as a leaf in its
 * category's colour. On Home the projects sit around the global center, each
 * with its own star. Hover lights a branch; a click opens it.
 */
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
  const graph = useRef<ForceGraphMethods<Node, Link> | undefined>(undefined)
  const [size, setSize] = useState({ width: 600, height: 400 })
  const [hover, setHover] = useState<string | undefined>()
  const [shown, setShown] = useState(false)
  const [face, setFace] = useState<HTMLImageElement | undefined>()
  const ticks = useRef(0)

  useEffect(() => {
    const image = new Image()
    image.onload = () => setFace(image)
    image.src = sparkyHead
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
      links.push({ source: middle, target: hub, kind: 'hub' } as Link)
      spokes(satellite, hub, items, links, true)
    }
    return { nodes: items.map(item => ({ ...item, ...(item.kind === 'center' ? { fx: 0, fy: 0 } : {}) })) as Node[], links }
    // The content key stands for both inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])

  const parents = useMemo(() => {
    const map = new Map<string, string>()
    for (const link of data.links) map.set(idOf(link.target), idOf(link.source))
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
    const measure = (): void => setSize({ width: Math.max(240, element.clientWidth), height: Math.max(220, element.clientHeight) })
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    measure()
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    ticks.current = 0
    const timer = window.setTimeout(() => {
      const methods = graph.current
      if (methods === undefined) return
      const charge = methods.d3Force('charge') as { strength?: (value: (node: Node) => number) => unknown } | undefined
      charge?.strength?.((node: Node) => (node.kind === 'note' ? -40 : node.kind === 'hub' ? -320 : -220))
      const link = methods.d3Force('link') as { distance?: (value: (link: Link) => number) => unknown } | undefined
      link?.distance?.(item => (item.kind === 'hub' ? 210 : item.kind === 'category' ? (idOf(item.source) === `scope:${center.scope.id}` ? 92 : 46) : 26))
      methods.d3ReheatSimulation()
    }, 40)
    return () => window.clearTimeout(timer)
  }, [data, center.scope.id])

  const fit = useCallback((duration: number) => graph.current?.zoomToFit(duration, 80), [])
  useEffect(() => {
    if (shown) fit(300)
  }, [size, shown, fit])

  useThemeRevision()
  const theme = readTheme()
  const draw = useCallback((node: Node, ctx: CanvasRenderingContext2D, scale: number) => {
    const x = node.x ?? 0
    const y = node.y ?? 0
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

  return (
    <div className="brain" ref={box} data-shown={shown}>
      <ForceGraph2D<Node, Link>
        ref={graph}
        width={size.width}
        height={size.height}
        graphData={data}
        backgroundColor={theme('--transparent')}
        nodeId="id"
        nodeLabel={node => (node.kind === 'note' ? [node.label, node.excerpt ?? ''].filter(Boolean).join('\n') : '')}
        nodeCanvasObject={draw}
        nodePointerAreaPaint={(node, paint, ctx) => {
          ctx.beginPath()
          ctx.arc(node.x ?? 0, node.y ?? 0, radius(node) + 3, 0, Math.PI * 2)
          ctx.fillStyle = paint
          ctx.fill()
        }}
        linkColor={link => (lit(idOf(link.target)) && (hover !== undefined || focus !== undefined) ? theme('--line-ink-40') : theme('--line-ink-10'))}
        linkWidth={link => (link.kind === 'hub' ? 1.1 : 0.7)}
        linkLineDash={link => (link.kind === 'hub' ? [3, 3] : null)}
        onNodeHover={node => setHover(node === null || node.kind === 'center' ? undefined : String(node.id))}
        onNodeClick={node => {
          if (node.kind === 'category' && node.category !== undefined) onCategory(node.scopeId, node.category)
          else if (node.kind === 'note' && node.noteId !== undefined) onNote(node.scopeId, node.noteId)
          else if (node.kind === 'hub') {
            const satellite = satellites.find(item => item.scope.id === node.scopeId)
            if (satellite !== undefined) onScope?.(satellite.scope)
          }
        }}
        onEngineTick={() => {
          if (shown) return
          ticks.current += 1
          if (ticks.current < 40) return
          fit(0)
          setShown(true)
        }}
        onEngineStop={() => {
          fit(500)
          setShown(true)
        }}
        minZoom={0.3}
        maxZoom={6}
        cooldownTicks={160}
        d3VelocityDecay={0.3}
        enableNodeDrag
      />
    </div>
  )
}
