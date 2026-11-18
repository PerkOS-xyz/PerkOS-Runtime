import { readTheme, useThemeRevision, withAlpha } from '../theme'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from 'react-force-graph-2d'
import type { Bot, GraphLink, GraphNode } from '../../../shared/contract'
import { archetypeOf, defaultAvatar, SPARKY_AVATAR } from '../../../shared/avatars'
import { avatarImage } from '../avatars/AgentOrb'
import sparkyHead from '../avatars/sparky-head.webp'

type Node = NodeObject<GraphNode & { degree: number }>
type Link = LinkObject<Node, { kind: GraphLink['kind'] }>

/** Colours per kind of node, in the app's ember night. */
const COLOR: Record<GraphNode['type'], string> = {
  sparky: '--sparky',
  business: '--ember-soft',
  agent: '--info',
  project: '--ember',
  task: '--text-muted',
  model: '--ok',
  chat: '--lavender',
}
/** Finished work the system keeps: warm gold, as a page. */
const LEARNED = '--learned'
const TASK_COLOR: Record<string, string> = { Backlog: '--off', 'In progress': '--info', Review: '--warn', Done: '--ok' }

const SIZE: Record<GraphNode['type'], number> = { sparky: 30, business: 11, agent: 12, project: 8, task: 3.4, model: 6, chat: 4.6 }

const idOf = (end: string | number | Node | undefined): string => (typeof end === 'object' && end !== null ? String(end.id) : String(end))

/** One image per face, loaded once and drawn on the canvas when ready. */
function useImages(sources: readonly string[]): Map<string, HTMLImageElement> {
  const [images, setImages] = useState(new Map<string, HTMLImageElement>())
  const key = sources.join('|')
  useEffect(() => {
    let alive = true
    for (const source of new Set(sources)) {
      const image = new Image()
      image.onload = () => {
        if (alive) setImages(current => new Map(current).set(source, image))
      }
      image.src = source
    }
    return () => {
      alive = false
    }
    // The key covers the list's contents.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return images
}

/**
 * The local system as a knowledge graph, Sparky at the center: businesses, their
 * agents and projects, the projects' tasks, and the models the agents think with.
 * Hover lights a node's neighbours; a click opens what the node stands for.
 */
export function KnowledgeGraph({ nodes, links, bots, onPick }: {
  nodes: GraphNode[]
  links: GraphLink[]
  bots: Bot[]
  onPick: (node: GraphNode) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const graph = useRef<ForceGraphMethods<Node, Link> | undefined>(undefined)
  const [size, setSize] = useState({ width: 600, height: 400 })
  const [hover, setHover] = useState<string | undefined>()

  const faceOf = useCallback((node: GraphNode): string | undefined => {
    if (node.type === 'sparky') return sparkyHead
    if (node.type !== 'agent') return undefined
    const bot = bots.find(item => `agent:${item.id}` === node.id)
    const look = bot?.avatar ?? defaultAvatar(bot?.role ?? '', bot?.name ?? node.label)
    if (look === SPARKY_AVATAR) return sparkyHead
    return typeof look === 'number' ? avatarImage(archetypeOf(look).id) : look
  }, [bots])
  const images = useImages(nodes.map(faceOf).filter((source): source is string => source !== undefined))

  // The summary refreshes whenever work changes. The same graph keeps the same
  // data, and a changed one keeps every node where it was, so the picture
  // never starts over from a heap in the middle.
  const placed = useRef(new Map<string, Node>())
  const content = JSON.stringify([nodes, links])
  const data = useMemo(() => {
    const degree = new Map<string, number>()
    for (const link of links) {
      degree.set(link.source, (degree.get(link.source) ?? 0) + 1)
      degree.set(link.target, (degree.get(link.target) ?? 0) + 1)
    }
    const next = nodes.map(node => {
      const before = placed.current.get(node.id)
      const where = before === undefined ? {} : { x: before.x, y: before.y, vx: 0, vy: 0 }
      return { ...node, ...where, degree: degree.get(node.id) ?? 0, ...(node.type === 'sparky' ? { fx: 0, fy: 0 } : {}) } as Node
    })
    placed.current = new Map(next.map(node => [String(node.id), node]))
    return { nodes: next, links: links.map(link => ({ ...link })) as Link[] }
    // The content key stands for nodes and links.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content])
  // What the graph is made of: a new node or link fits the picture again.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shape = useMemo(() => [...nodes.map(node => node.id).sort(), ...links.map(link => `${link.source}>${link.target}`).sort()].join('|'), [content])
  const fittedShape = useRef<string | undefined>(undefined)
  // Once the person zooms or pans, the view is theirs until the graph changes shape.
  const moved = useRef(false)
  const framing = useRef(0)
  // The first layout starts as a heap at the center: show the graph once it is framed.
  const [shown, setShown] = useState(false)
  const ticks = useRef(0)

  /** Frame the whole graph, below the heading and above the stats, never closer than life size. */
  const fit = useCallback((duration: number) => {
    const methods = graph.current
    if (methods === undefined) return
    framing.current = Date.now() + duration + 200
    const box = methods.getGraphBbox()
    if (box === null || box === undefined) return
    const top = 118
    const bottom = 52
    const side = 70
    const width = Math.max(1, box.x[1] - box.x[0])
    const height = Math.max(1, box.y[1] - box.y[0])
    const zoom = Math.max(0.35, Math.min(1.25, (size.width - side * 2) / width, (size.height - top - bottom) / height))
    const centerX = (box.x[0] + box.x[1]) / 2
    const centerY = (box.y[0] + box.y[1]) / 2 - (top - bottom) / 2 / zoom
    methods.centerAt(centerX, centerY, duration)
    methods.zoom(zoom, duration)
  }, [size])

  const neighbours = useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const link of links) {
      if (!map.has(link.source)) map.set(link.source, new Set())
      if (!map.has(link.target)) map.set(link.target, new Set())
      map.get(link.source)?.add(link.target)
      map.get(link.target)?.add(link.source)
    }
    return map
  }, [links])
  const lit = useCallback((id: string) => hover === undefined || hover === id || neighbours.get(hover)?.has(id) === true, [hover, neighbours])

  useEffect(() => {
    const element = box.current
    if (element === null) return
    const observer = new ResizeObserver(() => setSize({ width: Math.max(240, element.clientWidth), height: Math.max(220, element.clientHeight) }))
    observer.observe(element)
    setSize({ width: Math.max(240, element.clientWidth), height: Math.max(220, element.clientHeight) })
    return () => observer.disconnect()
  }, [])

  // Room to read: more repulsion and longer links near Sparky. The picture is
  // framed once it settles (see onEngineStop), and again when the window resizes.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const methods = graph.current
      if (methods === undefined) return
      const charge = methods.d3Force('charge') as { strength?: (value: number) => unknown } | undefined
      charge?.strength?.(-260)
      const link = methods.d3Force('link') as { distance?: (value: (link: Link) => number) => unknown } | undefined
      link?.distance?.(item => (item.kind === 'coordinates' ? 120 : item.kind === 'on' ? 34 : item.kind === 'thinks with' ? 90 : item.kind === 'talked with' || item.kind === 'about' ? 42 : 64))
      methods.d3ReheatSimulation()
    }, 60)
    return () => window.clearTimeout(timer)
  }, [data])
  useEffect(() => {
    if (fittedShape.current !== undefined && !moved.current) fit(300)
  }, [fit])

  useThemeRevision()
  const theme = readTheme()
  const draw = useCallback((node: Node, ctx: CanvasRenderingContext2D, scale: number) => {
    const x = node.x ?? 0
    const y = node.y ?? 0
    const on = lit(String(node.id))
    const r = SIZE[node.type] * (node.type === 'agent' || node.type === 'business' ? 1 + Math.min(0.5, node.degree * 0.04) : node.learned === true ? 1.45 : 1)
    const color = theme(node.learned === true ? LEARNED : node.type === 'task' ? TASK_COLOR[node.state ?? ''] ?? COLOR.task : COLOR[node.type])
    ctx.save()
    ctx.globalAlpha = on ? 1 : 0.16
    const face = faceOf(node)
    const image = face === undefined ? undefined : images.get(face)
    if (image !== undefined) {
      // Faces: a soft glow in the agent's colour, then the 3D companion or Sparky's head.
      ctx.shadowColor = color
      ctx.shadowBlur = node.type === 'sparky' ? 36 : hover === node.id ? 20 : 10
      ctx.beginPath()
      ctx.arc(x, y, r * 0.82, 0, Math.PI * 2)
      ctx.fillStyle = withAlpha(color, 0x22 / 255)
      ctx.fill()
      ctx.shadowBlur = 0
      const size = r * 2.4
      ctx.drawImage(image, x - size / 2, y - size / 2, size, size)
      if (node.type === 'agent' && node.state !== 'ready') {
        ctx.beginPath()
        ctx.arc(x + r * 0.8, y + r * 0.8, Math.max(2, r * 0.22), 0, Math.PI * 2)
        ctx.fillStyle = theme('--off')
        ctx.fill()
      }
    } else if (node.type === 'business') {
      const side = r * 1.8
      ctx.shadowColor = color
      ctx.shadowBlur = hover === node.id ? 18 : 8
      ctx.beginPath()
      ctx.roundRect(x - side / 2, y - side / 2, side, side, side * 0.28)
      const gradient = ctx.createLinearGradient(x - side / 2, y - side / 2, x + side / 2, y + side / 2)
      gradient.addColorStop(0, theme('--ember-soft'))
      gradient.addColorStop(1, theme('--sparky'))
      ctx.fillStyle = gradient
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.fillStyle = theme('--white-95')
      ctx.font = `700 ${side * 0.55}px 'Bricolage Grotesque', sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(node.label.trim()[0]?.toUpperCase() ?? 'B', x, y + side * 0.03)
    } else if (node.type === 'project') {
      ctx.shadowColor = color
      ctx.shadowBlur = 10
      ctx.beginPath()
      ctx.moveTo(x, y - r)
      ctx.lineTo(x + r, y)
      ctx.lineTo(x, y + r)
      ctx.lineTo(x - r, y)
      ctx.closePath()
      ctx.fillStyle = color
      ctx.fill()
    } else if (node.learned === true) {
      // Finished work: a small page with a folded corner and a warm glow.
      const w = r * 1.5
      const h = r * 1.9
      ctx.shadowColor = color
      ctx.shadowBlur = hover === node.id ? 16 : 8
      ctx.beginPath()
      ctx.moveTo(x - w / 2, y - h / 2)
      ctx.lineTo(x + w / 2 - w * 0.32, y - h / 2)
      ctx.lineTo(x + w / 2, y - h / 2 + w * 0.32)
      ctx.lineTo(x + w / 2, y + h / 2)
      ctx.lineTo(x - w / 2, y + h / 2)
      ctx.closePath()
      ctx.fillStyle = color
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.fillStyle = theme('--graph-ink-55')
      for (let line = 0; line < 3; line += 1) ctx.fillRect(x - w * 0.3, y - h * 0.12 + line * h * 0.2, w * (line === 2 ? 0.36 : 0.6), Math.max(0.35, h * 0.06))
    } else if (node.type === 'chat') {
      // A conversation: a speech bubble.
      ctx.beginPath()
      ctx.roundRect(x - r, y - r * 0.8, r * 2, r * 1.5, r * 0.55)
      ctx.moveTo(x - r * 0.35, y + r * 0.65)
      ctx.lineTo(x - r * 0.7, y + r * 1.15)
      ctx.lineTo(x + r * 0.1, y + r * 0.68)
      ctx.fillStyle = withAlpha(color, 0xcc / 255)
      ctx.fill()
    } else if (node.type === 'model') {
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.lineWidth = 1.6
      ctx.strokeStyle = node.state === 'ready' ? theme(COLOR.model) : theme('--text-faint')
      ctx.stroke()
      ctx.beginPath()
      ctx.arc(x, y, r * 0.42, 0, Math.PI * 2)
      ctx.fillStyle = node.state === 'ready' ? theme(COLOR.model) : theme('--text-faint')
      ctx.fill()
    } else {
      ctx.beginPath()
      ctx.arc(x, y, r, 0, Math.PI * 2)
      ctx.fillStyle = color
      ctx.fill()
    }
    const label = (node.type !== 'task' && node.type !== 'chat') || hover === node.id || scale > 2.4
    if (label && node.type !== 'sparky') {
      ctx.globalAlpha = on ? 0.95 : 0.25
      ctx.font = `${node.type === 'business' ? 600 : 500} ${Math.max(3, (node.type === 'task' || node.type === 'chat' ? 9 : 11) / scale)}px 'IBM Plex Mono', monospace`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'top'
      const text = node.label.length > 26 ? `${node.label.slice(0, 25)}…` : node.label
      const top = y + r * (face === undefined ? 1.25 : 1.35) + 2 / scale
      // A dark edge keeps a label readable where it crosses a face or a line.
      ctx.lineJoin = 'round'
      ctx.lineWidth = 3.2 / scale
      ctx.strokeStyle = theme('--graph-label-outline')
      ctx.strokeText(text, x, top)
      ctx.fillStyle = node.type === 'business' ? theme('--graph-business-text') : theme('--graph-text')
      ctx.fillText(text, x, top)
    }
    ctx.restore()
  }, [faceOf, hover, images, lit, theme])

  return (
    <div className="kgraph" ref={box} data-shown={shown}>
      <ForceGraph2D<Node, Link>
        ref={graph}
        width={size.width}
        height={size.height}
        graphData={data}
        backgroundColor={theme('--transparent')}
        nodeId="id"
        nodeLabel={node => [`${node.label}${node.state === undefined ? '' : ` · ${node.state}`}`, node.detail ?? ''].filter(Boolean).join('\n')}
        nodeCanvasObject={draw}
        nodePointerAreaPaint={(node, color, ctx) => {
          ctx.beginPath()
          ctx.arc(node.x ?? 0, node.y ?? 0, SIZE[node.type] * 1.3 + 2, 0, Math.PI * 2)
          ctx.fillStyle = color
          ctx.fill()
        }}
        linkColor={link => (hover === undefined || hover === idOf(link.source) || hover === idOf(link.target) ? theme('--line-ink-28') : theme('--line-ink-05'))}
        linkWidth={link => (hover !== undefined && (hover === idOf(link.source) || hover === idOf(link.target)) ? 1.6 : 0.7)}
        linkLineDash={link => (link.kind === 'thinks with' ? [2, 3] : link.kind === 'talked with' || link.kind === 'about' ? [1, 2] : null)}
        onNodeHover={node => setHover(node === null ? undefined : String(node.id))}
        onNodeClick={node => onPick(node)}
        onEngineTick={() => {
          if (shown) return
          ticks.current += 1
          if (ticks.current < 50) return
          fit(0)
          setShown(true)
        }}
        onEngineStop={() => {
          if (fittedShape.current !== shape) moved.current = false
          fittedShape.current = shape
          if (!moved.current) fit(600)
          setShown(true)
        }}
        onZoom={() => {
          if (fittedShape.current !== undefined && Date.now() > framing.current) moved.current = true
        }}
        minZoom={0.3}
        maxZoom={5}
        cooldownTicks={140}
        d3VelocityDecay={0.32}
        enableNodeDrag
      />
    </div>
  )
}
