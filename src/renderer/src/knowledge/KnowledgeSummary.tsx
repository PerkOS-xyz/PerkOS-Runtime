import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { KnowledgeNoteView } from '../../../shared/contract'
import sparkyHead from '../avatars/sparky-head.webp'
import { drawGraphDiamond, drawGraphFace, drawGraphLabel, drawGraphSquare, graphColor } from '../graphDrawing'
import { readTheme, useThemeRevision } from '../theme'
import type { BrainScope } from './BrainGraph'

const width = 320
const height = 152

function KnowledgePicture({ notes, projects }: { notes: KnowledgeNoteView[]; projects: BrainScope[] }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [face, setFace] = useState<HTMLImageElement>()
  const themeRevision = useThemeRevision()
  const pixels = window.devicePixelRatio || 1

  useEffect(() => {
    const image = new Image()
    image.onload = () => setFace(image)
    image.src = sparkyHead
    return () => { image.onload = null }
  }, [])

  useEffect(() => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    const theme = readTheme()
    ctx.setTransform(pixels, 0, 0, pixels, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.translate(width / 2, height / 2 - 6)

    const groups = [
      { hub: false, notes },
      ...projects.map(project => ({ hub: true, notes: project.notes })),
    ].filter(group => group.hub || group.notes.length > 0)
    const sector = Math.PI * 2 / Math.max(1, groups.length)
    const branches = groups.map((group, index) => {
      const angle = index * sector - Math.PI / 2
      const categories = [...new Set(group.notes.map(note => note.category))].sort()
      return {
        hub: group.hub,
        x: group.hub ? 82 * Math.cos(angle) : 0,
        y: group.hub ? 36 * Math.sin(angle) : 0,
        categories: categories.map((label, i) => {
          const spoke = angle + sector * ((i + 0.5) / categories.length - 0.5)
          return { label, x: 138 * Math.cos(spoke), y: 55 * Math.sin(spoke) }
        }),
      }
    })
    ctx.strokeStyle = theme('--line-ink-10')
    ctx.lineWidth = 0.7
    ctx.beginPath()
    for (const branch of branches) {
      if (branch.hub) {
        ctx.moveTo(0, 0)
        ctx.lineTo(branch.x, branch.y)
      }
      for (const category of branch.categories) {
        ctx.moveTo(branch.x, branch.y)
        ctx.lineTo(category.x, category.y)
      }
    }
    ctx.stroke()
    for (const branch of branches) {
      if (branch.hub) {
        ctx.save()
        drawGraphDiamond(ctx, branch.x, branch.y, 6, theme(graphColor.project))
        ctx.restore()
      }
      for (const { x, y, label } of branch.categories) {
        drawGraphSquare(ctx, x, y, 5, theme(graphColor.business), label, theme, false)
      }
    }
    drawGraphFace(ctx, 0, 0, 12, theme(graphColor.sparky), face, 36)
    drawGraphLabel(ctx, 0, 18, 'Sparky', 1, 10, false, theme)
  }, [face, notes, pixels, projects, themeRevision])

  return (
    <div className="brain kn-summary-picture" data-shown="true">
      <canvas ref={canvas} role="img" aria-label="Sparky, projects and categories"
        width={Math.round(width * pixels)} height={Math.round(height * pixels)} />
    </div>
  )
}

export function KnowledgeSummary({ notes, projects, onNote, formatUpdated, scopeChip, noteChip }: {
  notes: KnowledgeNoteView[]
  projects: BrainScope[]
  onNote: (note: KnowledgeNoteView) => void
  formatUpdated: (updatedAt: number) => string
  scopeChip: (scope: BrainScope['scope']) => ReactNode
  noteChip: (note: KnowledgeNoteView) => ReactNode
}) {
  const recent = [...notes, ...projects.flatMap(project => project.notes)]
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3)
  const top = [...projects].sort((a, b) =>
    b.notes.length - a.notes.length || a.scope.label.localeCompare(b.scope.label)
  ).slice(0, 5)
  const max = top[0]?.notes.length || 1

  return (
    <div className="kn-summary">
      {recent[0] !== undefined && <p>Last updated {formatUpdated(recent[0].updatedAt)}</p>}
      <KnowledgePicture notes={notes} projects={projects} />
      {top.length > 0 && (
        <ol className="kn-summary-projects" aria-label="Top projects by note count">
          {top.map(({ scope, notes }) => (
            <li key={scope.id}>
              <span>{scope.label}</span>
              <span>{notes.length}</span>
              {scopeChip(scope)}
              <span className="kn-summary-bar" aria-hidden="true"
                style={{ '--note-share': `${notes.length / max * 100}%` } as CSSProperties} />
            </li>
          ))}
        </ol>
      )}
      {recent.length > 0 && (
        <ul className="kn-summary-notes" aria-label="Recently updated notes">
          {recent.map(note => (
            <li className="kn-privacy-row" key={JSON.stringify([note.scopeId, note.id])}>
              <button type="button" className="ghost" onClick={() => onNote(note)}>
                <span>{note.title}</span>
                <span className="kn-row-meta">{formatUpdated(note.updatedAt)}</span>
              </button>
              {noteChip(note)}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
