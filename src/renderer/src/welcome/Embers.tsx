import { readTheme, useThemeRevision, withAlpha } from '../theme'
import { useEffect, useRef } from 'react'

/** The PerkOS ember colours, as PerkOS Runtime draws them. */
const EMBER_TOKENS = ['--sparky', '--ember-rose', '--ember-light'] as const

/** Slow embers rising behind the welcome and setup screens. Nothing moves when the person asks for less motion. */
export function Embers() {
  const ref = useRef<HTMLCanvasElement>(null)

  const themeRevision = useThemeRevision()
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const canvas = ref.current
    const context = canvas?.getContext('2d')
    if (canvas === null || canvas === undefined || context === null || context === undefined) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    let width = 0
    let height = 0
    let frame = 0
    const resize = (): void => {
      width = canvas.width = Math.max(1, Math.floor(canvas.offsetWidth * dpr))
      height = canvas.height = Math.max(1, Math.floor(canvas.offsetHeight * dpr))
    }
    resize()
    window.addEventListener('resize', resize)
    const color = readTheme(canvas)
    const colors = EMBER_TOKENS.map(color)
    const dots = Array.from({ length: 46 }, () => ({
      x: Math.random(),
      y: Math.random(),
      r: Math.random() * 1.5 + 0.3,
      vx: (Math.random() - 0.5) * 0.00018,
      vy: -(Math.random() * 0.0003 + 0.00008),
      color: colors[Math.floor(Math.random() * colors.length)] ?? color(EMBER_TOKENS[0]),
      phase: Math.random() * Math.PI * 2,
      speed: Math.random() * 0.03 + 0.01,
    }))
    const tick = (): void => {
      context.clearRect(0, 0, width, height)
      for (const dot of dots) {
        dot.x += dot.vx
        dot.y += dot.vy
        dot.phase += dot.speed
        if (dot.y < -0.05) {
          dot.y = 1.05
          dot.x = Math.random()
        }
        const alpha = 0.18 + 0.4 * (Math.sin(dot.phase) * 0.5 + 0.5)
        context.beginPath()
        context.arc(dot.x * width, dot.y * height, dot.r * dpr, 0, Math.PI * 2)
        context.fillStyle = withAlpha(dot.color, alpha)
        context.shadowColor = withAlpha(dot.color, 0.75)
        context.shadowBlur = 7 * dpr
        context.fill()
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', resize)
    }
  }, [themeRevision])

  return <canvas ref={ref} className="embers" aria-hidden="true" />
}
