import { readTheme, withAlpha } from './theme'

type Theme = ReturnType<typeof readTheme>

export const graphColor = {
  sparky: '--sparky',
  business: '--ember-soft',
  project: '--ember',
  task: '--text-muted',
} as const

export function drawGraphFace(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, image: HTMLImageElement | undefined, blur: number): void {
  ctx.shadowColor = color
  ctx.shadowBlur = blur
  ctx.beginPath()
  ctx.arc(x, y, r * 0.82, 0, Math.PI * 2)
  ctx.fillStyle = withAlpha(color, 0x22 / 255)
  ctx.fill()
  ctx.shadowBlur = 0
  const size = r * 2.4
  if (image !== undefined) ctx.drawImage(image, x - size / 2, y - size / 2, size, size)
}

export function drawGraphSquare(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, label: string, theme: Theme, hovered: boolean): void {
  const side = r * 1.8
  ctx.shadowColor = color
  ctx.shadowBlur = hovered ? 18 : 8
  ctx.beginPath()
  ctx.roundRect(x - side / 2, y - side / 2, side, side, side * 0.28)
  const gradient = ctx.createLinearGradient(x - side / 2, y - side / 2, x + side / 2, y + side / 2)
  gradient.addColorStop(0, theme(graphColor.business))
  gradient.addColorStop(1, theme(graphColor.sparky))
  ctx.fillStyle = gradient
  ctx.fill()
  ctx.shadowBlur = 0
  ctx.fillStyle = theme('--white-95')
  ctx.font = `700 ${side * 0.55}px 'Bricolage Grotesque', sans-serif`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(label.trim()[0]?.toUpperCase() ?? 'B', x, y + side * 0.03)
}

export function drawGraphDiamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string): void {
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
}

export function drawGraphDot(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string, blur = 0): void {
  if (blur > 0) {
    ctx.shadowColor = color
    ctx.shadowBlur = blur
  }
  ctx.beginPath()
  ctx.arc(x, y, r, 0, Math.PI * 2)
  ctx.fillStyle = color
  ctx.fill()
}

export function drawGraphLabel(ctx: CanvasRenderingContext2D, x: number, top: number, label: string, scale: number, fontSize: number, business: boolean, theme: Theme): void {
  ctx.font = `${business ? 600 : 500} ${Math.max(3, fontSize / scale)}px 'IBM Plex Mono', monospace`
  ctx.textAlign = 'center'
  ctx.textBaseline = 'top'
  const text = label.length > 26 ? `${label.slice(0, 25)}…` : label
  // A dark edge keeps a label readable where it crosses a face or a line.
  ctx.lineJoin = 'round'
  ctx.lineWidth = 3.2 / scale
  ctx.strokeStyle = theme('--graph-label-outline')
  ctx.strokeText(text, x, top)
  ctx.fillStyle = business ? theme('--graph-business-text') : theme('--graph-text')
  ctx.fillText(text, x, top)
}
