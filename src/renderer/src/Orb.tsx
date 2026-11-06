import type { CSSProperties } from 'react'

/** A bot is an orb with its own colour; it breathes while it is answering. */
export function Orb({ hue, size, thinking = false }: { hue: number; size: number; thinking?: boolean }) {
  const style = { '--h': hue, width: size, height: size } as CSSProperties
  return <span className="orb" style={style} data-thinking={thinking} aria-hidden="true" />
}
