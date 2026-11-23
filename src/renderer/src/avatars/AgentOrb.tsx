/**
 * The agent's face everywhere in the window, drawn the way PerkOS App draws
 * it (`PerkOS/app/components/AgentIdentityAvatar.tsx`): the agent's 3D
 * companion (or its owner's photo) over a soft glow, with a status dot.
 * Sparky wears its own samurai head with the PerkOS pink glow, as in PerkOS App.
 * While the agent answers, the glow brightens and the companion floats.
 */
import type { CSSProperties } from 'react'
import { type AgentAvatar, archetypeOf, defaultAvatar, SPARKY_AVATAR } from '../../../shared/avatars'
import sparkyHead from './sparky-head.webp'
import { useActiveThemeTemplate, useThemeImage } from '../theme'

const images = import.meta.glob<string>('./v3/*.webp', { eager: true, query: '?url', import: 'default' })

/** Image URL per archetype id, from the bundled `NN-slug.webp` files. */
const IMAGE_BY_ID = new Map(Object.entries(images).map(([path, url]) => [Number(/\/(\d+)-/.exec(path)?.[1]), url]))

/**
 * @param id - an archetype id.
 * @returns the URL of its image.
 */
export function avatarImage(id: number): string | undefined {
  return IMAGE_BY_ID.get(id)
}

const STATUS_COLOR = { available: '#35e08a', resting: '#64748b' } as const
/** The PerkOS pink Sparky glows with in PerkOS App. */
const SPARKY_COLOR = '#ec1b69'
const THINKING_COLOR = '#a78bfa'

export function AgentOrb({ name, role, avatar, size = 40, status, thinking = false }: {
  /** Display name; with the role it picks the look when the agent has none stored. */
  name: string
  role?: string | null
  avatar?: AgentAvatar
  size?: number
  /** Status dot: available (green) or resting (muted look). */
  status?: 'available' | 'resting' | null
  thinking?: boolean
}) {
  const look = avatar ?? defaultAvatar(role ?? '', name)
  const sparky = look === SPARKY_AVATAR
  const template = useActiveThemeTemplate()
  const sparkyImage = useThemeImage(sparky ? template?.sparky : undefined)
  const photo = typeof look === 'string' && !sparky ? look : undefined
  const archetype = archetypeOf(typeof look === 'number' ? look : 1)
  const own = sparky ? SPARKY_COLOR : `hsl(${archetype.hue} 90% 58%)`
  const color = thinking ? (sparky ? SPARKY_COLOR : THINKING_COLOR) : status === undefined || status === null ? own : STATUS_COLOR[status]
  const muted = status === 'resting' && !thinking
  const style: CSSProperties = { width: size, height: size, opacity: muted ? 0.62 : 1 }
  const dot = Math.max(7, Math.round(size * 0.18))
  return (
    <span className="agent-face" style={style} data-thinking={thinking} aria-hidden="true">
      <span className="agent-face-glow" style={{ background: color, boxShadow: `0 0 ${Math.max(10, Math.round(size * 0.28))}px ${color}` }} />
      {sparky
        ? <img className="agent-face-art agent-face-sparky" src={sparkyImage ?? sparkyHead} alt="" draggable={false} style={muted ? { filter: 'grayscale(.7) saturate(.55)' } : undefined} />
        : photo !== undefined
        ? <img className="agent-face-photo" src={photo} alt="" draggable={false} />
        : <img className="agent-face-art" src={avatarImage(archetype.id)} alt="" draggable={false} decoding="async" style={muted ? { filter: 'grayscale(.7) saturate(.55)' } : undefined} />}
      {(status !== undefined && status !== null) || thinking
        ? <span className="agent-face-dot" style={{ width: dot, height: dot, background: color, boxShadow: `0 0 8px ${color}` }} />
        : null}
    </span>
  )
}
