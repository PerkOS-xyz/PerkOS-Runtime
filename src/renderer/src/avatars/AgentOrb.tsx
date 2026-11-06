/**
 * AgentOrb, the agent's visual identity everywhere in PerkOS: a role-tinted
 * gradient circle with a role glyph and initials. A colleague badge, never a
 * robot. Same rules as PerkOS App (`PerkOS/app/components/AgentOrb.tsx`):
 * under 24 px a plain circle, from 24 px the glyph, from 40 px the initials
 * with the glyph as a badge at the top right. PerkOS Bot adds `thinking`:
 * the orb breathes while the bot answers.
 */
import type { CSSProperties } from 'react'
import { agentInitials, agentVisual } from './agentVisuals'

export function AgentOrb({ name, role, size = 40, status, thinking = false }: {
  /** Display name: drives initials and the fallback hue. */
  name: string
  /** Role preset id or free role text. */
  role?: string | null
  size?: number
  /** Halo: available (green) or resting (muted). */
  status?: 'available' | 'resting' | null
  thinking?: boolean
}) {
  const { hue, Icon } = agentVisual({ presetId: role ?? null, role: role ?? null, name })
  const showInitials = size >= 40
  const showGlyph = size >= 24
  const ring = status === 'available'
    ? '0 0 0 2px var(--bg), 0 0 0 4px hsla(150, 60%, 66%, 0.85)'
    : status === 'resting'
      ? '0 0 0 2px var(--bg), 0 0 0 4px hsla(24, 12%, 50%, 0.4)'
      : ''
  const style: CSSProperties = {
    ['--h' as string]: hue,
    width: size,
    height: size,
    background: `radial-gradient(circle at 30% 30%, hsla(${hue}, 70%, 60%, 0.55), hsla(${hue}, 70%, 35%, 0.25))`,
    boxShadow: [
      `0 0 0 1px hsla(${hue}, 60%, 55%, 0.35)`,
      size >= 48 ? `0 0 ${Math.round(size / 5)}px 2px hsla(${hue}, 65%, 50%, 0.18)` : '',
      ring,
    ].filter(Boolean).join(', '),
    filter: status === 'resting' ? 'saturate(0.45)' : undefined,
    opacity: status === 'resting' ? 0.78 : 1,
  }
  const ink = `hsla(${hue}, 85%, 88%, 0.95)`
  return (
    <span className="agent-orb" style={style} data-thinking={thinking} aria-hidden="true">
      {showInitials
        ? <span className="agent-orb-initials" style={{ fontSize: Math.max(11, Math.round(size * 0.34)), color: ink }}>{agentInitials(name)}</span>
        : showGlyph ? <Icon style={{ width: Math.round(size * 0.5), height: Math.round(size * 0.5), color: ink }} /> : null}
      {showInitials && showGlyph && (
        <span
          className="agent-orb-badge"
          style={{
            width: Math.round(size * 0.38),
            height: Math.round(size * 0.38),
            right: -Math.round(size * 0.04),
            top: -Math.round(size * 0.04),
            background: `hsla(${hue}, 60%, 28%, 0.95)`,
            boxShadow: `0 0 0 1.5px hsla(${hue}, 60%, 60%, 0.5)`,
          }}
        >
          <Icon style={{ width: Math.round(size * 0.22), height: Math.round(size * 0.22), color: `hsla(${hue}, 90%, 85%, 1)` }} />
        </span>
      )}
    </span>
  )
}
