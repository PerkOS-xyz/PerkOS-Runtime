import { memo, useLayoutEffect, useRef, useState } from 'react'
import type { ComponentPropsWithoutRef, CSSProperties, RefObject } from 'react'
import {
  cellTitle, IDLE_AFTER_MS, idleSince, inProgressLabel, isIdle, reviewLabel, settledWord, WORD_AFTER_MS,
} from '../../../shared/column-progress'
import type { IdleTimes, MoveLog, ProgressCell, ProgressDot, ProgressGroup, reviewLine } from '../../../shared/column-progress'
import type { Task } from '../../../shared/contract'

type ReviewLine = ReturnType<typeof reviewLine>
type ReviewWord = 'place' | 'review' | 'merge'

export const ColumnCount = memo(function ColumnCount({ count }: { count: number }) {
  return <span className="board-count">{count}</span>
})

export function useProgressClock(scope: string, tasks: readonly Task[], groups: ProgressGroup[], review: ReviewLine) {
  const observed = useRef<{ scope: string; idle: IdleTimes; emptySeen: Map<string, number>; words: Map<ReviewWord, number>; held: boolean; holdSince?: number }>(undefined)
  const [, refresh] = useState(0)
  const now = Date.now()
  const before = observed.current?.scope === scope ? observed.current : undefined
  const idle = idleSince(before?.idle ?? new Map(), groups, tasks, now)
  const emptySeen = new Map<string, number>()
  const deadlines: number[] = []
  for (const [computer, since] of idle) {
    if (since == null) continue
    const seen = before?.emptySeen.get(computer) ?? now
    emptySeen.set(computer, seen)
    deadlines.push(Math.max(since + IDLE_AFTER_MS, seen + WORD_AFTER_MS))
  }
  const words = new Map<ReviewWord, number>()
  if (review.oneLeft) words.set('place', before?.words.get('place') ?? now)
  if (review.why !== undefined) words.set(review.why, before?.words.get(review.why) ?? now)
  for (const since of words.values()) deadlines.push(since + WORD_AFTER_MS)
  const next = Math.min(...deadlines.filter(at => at > now))

  const holdSince = review.held && before ? (before.held ? before.holdSince : now) : undefined
  useLayoutEffect(() => { observed.current = { scope, idle, emptySeen, words, held: review.held, holdSince } })
  useLayoutEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => refresh(value => value + 1), Math.max(0, next - Date.now()))
    return () => clearTimeout(timer)
  }, [next, scope])
  return { now, idle, emptySeen, words, holdSince }
}

type Mark = ProgressCell | ProgressDot | 'room' | 'room-bar' | 'divider' | 'stub'
type Track = { marks: Mark[]; group?: ProgressGroup }

const isCell = (mark: Mark): mark is ProgressCell => typeof mark !== 'string' && 'reason' in mark
const symbolWidth = (ch: number) => Math.max(ch, 10)
const labelMinimum = (group: ProgressGroup, ch: number, idle: boolean) =>
  Math.min(3, group.short.length) * ch + Number(group.short.length > 3) * symbolWidth(ch)
    + (Number(group.local) + Number(idle)) * (symbolWidth(ch) + ch)

function markWidth(mark: Mark, cell: number, divider: number) {
  if (mark === 'divider') return divider + 6
  if (mark === 'stub' || mark === 'room-bar') return 6
  if (typeof mark !== 'string' && !isCell(mark)) return 4
  return cell
}

function trackWidth({ marks }: Track, cell: number, gap: number, divider: number) {
  return marks.reduce((sum, mark) => sum + markWidth(mark, cell, divider), 0) + Math.max(0, marks.length - 1) * gap
}

function fitTracks(tracks: Track[], width: number, ch: number, divider: number, minimum: (group: ProgressGroup) => number) {
  const trackSize = (track: Track, cell: number, gap: number) =>
    Math.max(track.group ? minimum(track.group) : 0, trackWidth(track, cell, gap, divider))
  let hidden = 0
  const fits = (cell: number, gap: number) => tracks.reduce((total, track, index) => {
    return total + (index ? 7 : 0) + trackSize(track, cell, gap)
  }, 0) <= width

  function fitSize() {
    for (let cell = 6; cell >= 2; cell--) {
      const gap = cell > 4 ? 2 : 1
      if (fits(cell, gap)) return { cell, gap }
    }
  }

  let size = fitSize()
  if (!size) {
    for (const track of tracks) {
      const room = track.marks.indexOf('room')
      if (room !== -1) track.marks = track.marks.filter(mark => mark !== 'room').toSpliced(room, 0, 'room-bar')
    }
    if (fits(2, 1)) size = { cell: 2, gap: 1 }
  }
  let used = tracks.reduce((total, track, index) => total + (index ? 7 : 0) + trackSize(track, 2, 1), 0)
  let lastTrack = tracks.at(-1)
  let marksWidth = lastTrack ? trackWidth(lastTrack, 2, 1, divider) : 0
  while (!size && lastTrack) {
    const track = lastTrack
    const last = track.marks.findLastIndex(mark => mark !== 'divider' && mark !== 'room-bar')
    if (last === -1) break
    const mark = track.marks[last]!
    if (isCell(mark)) hidden++
    const label = track.group ? minimum(track.group) : 0
    used -= Math.max(label, marksWidth)
    marksWidth -= markWidth(mark, 2, divider) + Number(track.marks.length > 1)
    track.marks.splice(last, 1)
    if (track.group && !track.marks.length) {
      tracks.pop()
      if (tracks.length) used -= 7
      lastTrack = tracks.at(-1)
      marksWidth = lastTrack ? trackWidth(lastTrack, 2, 1, divider) : 0
    } else used += Math.max(label, marksWidth)
    const overflow = hidden ? (String(hidden).length + 1) * ch + 2 : 0
    if (used + overflow <= width) size = { cell: 2, gap: 1 }
  }
  return { tracks, hidden, ...(size ?? { cell: 2, gap: 1 }) }
}

type Props = {
  clock: ReturnType<typeof useProgressClock>
  log: MoveLog
  typicalMs?: number
  onPoint?: (taskId: string | undefined) => void
  trigger?: ComponentPropsWithoutRef<'button'> & { ref: RefObject<HTMLButtonElement | null> }
} & ({ column: 'In progress'; groups: ProgressGroup[] } | { column: 'Review'; review: ReviewLine })

export function ColumnProgress(props: Props) {
  const { column, clock, log, typicalMs, onPoint } = props
  const { now, idle, emptySeen, words } = clock
  const element = useRef<HTMLElement>(null)
  const ruler = useRef<HTMLSpanElement>(null)
  const [{ width, ch }, setSize] = useState({ width: Infinity, ch: 6 })
  useLayoutEffect(() => {
    const line = element.current!
    const measure = () => {
      const width = line.getBoundingClientRect().width
      const ch = ruler.current!.getBoundingClientRect().width / 10
      if (width && ch) setSize(previous => previous.width === width && previous.ch === ch ? previous : { width, ch })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(line)
    observer.observe(ruler.current!)
    return () => observer.disconnect()
  }, [])

  const review = props.column === 'Review' ? props.review : undefined
  const groups = props.column === 'In progress' ? props.groups : []
  const divider = review?.held ? 3 : review?.oneLeft ? 2 : 1
  const tracks: Track[] = review ? [{ marks: [
    ...review.review.slice(0, review.review.length - review.over.length),
    ...Array<Mark>(review.room).fill('room'),
    ...(review.limit > 0 ? ['divider' as const] : []),
    ...review.over, ...review.merge,
  ] }] : groups.map(group => ({
    group, marks: group.cells.length || group.dots.length ? [...group.cells, ...group.dots] : ['stub'],
  }))
  const idleWord = (group: ProgressGroup) => isIdle(group, idle, now) && settledWord(emptySeen.get(group.nodeId), now)
  const hasName = (group: ProgressGroup) => group.cells.length > 0 || group.dots.length > 0 || group.offline || idleWord(group)
  const minimum = (group: ProgressGroup) => hasName(group) ? labelMinimum(group, ch, idleWord(group)) : 0
  const fitted = fitTracks(tracks, width, ch, divider, minimum)
  const moves = log.counts(now)
  const hasCards = review ? review.review.length + review.merge.length > 0 : groups.some(group => group.cells.length > 0)
  const still = hasCards && log.still(column, now, typicalMs)
  const moveText = still ? `◷ ${log.minutesStill(column, now)}m / STILL` : column === 'In progress'
    ? `→${moves.toReview.moves} / 1 H` : `✓${moves.done.moves} ↩${moves.back.moves}`
  const [caption, merge] = review?.caption.split(' · ') ?? []
  const held = review?.why && settledWord(words.get(review.why), now)
  const roomWord = held && review?.why === 'review' ? ' ◷ held' : settledWord(words.get('place'), now) ? ' · 1 place left' : ''
  const mergeWord = held && review?.why === 'merge' ? ' ◷ held' : ''
  const mergeCaption = merge ? ` · ${merge}${mergeWord}` : ''
  // Symbols may fall back to a wider font than the mono text.
  const textWidth = (text: string) => Array.from(text).reduce((size, char) =>
    size + (/[◷✓↩→◆◌]/.test(char) ? symbolWidth(ch) : ch), 0)
  const captionGap = width < 150 ? 2 : 6
  const available = width - captionGap
  const captionWidth = textWidth((caption ?? '') + roomWord)
  const moveWidth = textWidth(moveText)
  const showMerge = !!merge && (mergeWord !== '' || captionWidth + textWidth(mergeCaption) + moveWidth <= available)
  const trackWidths = fitted.tracks.map(track =>
    Math.max(track.group ? minimum(track.group) : 0, trackWidth(track, fitted.cell, fitted.gap, divider)))
  const lastName = fitted.tracks.findLastIndex(track => track.group !== undefined && hasName(track.group))
  const namesWidth = lastName < 0 ? 0 : trackWidths.slice(0, lastName).reduce((sum, size) => sum + size + 7, 0)
    + minimum(fitted.tracks[lastName]!.group!)
  const showMoves = (review ? captionWidth + (showMerge ? textWidth(mergeCaption) : 0) : namesWidth) + moveWidth <= available
  const labelEnd = width - (showMoves ? captionGap + moveWidth : 0)
  const extra = width - trackWidths.reduce((sum, size) => sum + size + 7, -7)
    - (fitted.hidden ? (String(fitted.hidden).length + 1) * ch + 2 : 0)
  let spare = Math.max(0, Math.min(extra, labelEnd - namesWidth))
  let start = 0
  const layout = fitted.tracks.map(({ group }, index) => {
    const natural = group && hasName(group) ? textWidth(`${group.local ? '◆ ' : ''}${idleWord(group) ? '◌ ' : ''}${group.short}`) : 0
    const base = trackWidths[index]!
    const added = Math.min(spare, Math.max(0, natural - base))
    const track = base + added
    const name = Math.min(track, labelEnd - start)
    spare -= added
    start += track + 7
    return { track, name }
  })
  const style = { '--progress-cell': `${fitted.cell}px`, '--progress-gap': `${fitted.gap}px`, '--progress-divider': `${divider}px` } as CSSProperties

  function drawMark(mark: Mark, index: number) {
    if (typeof mark === 'string') return <span key={`spacer:${index}`} className={`column-progress-${mark}`} />
    if (!isCell(mark)) return <span key={`dot:${mark.kind}:${mark.task.id}`} className="column-progress-dot" data-state={mark.state} />
    return <span key={`cell:${mark.task.id}`} className="column-progress-cell" data-state={mark.state}
      title={cellTitle(mark, now)} onPointerEnter={() => onPoint?.(mark.task.id)} onPointerLeave={() => onPoint?.(undefined)} />
  }

  const label = review ? reviewLabel(review) : inProgressLabel(groups, idle, now)
  const content = <>
    <span ref={ruler} className="column-progress-ruler" aria-hidden="true">0000000000</span>
    <span className="column-progress-tracks" data-review={!!review} aria-hidden="true">
      {fitted.tracks.map(({ group, marks }, index) => {
        const { track, name } = layout[index]!
        return <span className="column-progress-track" key={group?.nodeId ?? 'review'}
          data-computer={group?.nodeId} data-offline={group?.offline} style={group ? { width: track } : undefined}>
          <span className="column-progress-marks">{marks.map(drawMark)}</span>
          {group && hasName(group) &&
            <span className="column-progress-name" style={{ width: name }}
              data-idle={idleWord(group)} title={group.short}>
              {group.local && '◆ '}{idleWord(group) && '◌ '}{group.short}
            </span>}
        </span>
      })}
      {fitted.hidden > 0 && <span className="column-progress-more">+{fitted.hidden}</span>}
    </span>
    <span className="column-progress-bottom" aria-hidden="true">
      {review && <span className="column-progress-caption">
        <span>{caption}</span><span data-warn={!!roomWord}>{roomWord}</span>
        {showMerge && <span data-warn={!!mergeWord}>{mergeCaption}</span>}
      </span>}
      {showMoves && <span className="column-progress-moves" data-warn={still}>
        {column === 'Review' && !still
          ? <>✓{moves.done.moves} <span data-back={moves.back.moves > moves.done.moves}>↩{moves.back.moves}</span></>
          : moveText}
      </span>}
    </span>
  </>
  const track = { className: 'column-progress', 'data-hold': review?.held || review?.oneLeft }
  const trigger = props.trigger
  return trigger
    ? <button {...trigger} {...track} ref={node => { element.current = node; trigger.ref.current = node }} type="button"
        style={{ ...style, ...trigger.style }} aria-label={label}>{content}</button>
    : <div {...track} ref={node => { element.current = node }} style={style} role="img" aria-label={label}>{content}</div>
}
