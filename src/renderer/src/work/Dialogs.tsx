import { buildStopRevision } from '../../../shared/build-stop'
import { BuildStopActions } from './BuildStopActions'
import { taskNoteRevision, type PendingTaskNote } from '../../../shared/task-note'
import { useMemo } from 'react'
import { ReviewMedia } from './ReviewMedia'
import { ReviewAgainActions } from './ReviewAgainActions'
import { KernelCloudTaskAction } from './KernelCloudTaskAction'
import { resolveBoardColumn, type BoardColumn } from '../../../shared/board-columns'
import { reviewPace, reviewRoundLine } from '../../../shared/board-pace'
import { beyondAnAgent } from '../../../shared/auto-run-check'
import { reviewReasonLabel } from '../../../shared/review-reasons'
import { identityLabel } from '../../../shared/model'
import { TaskHandoffs } from './TaskHandoffs'
import { buildAccessNotice } from '../../../shared/command-status'
import { agentAccessBlock } from '../../../shared/agent-access'
import { CheckAccess } from '../agents/CheckAccess'
import { canRetryMergeCard, canRetryOwnerMerge, formatMergeTurnWait, mergeFailureOutput, mergeTurnLine, ownerMergeLine } from '../../../shared/merges'
import { useMergeTurnClock } from './MergeApproval'
import { ManualMerge } from './ManualMerge'
import { diffRowLines } from '../../../shared/diff-lines'
import { FOLDER_DELIVERY_FILES, isDeliveryPath } from '../../../shared/folder-delivery'
import { TaskFiles, type FileJump } from './TaskFiles'
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CircleCheck, CircleMinus, CircleX, ExternalLink, GitCompareArrows, GitPullRequest, SquareTerminal, X } from 'lucide-react'
import type { Project, Task, TaskDiff, TaskConflict, TaskDraft, TaskPriority, TaskProof, TaskStatus, WorkState } from '../../../shared/contract'
import { reviewChecksRevision, reviewCheckState, type ReviewCheckState } from '../../../shared/review-criterion-evidence'
import { isShipping, pullNumber, screenshotsOf } from '../../../shared/proof'
import { folderDeliveryApprovalRevision, reviewDeliveryLabel, reviewDeliveryRevision, editedSinceReview, isPersonTaskNote, manualMergeLine, reviewAgainAt, reviewAgainRevision, taskReviewNotes, taskSummary } from '../../../shared/review'
import { BLOCKED_PROOF_NOTICE, isMergeTurnWaiting, MERGE_RUNNING, MERGE_TURN_WAITING, repairsToday } from '../../../shared/review-exits'
import { CLOSED_WITHOUT_MERGE, resolveTaskParents, waitingFor } from '../../../shared/tasks'
import { AgentOrb } from '../avatars/AgentOrb'
import { agentOf, type Crew, crewOf, ownerShort } from './crews'
import { TaskChip } from './TaskChip'
import { TaskChatKnowledge, TaskKnowledgeEvidence } from './TaskKnowledgeEvidence'
import { CodeView } from './CodeView'
import { FolderDeliveryCopy } from './FolderDeliveryCopy'
import { FolderCriterionEvidence } from './FolderCriterionEvidence'
import { ReviewCriterionEvidence } from './ReviewCriterionEvidence'
import { REVIEW_COMMENT_CHARS, reviewCommentRevision } from '../../../shared/review-comments'
import { reviewCriteria, reviewFeedbackLabel, type GitLineAnchor, type ReviewFeedbackAnchor } from '../../../shared/review-feedback'
import { TerminalPanel } from '../chat/TerminalPanel'
import { useOnDevice } from '../remote/device'

function ReviewEvidence({ taskId, reviewId }: { taskId: string; reviewId: string }) {
  const [open, setOpen] = useState(false)
  const [evidence, setEvidence] = useState<{ prompt: string; diff?: string }>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!open) return
    setEvidence(undefined)
    setError(undefined)
    let active = true
    window.perkos.tasks.reviewEvidence(taskId, reviewId).then(
      value => { if (active) setEvidence(value) },
      failure => { if (active) setError(reason(failure)) },
    )
    return () => { active = false }
  }, [open, taskId, reviewId])
  return (
    <details onToggle={event => {
      setOpen(event.currentTarget.open)
    }}>
      <summary>Review evidence</summary>
      {open && (error !== undefined ? <p role="alert">{error}</p> : evidence === undefined ? <p>Loading review evidence…</p> : (
        <>
          <h4>Prompt</h4>
          <pre className="work-text">{evidence.prompt}</pre>
          {evidence.diff !== undefined && <><h4>Diff</h4><pre className="work-text">{evidence.diff}</pre></>}
        </>
      ))}
    </details>
  )
}

export const STATUSES: readonly TaskStatus[] = ['Backlog', 'In progress', 'Review', 'Done']
export const PRIORITIES: readonly TaskPriority[] = ['High', 'Medium', 'Low']

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** The shared frame: a scrim that closes on a click outside or Escape. */
function Frame({ title, onClose, children }: { title: ReactNode; onClose: () => void; children: ReactNode }) {
  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="work-dialog-title">
        <h2 id="work-dialog-title">{title}</h2>
        {children}
      </div>
    </div>
  )
}

/** A delete button that asks once more before it acts. */
function DeleteButton({ label, onDelete }: { label: string; onDelete: () => void }) {
  const [sure, setSure] = useState(false)
  return (
    <button type="button" className={sure ? 'danger' : 'ghost'} onClick={() => (sure ? onDelete() : setSure(true))} onBlur={() => setSure(false)}>
      {sure ? `Yes, delete ${label}` : `Delete ${label}`}
    </button>
  )
}

/** Name a new business or rename one. */
export function BusinessDialog({ name, onSubmit, onClose }: { name?: string; onSubmit: (name: string) => Promise<unknown>; onClose: () => void }) {
  const [value, setValue] = useState(name ?? '')
  const [error, setError] = useState<string | undefined>()
  const save = (): void => {
    setError(undefined)
    onSubmit(value).then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  return (
    <Frame title={name === undefined ? 'New business' : `Rename ${name}`} onClose={onClose}>
      <p className="dialog-lead">A business has its own agents and projects. Sparky works for all of them.</p>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="business-name">Name</label>
          <input id="business-name" autoFocus value={value} maxLength={60} placeholder="Two-Table Cafe" onChange={event => setValue(event.target.value)} />
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={value.trim() === ''}>{name === undefined ? 'Create business' : 'Save'}</button>
        </div>
      </form>
    </Frame>
  )
}

/** Create or edit a project: a name and what it is for. */
export function ProjectDialog({ project, orgId, onSaved, onClose }: { project?: Project; orgId: string; onSaved: (project: Project | undefined) => void; onClose: () => void }) {
  const [name, setName] = useState(project?.name ?? '')
  const [goal, setGoal] = useState(project?.goal ?? '')
  const [error, setError] = useState<string | undefined>()
  const save = (): void => {
    setError(undefined)
    const task = project === undefined ? window.perkos.projects.create({ orgId, name, goal }) : window.perkos.projects.update(project.id, { name, goal })
    task.then(onSaved, (failure: unknown) => setError(reason(failure)))
  }
  return (
    <Frame title={project === undefined ? 'New project' : `Edit ${project.name}`} onClose={onClose}>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
      <form onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="project-name">Name</label>
          <input id="project-name" autoFocus value={name} maxLength={120} placeholder="Launch day" onChange={event => setName(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="project-goal">Goal</label>
          <textarea id="project-goal" value={goal} maxLength={1000} placeholder="What should be true when this project is done?" onChange={event => setGoal(event.target.value)} />
        </div>
        <div className="dialog-actions">
          {project !== undefined && <DeleteButton label="project" onDelete={() => void window.perkos.projects.remove(project.id).then(() => onSaved(undefined), (failure: unknown) => setError(reason(failure)))} />}
          <span className="dialog-spacer" />
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={name.trim() === ''}>{project === undefined ? 'Create project' : 'Save'}</button>
        </div>
      </form>
    </Frame>
  )
}

/** Field names as the dialog labels them, for a change made on two computers. */
const FIELD_LABELS: Record<string, string> = {
  name: 'Task', prompt: 'What to do', status: 'Column', priority: 'Priority', agentId: 'Agent', ownerNode: 'Computer',
  result: 'The work', feedback: 'Your note', acceptance: 'Done when', deleted: 'Deleted',
}

/** Fetch only while the task dialog is open; failed loads keep readable metadata. */
export function ProofThumbnail({ taskId, image }: { taskId: string; image: NonNullable<TaskProof['image']> }) {
  const [src, setSrc] = useState<string>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    setSrc(undefined)
    setFailed(false)
    void window.perkos.proof.image(taskId, image.id).then(data => {
      if (active) setSrc(`data:image/png;base64,${data}`)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [taskId, image.id])
  return <div className="proof-shot">
    {src && !failed && <a href={src} download={image.name}><img className="proof-thumbnail" src={src} alt={image.name} onError={() => setFailed(true)} />Download PNG</a>}
    <span>{image.name} · {image.width} × {image.height} px{failed ? ' · Preview unavailable' : ''}</span>
  </div>
}

/** The fields of a task: open to edit, or folded under "Edit the task" when the task is finished and is mostly read. */
function EditFields({ folded, children }: { folded: boolean; children: ReactNode }) {
  return folded ? <details className="task-edit"><summary>Edit the task</summary>{children}</details> : <>{children}</>
}

/** What the approving reviewer left for the person to look at after the merge: a report, never a question. */
export function LookAfterMerge({ taskId, look, proof }: { taskId: string; look: NonNullable<Task['lookAfterMerge']>; proof?: TaskProof[] | undefined }) {
  const shots = screenshotsOf(proof)
  return (
    <section className="look-after-merge" aria-label="To look at after the merge">
      <h3>To look at after the merge</h3>
      <p className="look-after-merge-by">From {look.reviewer}</p>
      <pre className="work-text">{look.note}</pre>
      {shots.map(line => <ProofThumbnail key={line.image.id} taskId={taskId} image={line.image} />)}
    </section>
  )
}

const CHECK_STATE: Record<ReviewCheckState, string> = {
  historical: 'Earlier check · no verified receipt for this delivery',
  'other-tree': 'Check of a different tree',
  reused: 'Reused result · no execution receipt for this attempt',
  recorded: 'Recorded result · no execution receipt',
  peer: 'Check from a linked computer · no owner execution receipt',
  receipt: 'Receipt available · verification required',
  unverified: 'Receipt could not be verified for this delivery',
  verified: 'Verified for this attempt',
}

/** The checks run on a task's work and what shipping it did; a failed check shows what it printed. */
function ProofList({ taskId, proof, checks }: { taskId: string; proof: TaskProof[]; checks?: Array<ReviewCheckState | null> }) {
  const icon = { passed: CircleCheck, failed: CircleX, skipped: CircleMinus }
  return (
    <ul className="proof-list" aria-label="Checks of the work">
      {proof.map((line, index) => {
        const Icon = icon[line.status]
        const check = checks?.[index]
        const link = isShipping(line) && line.note?.startsWith('https://') === true ? line.note : undefined
        return (
          <li key={`${line.label}-${index}`} data-status={line.status}>
            <div className="proof-row">
              <Icon className="proof-icon" aria-label={line.status} />
              <span className="proof-label">{line.label}</span>
              {check && <small className="field-hint">{CHECK_STATE[check]}</small>}
              {line.captureToolFailure && <span title={line.captureToolFailure}>Could not capture (tool)</span>}
              {line.command !== undefined && <code className="proof-command">{line.command}</code>}
              {link !== undefined && <button type="button" className="ghost icon-label proof-link" onClick={() => void window.perkos.openExternal(link)}><ExternalLink aria-hidden="true" />Open on GitHub</button>}
            </div>
            {line.image && <ProofThumbnail key={line.image.id} taskId={taskId} image={line.image} />}
            {line.media && <ReviewMedia key={line.media.hash} taskId={taskId} media={line.media} />}
            {line.note !== undefined && link === undefined && (line.status === 'passed'
              ? <p className="proof-note">{line.note.split('\n').at(-1)}</p>
              : <pre className="proof-output">{line.note}</pre>)}
          </li>
        )
      })}
    </ul>
  )
}

/** What the task's branch changed, read from the computer that has its working copy when asked. */
export function TaskChanges({ taskId, working = false, editBlocked, conflictFiles, reviewRevision, onReviewLine, onReviewDiff, onCommentLine }: {
  taskId: string; working?: boolean; editBlocked?: string; conflictFiles?: string[]
  reviewRevision?: string; onReviewLine?: (anchor: GitLineAnchor) => void
  onCommentLine?: (anchor: GitLineAnchor) => void
  onReviewDiff?: (path: string, sha256: string, revision: string) => void
}) {
  const [allFiles, setAllFiles] = useState(false)
  const [diff, setDiff] = useState<TaskDiff | undefined>()
  const [selected, setSelected] = useState('')
  const [failed, setFailed] = useState<string | undefined>()
  const [loading, setLoading] = useState(false)
  const [versionIndex, setVersionIndex] = useState(0)
  const [jump, setJump] = useState<FileJump | undefined>()
  const [lineChoice, setLineChoice] = useState<{ path: string; patch: string; row: string }>()
  const show = (): void => {
    setVersionIndex(0)
    setFailed(undefined)
    setLoading(true)
    window.perkos.tasks.diff(taskId).then(value => {
      setDiff(value)
      const currentIndex = value.versions?.findIndex(item => item.name === 'Now in the folder') ?? -1
      const reviewIndex = reviewRevision === undefined ? -1 : value.versions?.findIndex(item => item.reviewPatch?.revision === reviewRevision) ?? -1
      const initialIndex = reviewIndex >= 0 ? reviewIndex
        : currentIndex >= 0 && (working || value.versions?.[0]?.reason === 'This version was not recorded.') ? currentIndex : 0
      setVersionIndex(initialIndex)
      const files = value.versions?.[initialIndex]?.files ?? value.files
      setSelected(previous => files.some(file => file.path === previous) ? previous : '')
    }, (failure: unknown) => setFailed('Reading the changes failed. ' + reason(failure))).finally(() => setLoading(false))
  }
  const version = diff?.versions?.[versionIndex]
  const resolved = new Set(conflictFiles)
  const files = (version?.files ?? diff?.files ?? []).toSorted((a, b) => Number(resolved.has(b.path)) - Number(resolved.has(a.path)))
  const file = files.find(each => each.path === selected) ?? files[0]
  // Only the task's folder as it is now has the full file: any other version, or a deleted file, has none to open.
  const isCurrent = version === undefined || version.name === 'Now in the folder'
  const canOpen = file !== undefined && isCurrent && file.state !== 'deleted'
  const rows = useMemo(() => file ? diffRowLines(file.diff) : [], [file])
  const reviewPatch = version?.reviewPatch?.revision === reviewRevision ? version?.reviewPatch : undefined
  const canReviewLine = reviewPatch !== undefined && (onReviewLine !== undefined || onCommentLine !== undefined)
  const row = lineChoice?.path === file?.path && lineChoice?.patch === reviewPatch?.id ? lineChoice?.row ?? '' : ''
  return <section className="task-changes" aria-label="Task changes">
    {!working && resolved.size > 0 && <section aria-label="Resolved after a conflict with main">
      <h3>Resolved after a conflict with main</h3>
      <ul>{[...resolved].map(path => <li key={path}>{path}</li>)}</ul>
    </section>}
    <button type="button" className="ghost" aria-pressed={!allFiles} onClick={() => setAllFiles(false)}>Changes</button>
    <button type="button" className="ghost" aria-pressed={allFiles} onClick={() => setAllFiles(true)}>All files</button>
    {allFiles ? <TaskFiles taskId={taskId} editBlocked={editBlocked} jump={jump} /> : <>
    <button type="button" className="ghost" disabled={loading} onClick={show}>{loading ? 'Reading…' : diff ? 'Refresh' : 'Show the changes'}</button>
    {working && <span className="field-hint">Work in progress</span>}
    {failed && <p role="alert" className="error-line">{failed}</p>}
    {diff && <>
      <header className="changes-context">
        <strong>{diff.computer.name}</strong> · {diff.agent?.name ?? 'No agent'} · Branch: {diff.branch ?? 'Unavailable'}
        <div>Base: {diff.base ?? 'Unavailable'} · HEAD: {diff.head ?? 'Unavailable'}</div>
        <div>Read: {new Date(diff.readAt).toLocaleString()} · {diff.uncommitted === undefined ? 'Working copy not read' : diff.uncommitted ? 'Uncommitted work' : 'All work committed'}</div>
        {diff.pr && <a href={diff.pr} onClick={event => { event.preventDefault(); void window.perkos.openExternal(diff.pr!) }}>Pull request</a>}
      </header>
      {diff.reviewedAndMerged && <p>What the reviewer saw and what was merged are {diff.reviewedAndMerged === 'same' ? 'the same' : 'different'}.</p>}
      {diff.versions && <label>Version <select value={versionIndex} onChange={event => { setVersionIndex(Number(event.target.value)); setSelected('') }}>
        {diff.versions.map((item, index) => <option key={item.name} value={index}>{item.name}</option>)}
      </select></label>}
      {version && <p className="field-hint">Compared with: {version.comparedWith}</p>}
      {diff.message && <p role="status">{diff.message}</p>}
      {version ? <p role="status">{version.reason ? version.name + ': ' + version.reason : version.files.length === 0 ? 'No file changed.' : ''}</p> : null}
      {files.length > 0 && <div className="changes-browser">
        <nav aria-label="Changed files">{files.map(each => <button type="button" key={each.path} aria-pressed={file?.path === each.path} onClick={() => setSelected(each.path)}>
          <span>{each.oldPath ? each.oldPath + ' → ' : ''}{each.path}</span><small>{each.state}</small>
        </button>)}</nav>
        {file && (file.diff === ''
          ? <pre className="git-diff task-diff" aria-label={'Changes to ' + file.path}>No textual diff available.</pre>
          : <div>
            <CodeView text={file.diff} path={file.path} diff label={'Changes to ' + file.path}
              onLineClick={canReviewLine ? clicked => {
                if (rows[clicked - 1]) setLineChoice({ path: file.path, patch: reviewPatch.id, row: String(clicked) })
              } : canOpen ? clicked => {
                const target = rows[clicked - 1]
                if (!target) return
                setJump({ path: file.path, line: target.line })
                setAllFiles(true)
              } : undefined} />
            {canReviewLine && <>
              <p className="field-hint">Click a diff line or enter its number to attach your feedback.</p>
              <label>Diff line <input type="number" min={1} max={rows.length} value={row} onChange={event =>
                setLineChoice({ path: file.path, patch: reviewPatch.id, row: event.target.value })} /></label>
              {onReviewLine && <button type="button" className="ghost" disabled={rows[Number(row) - 1] === undefined} onClick={() =>
                onReviewLine({ kind: 'git-line', path: file.path, row: Number(row), patch: reviewPatch.id })}>Request changes on this line</button>}
              {onCommentLine && <button type="button" className="ghost" disabled={rows[Number(row) - 1] === undefined} onClick={() =>
                onCommentLine({ kind: 'git-line', path: file.path, row: Number(row), patch: reviewPatch.id })}>Comment on this line</button>}
            </>}
            {reviewPatch !== undefined && onReviewDiff !== undefined && <button type="button" className="ghost"
              onClick={() => onReviewDiff(file.path, reviewPatch.id, reviewPatch.revision)}>Use this diff as evidence</button>}
            {!canReviewLine && <p className="field-hint">{canOpen ? 'Click an added, unchanged or removed line to open the file at that line.'
              : file.state === 'deleted' && isCurrent ? 'This file was deleted, so there is no file to open. The full file can be read only as it is now in the task’s folder.'
                : 'The full file can be read only as it is now in the task’s folder.'}</p>}
          </div>)}
      </div>}
    </>}
    </>}
  </section>
}

/** One choice of the agent picker: a computer and one of its agents. */
const pick = (nodeId: string, agentId: string): string => `${nodeId}|${agentId}`

/** A word under a task's text when it seems to ask an agent for what an agent cannot do, with what to ask for instead. */
export function AsksTooMuch({ text }: { text: string }) {
  const beyond = beyondAnAgent(text)
  if (beyond.length === 0) return null
  return <p className="field-hint field-warn" role="status">
    {beyond.map(each => <span key={each.what}>This seems to ask the agent for {each.what}. {each.instead}</span>)}
  </p>
}

/** Where the app's top bar ends, so the dialog opens below it. */
function useTopBarBottom(): number {
  const [bottom, setBottom] = useState(0)
  useLayoutEffect(() => {
    const read = (): void => setBottom(Math.max(0, Math.round(document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0)))
    read()
    window.addEventListener('resize', read)
    return () => window.removeEventListener('resize', read)
  }, [])
  return bottom
}

function useMergeProject(projectId: string | undefined): Project | undefined {
  const [project, setProject] = useState<Project>()
  useEffect(() => {
    if (projectId === undefined) return
    const api = window.perkos
    let active = true
    let receivedUpdate = false
    const load = (projects: Project[]) => setProject(projects.find(item => item.id === projectId))
    const off = api?.onEvent?.(event => {
      if (event.type !== 'projects') return
      receivedUpdate = true
      load(event.projects)
    })
    void api?.projects?.list?.().then(projects => {
      if (active && !receivedUpdate) load(projects)
    }, () => undefined)
    return () => { active = false; off?.() }
  }, [projectId])
  return project?.id === projectId ? project : undefined
}

function mergeProgressLine(task: Task, project: Project | undefined, tasks: Task[], automatic: boolean, now: number): string | undefined {
  const holder = tasks.reduce<Task | undefined>((current, candidate) => {
    const turn = candidate.mergeTurn
    if (candidate.projectId !== task.projectId || candidate.status !== 'Review' || candidate.dispatchState !== 'awaiting_merge'
      || !turn || turn.expiresAt <= now) return current
    return !current?.mergeTurn || turn.startedAt > current.mergeTurn.startedAt ? candidate : current
  }, undefined)
  if (holder?.id === task.id && holder.mergeTurn) {
    return `PerkOS is merging on ${holder.mergeTurn.computer}. This task holds the merge turn.`
  }
  const turn = mergeTurnLine(task)
  const card = task.mergeRequest
  const checksWait = [card?.reason, task.reviewNotice].find(notice => notice?.startsWith('Waiting for checks on '))
  const waiting = isMergeTurnWaiting(turn) ? turn
    : checksWait ?? (card?.state === 'ready' && automatic ? MERGE_TURN_WAITING : undefined)
  if (waiting !== undefined) {
    const live = formatMergeTurnWait(waiting, task.mergeTurnWait, now) ?? waiting
    const holderName = holder?.code ?? holder?.name
    const showCurrentHolder = holderName !== undefined && (live === waiting || task.mergeTurnWait?.holder !== holderName)
    const detail = showCurrentHolder ? live.replace(/ \((?:held by .+|holder unknown)\)\.$/, '.') : live
    const holding = showCurrentHolder ? ` ${holderName} holds the merge turn.` : ''
    return `PerkOS will merge this pull request. ${detail.replace(/\.?$/, '.')}${holding}`
  }
  if (turn !== undefined) return turn
  if (card?.state === 'merging' || MERGE_RUNNING.test(task.reviewNotice ?? '')) return 'PerkOS is merging this pull request.'
  return project && ownerMergeLine(project, task)
}

/**
 * Create or edit a task on a project's board, have its agent do it, and review
 * the work: approve it to Done, or send it back with a note. The agent can be
 * on this computer or on a linked one that works on the project; that
 * computer runs the task.
 */
export function TaskDialog({ task, tasks, projectId, status, crews, run, onOpen, onClose, sparky = true, reviewTypical, reviewRoundLimit, router, projectFolder, plainFolder = false, columns, initiallyShowTerminal = false }: {
  plainFolder?: boolean
  columns?: readonly BoardColumn[] | undefined
  projectFolder?: string | undefined
  initiallyShowTerminal?: boolean
  router?: Project['router']
  sparky?: boolean
  reviewTypical?: number
  reviewRoundLimit?: number | undefined
  onOpen?: (task: Task) => void
  task?: Task
  /** The project's board, for the tasks this one waits for. */
  tasks: Task[]
  projectId: string
  /** The column a new task starts in. */
  status?: TaskStatus
  /** The agents who can take it, by computer: the business's, and Sparky. This computer first. */
  crews: Crew[]
  /** The agent's run on this computer, while it works on this task or waits to. */
  run?: WorkState
  onClose: () => void
}) {
  const top = useTopBarBottom()
  const onDevice = useOnDevice()
  const [terminal, setTerminal] = useState(initiallyShowTerminal)
  const reviewedParts = task?.reviews?.findLast(review => review.parts !== undefined)?.parts
  const here = crews.find(crew => crew.local)
  const [note, setNote] = useState<{
    text: string; revision: string; label?: string; anchor?: ReviewFeedbackAnchor; criteria: ReturnType<typeof reviewCriteria>
    mode: 'send-back' | 'comment'
  }>()
  const [commentSaved, setCommentSaved] = useState(false)
  const openReviewNote = (delivery: Task, anchor?: ReviewFeedbackAnchor, mode: 'send-back' | 'comment' = 'send-back') => {
    const revision = mode === 'comment' ? reviewCommentRevision(delivery) : reviewDeliveryRevision(delivery)
    setCommentSaved(false)
    setNote(previous => ({
      mode, text: previous?.revision === revision && previous.mode === mode ? previous.text : '', revision, label: reviewDeliveryLabel(delivery),
      criteria: reviewCriteria(delivery.acceptance), anchor,
    }))
  }
  const [reviewDiff, setReviewDiff] = useState<{ path: string; sha256: string; revision: string }>()
  const [agentNote, setAgentNote] = useState('')
  const [name, setName] = useState(task?.name ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [deliveryDraft, setDeliveryDraft] = useState<string>()
  const routed = router?.moves === true
  const [awaitingPlacement] = useState(routed && task?.placement !== undefined)
  const [choice, setChoice] = useState(awaitingPlacement ? '' : task?.agentId !== undefined ? pick(task.ownerNode ?? here?.nodeId ?? '', task.agentId) : task?.ownerNode !== undefined ? pick(task.ownerNode, '') : '')
  const [parents, setParents] = useState<string[]>(task?.parents ?? [])
  const [removedOutsideWaits, setRemovedOutsideWaits] = useState<string[]>([])
  const [parentText, setParentText] = useState((task?.parents ?? []).map(id => tasks.find(each => each.id === id)?.code ?? '').filter(Boolean).join(', '))
  const [parentError, setParentError] = useState<string>()
  const [priority, setPriority] = useState<TaskPriority>(task?.priority ?? 'Medium')
  const [column, setColumn] = useState<TaskStatus>(task?.status ?? status ?? 'Backlog')
  const [error, setError] = useState<string | undefined>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const stage = task && resolveBoardColumn(task, columns)
  const columnLabel = columns?.find(entry => entry.id === (stage?.columnId ?? columns[0]?.id))?.label
  const planning = task?.planning
  const locked = columns !== undefined && task !== undefined && (task.status !== 'Backlog' || (stage?.kind === 'build' && planning?.state === 'accepted'))
  const [workflowBusy, setWorkflowBusy] = useState(false)
  const [ownerNode = '', agentId = ''] = choice === '' ? [] : choice.split('|')
  const chosen = { ownerNode, agentId }
  const agent = agentOf(crews, chosen)
  const builderAccess = buildAccessNotice(agent, projectId)
  const agentName = agent?.name ?? (task !== undefined && task.agentId === agentId && task.ownerNode === ownerNode ? task.agentName : undefined)
  const crew = crewOf(crews, chosen)
  const recheckBuilder = !onDevice && crew?.local === true && projectFolder !== undefined
    && (task === undefined || task.status === 'Backlog') && agent?.accessCheck?.projectId === projectId
    && agent.accessCheck.editFailure === 'not-observed' && builderAccess !== undefined
  // A computer without an agent: Sparky there picks one when the task starts.
  const sparkyPicks = ownerNode !== '' && agentId === ''
  const outsideWaitKey = (wait: NonNullable<Task['outsideWaits']>[number]) => JSON.stringify([wait.projectId, wait.taskId])
  const outsideWaits = (task?.outsideWaits ?? []).filter(wait => !removedOutsideWaits.includes(outsideWaitKey(wait)))
  const outsideWaitPatch = removedOutsideWaits.length === 0 ? {} : {
    outsideWaits: outsideWaits.map(wait => ({ projectId: wait.projectId, task: wait.taskId })),
  }
  const waits = waitingFor([{ id: '', name, status: column, parents, deletedParents: task?.deletedParents, outsideWaits }, ...tasks]).get('') ?? []
  const waitNames = waits.map(each => each.code ?? each.name).join(', ')
  // A run on a linked computer: its state comes with the board.
  const away = run === undefined && (task?.dispatchState === 'queued' || task?.dispatchState === 'working' || task?.dispatchState === 'after_update') ? task.dispatchState : undefined
  // Approved work with an open pull request.
  const merging = run === undefined && task?.dispatchState === 'awaiting_merge' && task.pr !== undefined ? task.pr : undefined
  const mergeProject = useMergeProject(merging === undefined ? undefined : projectId)
  const baseBlock = canRetryMergeCard(task?.mergeRequest) ? task?.mergeRequest : undefined
  const retryMerge = task && (canRetryOwnerMerge(task) ? task.id : baseBlock?.id)
  const [shipping, setShipping] = useState(false)
  const [checkingFresh, setCheckingFresh] = useState(false)
  const awayOn = task === undefined ? undefined : ownerShort(crews, task)
  const terminalAway = task?.ownerNode !== undefined && task.ownerNode !== here?.nodeId
  const exactLinkedStop = !onDevice && terminalAway && away === 'working' && task?.status === 'In progress' && !task.agentId?.startsWith('lending:')
    && task.reviewAttempt === undefined && task.planning?.state !== 'running' && task.cloudRunIntent === undefined
  const canRecoverStop = !onDevice && task !== undefined && window.perkos?.tasks?.pendingBuildStop !== undefined
  const proofTerminal = task?.reviewNotice?.startsWith(BLOCKED_PROOF_NOTICE) === true
  const latestPersonNote = task === undefined ? undefined : taskReviewNotes(task).find(isPersonTaskNote)
  const terminalFolder = task?.worktree ?? (proofTerminal && task?.branch === undefined ? projectFolder : undefined)
  const routerChoice = routed && choice === ''
  const offerDeliveryFiles = plainFolder && !onDevice && columns === undefined && (task === undefined || task.status === 'Backlog')
  const deliveryFiles = offerDeliveryFiles && deliveryDraft !== undefined
    ? [...new Set(deliveryDraft.split(/\r?\n/).map(path => path.trim()).filter(Boolean))] : undefined
  const deliveryProblem = deliveryFiles === undefined ? undefined
    : deliveryFiles.length > FOLDER_DELIVERY_FILES ? `Enter up to ${FOLDER_DELIVERY_FILES} files.`
    : !deliveryFiles.every(isDeliveryPath) ? 'Enter paths relative to the project folder.' : undefined
  const fields = columns ? { name, prompt, priority } : {
    name, prompt, priority, status: column,
    ...(deliveryFiles === undefined ? {} : { files: deliveryFiles }),
    ...(routerChoice && (task === undefined || awaitingPlacement) ? {} : { agentId }),
    ...(ownerNode === '' ? {} : { ownerNode }),
  }
  const commitParents = (): string[] | undefined => {
    try {
      const resolved = [
        ...resolveTaskParents(parentText, tasks.filter(each => each.projectId === projectId), task?.id),
        ...parents.filter(id => !tasks.some(each => each.id === id && each.projectId === projectId)),
      ]
      setParents(resolved)
      setParentError(undefined)
      return resolved
    } catch (failure) {
      setParentError(reason(failure))
      return undefined
    }
  }
  /** How a value of a field changed on two computers reads. */
  const show = (conflict: TaskConflict, value: unknown): string => {
    if (value === null || value === undefined || value === '') return 'Empty'
    if (conflict.field === 'agentId') return crews.flatMap(each => each.agents).find(each => each.id === value)?.name ?? 'Another agent'
    if (conflict.field === 'ownerNode') return crews.find(each => each.nodeId === value)?.short ?? 'Another computer'
    if (typeof value === 'boolean') return value ? 'Yes' : 'No'
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text.length > 140 ? `${text.slice(0, 140)}…` : text
  }
  const creationRequest = useRef<string | undefined>(undefined)
  const create = (draft: TaskDraft): Promise<Task> => {
    // getRandomValues is available even when the paired web client uses plain HTTP.
    creationRequest.current ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    return window.perkos.tasks.create(draft, creationRequest.current)
  }
  const save = (): void => {
    if (deliveryProblem !== undefined) return
    setError(undefined)
    const resolved = locked ? [] : commitParents()
    if (resolved === undefined) return
    const patch = locked ? { priority } : { ...fields, parents: resolved, ...outsideWaitPatch }
    const saving = task === undefined ? create({ projectId, ...fields, parents: resolved }) : window.perkos.tasks.update(task.id, patch)
    saving.then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  /** Save what the dialog shows, then hand the task to its agent. */
  const start = (): void => {
    if (deliveryProblem !== undefined) return
    setError(undefined)
    const resolved = commitParents()
    if (resolved === undefined) return
    const blocked = (waitingFor([{ id: '', name, status: column, parents: resolved, deletedParents: task?.deletedParents, outsideWaits }, ...tasks]).get('') ?? []).length > 0
    const startFields = { ...fields, parents: resolved, ...outsideWaitPatch, status: blocked ? 'Backlog' as const : column }
    const saving = task === undefined ? create({ projectId, ...startFields }) : window.perkos.tasks.update(task.id, startFields)
    saving.then(saved => blocked ? undefined : window.perkos.tasks.start(saved.id)).then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  const act = (action: Promise<unknown>): void => {
    setError(undefined)
    action.then(onClose, (failure: unknown) => setError(reason(failure)))
  }
  const workflowAction = async (action: () => Promise<unknown>, close = true) => {
    setWorkflowBusy(true)
    setError(undefined)
    try { await action(); if (close) onClose() }
    catch (failure) { setError(reason(failure)) }
    finally { setWorkflowBusy(false) }
  }
  const canRunStage = columns && task && !task.cloudRunIntent && !run && !away && !merging && waits.length === 0
    && (stage?.kind === 'build' || (stage?.kind === 'plan' && planning?.state !== 'running' && planning?.state !== 'split'))
  const runStage = () => {
    if (!task) return
    const resolved = locked ? undefined : commitParents()
    if (!locked && resolved === undefined) return
    void workflowAction(async () => {
      if (resolved !== undefined && (name !== task.name || prompt !== task.prompt
        || JSON.stringify(resolved) !== JSON.stringify(task.parents ?? []) || removedOutsideWaits.length > 0)) {
        await window.perkos.tasks.update(task.id, { name, prompt, parents: resolved, ...outsideWaitPatch })
      }
      await window.perkos.tasks.start(task.id)
    })
  }
  const agentNoteTask = task?.id
  const readAgentNote = onDevice ? undefined : window.perkos?.tasks?.pendingNoteExact
  const [agentNoteSlot, setAgentNoteSlot] = useState<{ taskId: string; draft?: PendingTaskNote; error?: string }>()
  const [agentNoteBusy, setAgentNoteBusy] = useState<string>()
  const loadedNote = agentNoteSlot?.taskId === agentNoteTask ? agentNoteSlot : undefined
  const pendingAgentNote = loadedNote?.draft
  const loadingNote = readAgentNote !== undefined && loadedNote === undefined
  const sendingNote = agentNoteBusy !== undefined && agentNoteBusy === agentNoteTask
  useEffect(() => {
    if (readAgentNote === undefined || agentNoteTask === undefined) return
    let open = true
    void readAgentNote(agentNoteTask).then(draft => {
      if (open) setAgentNoteSlot({ taskId: agentNoteTask, draft: draft ?? undefined })
    }, (failure: unknown) => {
      if (open) setAgentNoteSlot({ taskId: agentNoteTask, error: reason(failure) })
    })
    return () => { open = false }
  }, [agentNoteTask, readAgentNote])
  const changeAgentNote = async (action: () => Promise<unknown>): Promise<void> => {
    if (agentNoteTask === undefined || sendingNote) return
    setError(undefined)
    setAgentNoteBusy(agentNoteTask)
    try {
      await action()
      setAgentNoteSlot(previous => previous?.taskId === agentNoteTask ? { taskId: agentNoteTask } : previous)
      setAgentNote('')
    } catch (failure) { setError(reason(failure)) }
    finally { setAgentNoteBusy(previous => previous === agentNoteTask ? undefined : previous) }
  }
  const sendAgentNote = (restart = false): void => {
    if (task === undefined || sendingNote || loadingNote || loadedNote?.error !== undefined) return
    if (pendingAgentNote !== undefined && restart) return
    if (restart || onDevice || (pendingAgentNote === undefined && away !== 'working')) {
      void changeAgentNote(() => window.perkos.tasks.note(task.id, agentNote, restart))
      return
    }
    const revision = pendingAgentNote?.revision ?? taskNoteRevision(task)
    if (revision === undefined) {
      setError('Open the active run before sending a note.')
      return
    }
    const draft = pendingAgentNote ?? { note: agentNote.trim(), revision, requestId: crypto.randomUUID() }
    setAgentNoteSlot({ taskId: task.id, draft })
    void changeAgentNote(() => window.perkos.tasks.sendNoteExactDraft(task.id, draft.note, draft.revision, draft.requestId))
  }
  const inReview = task?.status === 'Review' && task.result !== undefined && run === undefined && away === undefined && merging === undefined
  const checkRevision = inReview && task?.proof?.some(line => line.command !== undefined) ? reviewChecksRevision(task) : undefined
  const checkProof = task?.proof
  const checkTaskId = task?.id
  const [ownerChecks, setOwnerChecks] = useState<{ revision: string; proof: TaskProof[]; checks: Array<ReviewCheckState | null> }>()
  useEffect(() => {
    const readChecks = window.perkos?.tasks?.reviewChecks
    if (checkTaskId === undefined || checkRevision === undefined || checkProof === undefined || readChecks === undefined) return
    let active = true
    void readChecks(checkTaskId, checkRevision).then(checks => {
      if (active && Array.isArray(checks) && checks.length === checkProof.length) setOwnerChecks({ revision: checkRevision, proof: checkProof, checks })
    }, () => {})
    return () => { active = false }
  }, [checkTaskId, checkRevision, checkProof])
  const checks = checkRevision === undefined || !task ? undefined
    : ownerChecks?.revision === checkRevision && ownerChecks.proof === checkProof ? ownerChecks.checks
      : checkProof?.map(line => reviewCheckState(task, line) ?? null)

  const supportDelivery = task?.supportDeliveries?.at(-1)
  const folderApproval = folderDeliveryApprovalRevision(task)
  const mergeReuse = task?.mergeRequest?.mergeCheckReuse || task?.mergeCheckReuse
  const freshChecks = async () => {
    if (!task) return
    setCheckingFresh(true)
    setError(undefined)
    try { await window.perkos.tasks.runFreshChecks(task.id) }
    catch (failure) { setError(reason(failure)) }
    finally { setCheckingFresh(false) }
  }
  const mergeOutput = task === undefined ? undefined : mergeFailureOutput(task)
  const today = repairsToday(tasks.filter(each => each.projectId === projectId), Date.now())
  const request = task?.mergeRequest
  const automatic = columns === undefined && mergeProject?.merger !== undefined && mergeProject.mergeAfterApproval === true
    && task?.approvalBy === 'person' && task.approvedHead === request?.head
  const manualNotice = merging === undefined || task === undefined ? undefined : manualMergeLine(task, sparky, today)
  const mergeNow = useMergeTurnClock(merging !== undefined && task?.mergeTurnWait !== undefined && isMergeTurnWaiting(mergeTurnLine(task)))
  const mergeProgress = merging === undefined || task === undefined || (request?.state === 'blocked' && manualNotice !== undefined)
    ? undefined : mergeProgressLine(task, mergeProject, tasks, automatic, mergeNow)
  const manualHandoff = mergeProgress === undefined && manualNotice?.startsWith('Needs a manual merge on GitHub:') === true
  const mergeStatus = mergeProgress ?? manualNotice ?? (request?.state === 'ready' ? 'This pull request is ready to merge from the board.'
    : request?.state === 'dismissed' ? 'The merge decision is postponed.'
    : request?.state === 'retry' ? request.reason || 'PerkOS will try the merge again.'
    : request?.state === 'blocked' ? request.reason || 'The merge is blocked.'
    : request?.state === 'merged' ? 'This pull request has merged.'
    : retryMerge ? task?.reviewNotice
    : mergeProject?.merger && task?.approvalBy === 'person' ? 'PerkOS is getting this pull request ready to merge.' : undefined)
  const needsGitHubMerge = mergeStatus === undefined && mergeProject !== undefined
  const summary = task === undefined || run !== undefined || away !== undefined ? undefined
    : taskSummary(task.completion?.kind === 'pull-request' ? { ...task, pr: task.completion.pr } : task, sparky, today)
  const pace = task?.status === 'Review' ? reviewPace(task, reviewTypical, Date.now(), reviewRoundLimit) : undefined
  const closedWithoutMerge = task?.completion?.kind === 'closed-without-merge'
  const summaryLine = closedWithoutMerge ? CLOSED_WITHOUT_MERGE
    : task?.completion?.kind === 'branch-in-main' ? 'Merged into main'
    : [mergeProgress === undefined ? summary?.line : undefined, pace].filter(Boolean).join(' · ')
  // While its pull request waits for the merge, changes go through Send back, with a note.
  const canApprove = !closedWithoutMerge && inReview && (columns === undefined || stage?.kind === 'approve')
  const canStart = !task?.cloudRunIntent && !closedWithoutMerge && !columns && run === undefined && away === undefined && merging === undefined && (agentName !== undefined || sparkyPicks) && crew?.offline !== true && column !== 'Done' && !inReview
  const heading = task === undefined ? 'New task' : task.code !== undefined ? `${task.code} · ${task.name}` : 'Edit task'
  const startLabel = waits.some(wait => wait.deleted || wait.completion?.kind === 'closed-without-merge')
    ? `${task === undefined ? 'Add' : 'Save'}, start when its waits are cleared`
    : waits.length > 0 ? `${task === undefined ? 'Add' : 'Save'}, start when ${waitNames} ${waits.length === 1 ? 'is' : 'are'} Done`
      : agentName === undefined ? 'Have Sparky pick and start' : task?.result === undefined ? `Have ${agentName} do it` : `Have ${agentName} redo it`
  const reviewAt = task === undefined ? undefined : reviewAgainAt(task)
  const [, setReviewClock] = useState(0)
  const offerReviewAgain = reviewAt !== undefined && Date.now() >= reviewAt
  useEffect(() => {
    if (reviewAt === undefined || offerReviewAgain) return
    const timer = window.setTimeout(() => setReviewClock(clock => clock + 1), Math.max(0, reviewAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [reviewAt, offerReviewAgain])
  const planningRunning = stage?.kind === 'plan' && planning?.state === 'running'
  const hasButton = canRunStage || planningRunning || (stage?.kind === 'plan' && planning?.state === 'split' && !onDevice) || (canApprove || merging !== undefined) && note === undefined
    || canStart || (!onDevice && task !== undefined && !terminalAway && terminalFolder !== undefined) || offerReviewAgain || (task?.pr !== undefined && merging === undefined) || run !== undefined || (away !== undefined && task !== undefined)
  const canRecoverReview = !onDevice && task !== undefined && window.perkos?.tasks?.pendingReviewAgain !== undefined
  const [hasPendingStop, setHasPendingStop] = useState(false)
  const emptyActions = !hasButton && !hasPendingStop && !task?.cloudRunIntent && note === undefined
    ? <p className="task-dialog-actions-empty">{!columns && agentName === undefined && !sparkyPicks && column !== 'Done' ? 'Choose an agent below to start this task.' : 'Nothing waits for you on this task.'}</p>
    : null
  return (
    <div className="scrim task-dialog-scrim" role="presentation" style={{ '--task-dialog-top': `${top}px` } as CSSProperties}
      onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}
      onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="task-dialog" role="dialog" aria-modal="true" aria-labelledby="work-dialog-title">

        <div className="task-dialog-header">
          <div className="task-dialog-title-block">
            <h2 id="work-dialog-title" title={heading}>{heading}</h2>
            {summaryLine && <p className="task-summary-line" data-review-pace={pace !== undefined} role="status" title={summaryLine}>{summaryLine}</p>}
          </div>
        </div>

        <form onSubmit={event => { event.preventDefault(); if (!confirmDelete) save() }}>
          {error !== undefined && <p className="error-line task-dialog-error" role="alert">{error}</p>}

          <div className="task-dialog-body">
            <section className="task-dialog-actions" aria-labelledby="task-actions-label" data-failed={summary?.failed === true ? 'true' : undefined}>
              <h3 id="task-actions-label">Actions</h3>
              {summary?.checks !== undefined && <p className="task-summary-checks">{summary.checks}</p>}
              {task?.observedRuntime?.effort && <p className="task-summary-line">Build reasoning effort: {task.observedRuntime.effort}</p>}
              {task?.attempt?.agentProfileVersion !== undefined && <p className="task-summary-line">Build agent profile v{task.attempt.agentProfileVersion}</p>}
              {summary?.missingCaptures !== undefined && <p className="task-summary-checks">{summary.missingCaptures}</p>}
              {canApprove && note === undefined && shipping && <p className="task-dialog-shipping">Committing, pushing and opening the pull request…</p>}
              {merging !== undefined && note === undefined && (manualHandoff && task !== undefined
                ? <ManualMerge task={task} sparky={sparky} today={today} />
                : <p className="task-dialog-shipping" role="status">{mergeStatus ?? (needsGitHubMerge
                  ? `PR #${pullNumber(merging)} waits for your merge.` : `PR #${pullNumber(merging)} is waiting to merge.`)}</p>)}
              {canApprove && note === undefined && (
                <button type="button" className="primary" disabled={shipping} onClick={() => {
                  if (columns || task!.worktree !== undefined) setShipping(true)
                  const approval = folderApproval !== undefined ? window.perkos.tasks.approveFolderDelivery(task!.id, folderApproval)
                    : window.perkos.tasks.approve(task!.id, supportDelivery?.revision)
                  act(approval.finally(() => setShipping(false)))
                }}>{supportDelivery || folderApproval !== undefined ? 'Accept delivery' : task!.worktree === undefined ? 'Approve' : 'Approve and open a pull request'}</button>
              )}
              {merging !== undefined && needsGitHubMerge && note === undefined && (
                <button type="button" className="primary" onClick={() => void window.perkos.openExternal(merging)}>Open on GitHub</button>
              )}
              {merging !== undefined && note === undefined && retryMerge && !onDevice && (
                <button type="button" className="ghost" onClick={() => act(window.perkos.tasks.mergeDecision(task!.id, retryMerge, true))}>Try the merge again</button>
              )}
              {planningRunning && task && <button type="button" className="ghost" onClick={() => act(window.perkos.tasks.stop(task.id))}>Stop planning</button>}
              {!onDevice && task && <KernelCloudTaskAction key={task.id} projectId={task.projectId} taskId={task.id} held={!!task.cloudRunIntent} />}
              {canRunStage && <button type="button" className="primary" disabled={workflowBusy || name.trim() === ''} onClick={runStage}>
                {stage?.kind === 'plan' ? planning?.state === 'failed' ? 'Retry planning' : planning?.state === 'clarification' ? 'Save and retry planning' : 'Start planning' : task.dispatchState === 'failed' ? 'Retry build' : 'Start build'}
              </button>}
              {stage?.kind === 'plan' && planning?.state === 'split' && !onDevice && task && (
                <button type="button" className="primary" disabled={workflowBusy} onClick={() => void workflowAction(
                  () => window.perkos.tasks.confirmSplit(task.id, planning.attemptId, planning.revision),
                )}>Confirm split</button>
              )}
              {canStart && <button type="button" className="primary" disabled={name.trim() === '' || deliveryProblem !== undefined} onClick={start}>{startLabel}</button>}
              {!onDevice && task !== undefined && !terminalAway && terminalFolder !== undefined && (
                <button type="button" className="ghost icon-label" aria-expanded={terminal} onClick={() => setTerminal(!terminal)}>
                  <SquareTerminal aria-hidden="true" />Terminal
                </button>
              )}
              {task !== undefined && editedSinceReview(task) && <span title="Edited after the review">Edited</span>}
              {!canRecoverReview && task !== undefined && offerReviewAgain && (
                <button type="button" className="ghost"
                  onClick={() => act(onDevice ? window.perkos.tasks.reviewAgain(task.id)
                    : reviewAgainRevision(task).then(revision => window.perkos.tasks.reviewAgainExact(task.id, revision)))}
                  title="Forget the last review and have it reviewed again, with three fresh rounds">Review again</button>
              )}
              {inReview && !onDevice && note === undefined && <button type="button" className="ghost" disabled={shipping} onClick={() => openReviewNote(task!, undefined, 'comment')}>Add review comment</button>}
              {inReview && note === undefined && <button type="button" className="ghost" disabled={shipping} onClick={() => openReviewNote(task!)}>Send back</button>}
              {merging !== undefined && note === undefined && <button type="button" className="ghost" onClick={() => openReviewNote(task!)}>Send back</button>}
              {task?.pr !== undefined && merging === undefined && (
                <button type="button" className="ghost icon-label" onClick={() => void window.perkos.openExternal(task.pr!)}>
                  <GitPullRequest aria-hidden="true" />Open PR #{pullNumber(task.pr)}
                </button>
              )}
              {run !== undefined && <button type="button" className="ghost" onClick={() => act(window.perkos.tasks.stop(run.taskId))}>Stop</button>}
              {canRecoverStop && task !== undefined && <BuildStopActions key={JSON.stringify(['stop', task.projectId, task.id, task.ownerNode, task.ownerCounter])}
                task={task} eligible={exactLinkedStop} onPending={setHasPendingStop} />}
              {away !== undefined && task !== undefined && !(canRecoverStop && exactLinkedStop) && <button type="button" className="ghost" onClick={() => {
                if (!exactLinkedStop) {
                  act(window.perkos.tasks.stop(task.id))
                  return
                }
                const revision = buildStopRevision(task)
                if (revision === undefined) { setError('Refresh the task to see which build is running.'); return }
                act(window.perkos.tasks.stopExactBuild(task.id, revision))
              }}>Stop</button>}
              {canRecoverReview && task !== undefined ? (
                <ReviewAgainActions key={JSON.stringify([task.projectId, task.id, task.ownerNode, task.ownerCounter])}
                  task={task} eligible={offerReviewAgain} empty={emptyActions} />
              ) : emptyActions}
            </section>
            <div className="task-dialog-main">
              {terminal && proofTerminal && task?.blockedProof?.filter(issue => issue.path === 'person').map(issue => (
                <p key={issue.command} className="task-summary-line"><code>{issue.command}</code><br />{issue.reason}</p>
              ))}
              {terminal && proofTerminal && onDevice && <p className="task-summary-line">Open the desktop app on the owning computer to run this command.</p>}
              {!onDevice && task !== undefined && (
                terminalAway
                  ? <p className="task-summary-line">Open this task’s terminal on {awayOn ?? 'its owning computer'}.</p>
                  : terminalFolder === undefined
                    ? <p className="task-summary-line">{task.branch === undefined ? 'This task has no working folder yet.' : 'This task no longer has a working folder.'}</p>
                    : terminal && <TerminalPanel key={terminalFolder} target={task.worktree === undefined ? { projectId } : { taskId: task.id }} place={terminalFolder}
                      note={run?.state === 'working' ? 'The agent is working in this folder too.' : undefined}
                      onClose={() => setTerminal(false)} />
              )}
              {stage?.kind !== 'legacy' && stage?.notice && <p className="field-hint" role="status">{stage.notice}</p>}
              {!onDevice && task && <TaskHandoffs key={`${task.id}:${task.attempt?.runId}:${task.ownerCounter}`} task={task} />}
              {columns && planning && <section className="field" aria-label="Planning">
                {planning.state === 'running' && <p role="status">Planning is in progress.</p>}
                {planning.state === 'accepted' && <>
                  <strong>Accepted brief</strong>
                  <p>{planning.brief.prompt}</p><p>{planning.brief.acceptance}</p>
                  <ul>{planning.brief.files.map(file => <li key={file}>{file}</li>)}</ul>
                </>}
                {planning.state === 'split' && <ol>{planning.slices.map((slice, index) => <li key={index}>
                  <strong>{slice.name}</strong><p>{slice.prompt}</p><p>{slice.acceptance}</p>
                  <ul>{slice.files.map(file => <li key={file}>{file}</li>)}</ul>
                </li>)}</ol>}
              </section>}
              {!onDevice && task?.attempt !== undefined && window.perkos.tasks.knowledgeEvidence !== undefined &&
                <TaskKnowledgeEvidence key={JSON.stringify([task.attempt.runId, task.ownerNode])} projectId={task.projectId} taskId={task.id}
                  reviewRevision={JSON.stringify(task.reviews?.map(({ id, firstLineMs, finishedAt }) => [id, firstLineMs, finishedAt]))} />}
              {!onDevice && task?.ownerNode !== undefined && task.ownerNode === here?.nodeId &&
                <TaskChatKnowledge key={JSON.stringify([task.id, task.ownerNode, task.ownerCounter])} taskId={task.id} />}
              <EditFields folded={task?.status === 'Done'}>
                <div className="field">
                  <label htmlFor="task-name">Task</label>
                  <input id="task-name" readOnly={locked} autoFocus value={locked ? task?.name : name} maxLength={120} placeholder="Write the opening-day menu" onChange={event => setName(event.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="task-prompt">What to do</label>
                  <textarea id="task-prompt" readOnly={locked} value={locked ? task?.prompt : prompt} maxLength={8000} placeholder="Details the agent needs: what good looks like, where to look, what to hand back." onChange={event => setPrompt(event.target.value)} />
                  <AsksTooMuch text={column === 'Done' ? '' : `${prompt}\n${task?.acceptance ?? ''}`} />
                </div>
                {offerDeliveryFiles && <div className="field">
                  <label htmlFor="task-delivery-files">Files to deliver</label>
                  <textarea id="task-delivery-files" rows={3} value={deliveryDraft ?? task?.files?.join('\n') ?? ''}
                    aria-invalid={deliveryProblem !== undefined} aria-describedby="task-delivery-files-hint"
                    onChange={event => setDeliveryDraft(event.target.value)} />
                  <span className={deliveryProblem ? 'error-line' : 'field-hint'} id="task-delivery-files-hint">
                    {deliveryProblem ?? 'Enter one project-relative path per line. Review records file size and checksum at hand-in.'}
                  </span>
                </div>}
              </EditFields>

              {run !== undefined && (
                <div className="work-box" data-live="true">
                  <div className="work-head">
                    {agent !== undefined && <AgentOrb name={agent.name} role={agent.role} {...(agent.avatar === undefined ? {} : { avatar: agent.avatar })} size={26} thinking={run.state === 'working'} />}
                    <span>{run.state === 'queued' ? `Waiting for ${agent?.name ?? 'the agent'} to finish another task.` : `${agent?.name ?? 'The agent'} is working on it.`}</span>
                  </div>
                  {run.text !== '' && <pre className="work-text">{run.text}</pre>}
                </div>
              )}
              {away !== undefined && task !== undefined && (
                <div className="work-box" data-live="true">
                  <div className="work-head">
                    {agentName !== undefined && <AgentOrb name={agentName} role={agent?.role ?? ''} {...(agent?.avatar === undefined ? {} : { avatar: agent.avatar })} size={26} thinking={away === 'working'} />}
                    <span>{away === 'after_update' ? 'Starts after the update' : away === 'queued' ? `Waiting for ${agentName ?? 'the agent'} on ${awayOn ?? 'its computer'}.` : `${agentName ?? 'The agent'} is working on it on ${awayOn ?? 'its computer'}.`}</span>
                  </div>
                </div>
              )}
              {task !== undefined && (run !== undefined || away !== undefined || task.status === 'In progress' || task.status === 'Review' || pendingAgentNote !== undefined) && (
                <section className="field task-agent-note">
                  <label htmlFor="task-agent-note">Note to the agent</label>
                  <textarea id="task-agent-note" rows={3} value={pendingAgentNote?.note ?? agentNote}
                    onChange={event => setAgentNote(event.target.value)} maxLength={4000} readOnly={pendingAgentNote !== undefined || sendingNote} />
                  {loadedNote?.error !== undefined && <p className="error-line" role="status">{loadedNote.error}</p>}
                  {pendingAgentNote !== undefined
                    ? <>
                      <p className="field-hint">This note may already be recorded on the other computer. Discarding clears the saved draft here.</p>
                      <div className="task-agent-note-actions">
                        <button type="button" className="ghost" disabled={sendingNote} onClick={() => sendAgentNote()}>Retry note</button>
                        <button type="button" className="ghost" disabled={sendingNote} onClick={() => {
                          void changeAgentNote(() => window.perkos.tasks.discardNoteExact(task.id, pendingAgentNote.requestId))
                        }}>Discard saved note</button>
                      </div>
                    </>
                    : <div className="task-agent-note-actions">
                      <button type="button" className="ghost" disabled={agentNote.trim() === '' || loadingNote || sendingNote || loadedNote?.error !== undefined} onClick={() => sendAgentNote()}>Send note</button>
                      <button type="button" className="ghost" disabled={agentNote.trim() === '' || loadingNote || sendingNote || loadedNote?.error !== undefined} onClick={() => sendAgentNote(true)}>Stop and restart with this note</button>
                    </div>}
                </section>
              )}
              {task?.notes?.filter(item => item.kind !== 'send-back').map(item => <div className="work-box" key={item.id}>
                <small>{item.author} · {new Date(item.at).toLocaleString()} · {item.state === 'recorded' ? 'Recorded on the task' : item.state === 'queued' ? 'Queued for the next run' : 'Delivered to the agent'}</small>
                <p>{item.text}</p>
              </div>)}
              {task?.conflicts !== undefined && (
                <div className="conflict-box" role="group" aria-labelledby="conflict-head">
                  <div className="conflict-head" id="conflict-head"><GitCompareArrows aria-hidden="true" />Changed on two computers at once. Keep one:</div>
                  {task.conflicts.map(conflict => (
                    <div key={conflict.id} className="conflict-row">
                      <span className="conflict-field">{FIELD_LABELS[conflict.field] ?? conflict.field}</span>
                      <button type="button" className="conflict-pick" data-shown="true" onClick={() => act(window.perkos.tasks.resolve(task.id, conflict.id, 'kept'))}>
                        <small>Shown now</small>{show(conflict, conflict.kept)}
                      </button>
                      <button type="button" className="conflict-pick" onClick={() => act(window.perkos.tasks.resolve(task.id, conflict.id, 'other'))}>
                        <small>The other</small>{show(conflict, conflict.other)}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {run === undefined && away === undefined && task?.result !== undefined && (
                <div className="work-box">
                  <div className="work-head"><span>{task.status === 'Done' && !task.reviewClosed && !closedWithoutMerge ? 'The work, approved' : `${agent?.name ?? 'The agent'}'s work`}</span></div>
                  {supportDelivery && <p className="field-hint">Delivery {supportDelivery.revision}</p>}
                  <pre className="work-text">{supportDelivery?.summary ?? task.result}</pre>
                  {task.supportDeliveries?.slice(0, -1).reverse().map(delivery => <details key={delivery.revision}>
                    <summary>Delivery {delivery.revision}</summary>
                    <pre className="work-text">{delivery.summary}</pre>
                  </details>)}
                  {task.folderDeliveries?.slice().reverse().map(delivery => <details className="delivery-files" key={delivery.runId}>
                    <summary>Declared files at hand-in · Attempt {delivery.attempt}</summary>
                    {delivery.files.length > 0 && <ul>
                      {delivery.files.map(file => <li key={file.path}>
                        <span>{file.path} · {file.size.toLocaleString()} bytes</span><br />
                        <small>SHA-256 <code>{file.sha256}</code></small>
                        {file.stored && <FolderDeliveryCopy taskId={task.id} runId={delivery.runId} file={file}
                          onRequestChanges={inReview && !shipping && task.attempt?.runId === delivery.runId ? () => openReviewNote(task, {
                            kind: 'file', runId: delivery.runId, attempt: delivery.attempt, path: file.path, sha256: file.sha256,
                          }) : undefined}
                          onComment={inReview && !onDevice && !shipping && task.attempt?.runId === delivery.runId ? () => openReviewNote(task, {
                            kind: 'file', runId: delivery.runId, attempt: delivery.attempt, path: file.path, sha256: file.sha256,
                          }, 'comment') : undefined} />}
                      </li>)}
                    </ul>}
                    <FolderCriterionEvidence task={task} delivery={delivery} editable={inReview && !onDevice && !shipping} />
                    {delivery.omitted > 0 && <p className="field-hint">{delivery.omitted} {delivery.omitted === 1 ? 'file could' : 'files could'} not be recorded.</p>}
                  </details>)}
                </div>
              )}

              {((task?.reviews?.length ?? 0) > 0 || latestPersonNote !== undefined) && (
                <section aria-label="Review rounds">
                  <h3>Review rounds</h3>
                  {latestPersonNote !== undefined && (
                    <div className="work-box">
                      <div className="work-head">Latest person note</div>
                      {latestPersonNote.reviewAnchor && <p className="field-hint">{reviewFeedbackLabel(latestPersonNote.reviewAnchor)}</p>}
                      <pre className="work-text">{latestPersonNote.text}</pre>
                    </div>
                  )}
                  {reviewedParts && (
                    <>
                      <p>Reviewed in {reviewedParts.length} parts</p>
                      <ol>
                        {reviewedParts.map((part, index) => (
                          <li key={index}>Part {index + 1} of {reviewedParts.length} · {part.files.join(', ')} · {part.state} · {Math.round(part.durationMs / 1000)}s · {part.reviewer} on {part.node}</li>
                        ))}
                      </ol>
                    </>
                  )}
                  {task?.reviews?.map((review, index) => {
                    const isLatest = index === (task.reviews?.length ?? 1) - 1
                    const headline = reviewRoundLine(review)
                    const date = new Date(review.finishedAt ?? review.startedAt ?? review.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
                    const reason = review.state === 'sent back' ? reviewReasonLabel(review.reasons?.[0]) : undefined
                    const heading = <>{headline}{review.state === 'sent back' && task.uncountedReviews?.includes(review.id) && <> · not counted</>}{reason !== undefined && <> <span className="option-tag">{reason}</span></>}</>
                    const body = (
                      <>
                        {review.part && <p>Part {review.part.index} of {review.part.total} · {review.part.files.join(', ')} · {review.state}{review.finishedAt !== undefined && review.startedAt !== undefined ? ` · ${Math.max(0, Math.round((review.finishedAt - review.startedAt) / 1000))}s` : ''}</p>}
                        {review.note !== '' && <pre className="work-text">{review.note}</pre>}
                        <ReviewEvidence taskId={task.id} reviewId={review.id} />
                        {(review.state === 'queued' || review.state === 'reviewing') && (
                          <button type="button" className="ghost" onClick={() => act(window.perkos.tasks.stop(task.id))}>Stop review</button>
                        )}
                      </>
                    )
                    return isLatest ? (
                      <div key={review.id} className="review-round">
                        <p title={`${identityLabel(review.observedRuntime)} · ${date}`}>{heading}</p>
                        {body}
                      </div>
                    ) : (
                      <details key={review.id} className="review-round-folded">
                        <summary title={`${identityLabel(review.observedRuntime)} · ${date}`}>{heading}</summary>
                        {body}
                      </details>
                    )
                  })}
                </section>
              )}

              {task !== undefined && ((task.reviewComments?.length ?? 0) > 0 || commentSaved) && <section aria-label="Review comments">
                <h3>Review comments</h3>
                {commentSaved && <p role="status">Review comment saved.</p>}
                {task.reviewComments?.toReversed().map(comment => <div className="work-box" key={comment.id}>
                  <div className="work-head" title={comment.author}>
                    {comment.delivery ?? (comment.revision === reviewCommentRevision(task) ? 'Current delivery' : 'Previous delivery')}
                    {' · '}{new Date(comment.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                  </div>
                  {comment.anchor && <p className="field-hint">{reviewFeedbackLabel(comment.anchor)}</p>}
                  <pre className="work-text">{comment.text}</pre>
                </div>)}
              </section>}

              {(inReview || merging !== undefined) && task !== undefined && note !== undefined && (
                <div className="field review-note">
                  <label htmlFor="review-note">{note.mode === 'comment' ? 'Review comment' : 'What should change?'}</label>
                  {note.label !== undefined && <p className="hint">{note.label}</p>}
                  {note.anchor !== undefined && note.anchor.kind !== 'criterion'
                    ? <p className="hint">{reviewFeedbackLabel(note.anchor)}</p> : note.criteria.length > 0 && (
                    <label>
                      {note.mode === 'comment' ? 'Attach comment to' : 'Apply feedback to'}
                      <select value={note.anchor?.kind === 'criterion' ? note.anchor.line : ''} onChange={event => setNote({
                        ...note, anchor: note.criteria.find(criterion => criterion.line === Number(event.target.value)),
                      })}>
                        <option value="">Entire delivery</option>
                        {note.criteria.map(criterion => <option key={criterion.line} value={criterion.line}>{criterion.text}</option>)}
                      </select>
                    </label>
                  )}
                  <textarea id="review-note" autoFocus value={note.text}
                    maxLength={note.mode === 'comment' ? REVIEW_COMMENT_CHARS : undefined}
                    placeholder={note.mode === 'send-back' ? 'Add prices, and make the descriptions shorter.' : undefined}
                    onChange={event => setNote({ ...note, text: event.target.value })} />
                  <div className="review-actions">
                    <button type="button" className="ghost" disabled={workflowBusy} onClick={() => setNote(undefined)}>Cancel</button>
                    {note.mode === 'comment'
                      ? <button type="button" className="primary" disabled={note.text.trim() === '' || workflowBusy}
                        onClick={() => void workflowAction(async () => {
                          await window.perkos.tasks.commentOnReview(task.id, note.text, note.revision, note.anchor)
                          setNote(undefined)
                          setCommentSaved(true)
                        }, false)}>Save comment</button>
                      : <button type="button" className="primary" disabled={note.text.trim() === '' || workflowBusy}
                        onClick={() => void workflowAction(() => note.anchor === undefined
                          ? window.perkos.tasks.sendBackReview(task.id, note.text, note.revision)
                          : window.perkos.tasks.sendBackReviewAnchor(task.id, note.text, note.revision, note.anchor))}>Send back to {agentName ?? 'the agent'}</button>}
                  </div>
                </div>
              )}

              {task?.lookAfterMerge !== undefined && <LookAfterMerge taskId={task.id} look={task.lookAfterMerge} proof={task.proof} />}
              {run === undefined && away === undefined && task?.proof !== undefined && <ProofList taskId={task.id} proof={task.proof} checks={checks} />}
              {mergeReuse && <ul className="proof-list" aria-label="Reused merge checks">
                {mergeReuse.split('\n').map((line, index) => <li key={index}>{line}</li>)}
              </ul>}
              {inReview && !onDevice && task?.worktree && task.dispatchState !== 'awaiting_merge' && !task.reviewAttempt && task.proof?.some(line => line.command) &&
                <button type="button" className="ghost" disabled={checkingFresh || shipping} onClick={() => void freshChecks()}>
                  {checkingFresh ? 'Running fresh checks…' : 'Run fresh checks'}
                </button>}
              {task !== undefined && supportDelivery === undefined && <TaskChanges key={task.id} taskId={task.id} conflictFiles={task.conflictFiles} working={run !== undefined || away !== undefined || task.status === 'In progress'}
                reviewRevision={inReview ? reviewDeliveryRevision(task) : undefined}
                onReviewLine={inReview && !shipping ? anchor => openReviewNote(task, anchor) : undefined}
                onReviewDiff={inReview && !onDevice && !shipping && reviewCriteria(task.acceptance).length > 0
                  ? (path, sha256, revision) => setReviewDiff({ path, sha256, revision }) : undefined}
                onCommentLine={inReview && !onDevice && !shipping ? anchor => openReviewNote(task, anchor, 'comment') : undefined}
                editBlocked={checkingFresh ? 'Wait for the fresh checks to finish.' : shipping ? 'This task is being approved.' : task.status === 'Done' ? 'This task is Done.'
                  : merging ? 'This task’s pull request is waiting to merge.'
                    : task.reviewAttempt ? 'This task is being reviewed.'
                      : run !== undefined || away !== undefined || ['queued', 'working', 'after_update'].includes(task.dispatchState ?? '') ? 'Work is in progress.' : undefined} />}
              {task !== undefined && <ReviewCriterionEvidence key={'criterion-evidence:' + task.id + (reviewDiff?.path ?? '') + (reviewDiff?.sha256 ?? '')}
                task={task} editable={inReview && !onDevice && !shipping} checks={checks}
                diff={reviewDiff?.revision === reviewDeliveryRevision(task) ? { kind: 'diff', path: reviewDiff.path, sha256: reviewDiff.sha256 } : undefined} />}
              {run === undefined && away === undefined && task?.error !== undefined && <p className="error-line" role="status">Last try: {task.error}</p>}
              {mergeOutput !== undefined && <details>
                <summary>Failed merge check output</summary>
                <pre className="proof-output">{mergeOutput}</pre>
              </details>}
              {task && merging === undefined && <ManualMerge task={task} sparky={sparky} today={today} />}
            </div>

            <div className="task-dialog-side">
              {!columns && <div className="field">
                <label htmlFor="task-agent">Agent</label>
                <div className="task-agent">
                  {agentName === undefined
                    ? <span className="task-agent-empty" aria-hidden="true">?</span>
                    : <AgentOrb name={agentName} role={agent?.role ?? ''} {...(agent?.avatar === undefined ? {} : { avatar: agent.avatar })} size={34} />}
                  <select id="task-agent" value={choice} aria-describedby={builderAccess === undefined ? undefined : 'task-agent-access'} onChange={event => setChoice(event.target.value)}>
                    <option value="">{routed ? 'Router decides' : 'Nobody yet'}</option>
                    {crews.length === 1
                      ? (
                        <>
                          <option value={pick(crews[0]?.nodeId ?? '', '')}>{routed ? `Picked on ${crews[0]?.short} when it starts` : 'Sparky picks'}</option>
                          {crews[0]?.agents.map(item => <option key={item.id} value={pick(crews[0]?.nodeId ?? '', item.id)}>{item.name}{item.role === '' ? '' : ` · ${item.role}`}</option>)}
                        </>
                      )
                      : crews.map(each => (
                        <optgroup key={each.nodeId} label={each.local ? 'This computer' : `${each.short}${each.offline ? ' (offline)' : ''}`}>
                          <option value={pick(each.nodeId, '')}>{routed ? `Picked on ${each.short} when it starts` : `Sparky picks${each.local ? '' : ` on ${each.short}`}`}</option>
                          {each.agents.map(item => <option key={item.id} value={pick(each.nodeId, item.id)}>{item.name}{item.role === '' ? '' : ` · ${item.role}`}</option>)}
                        </optgroup>
                      ))}
                    {task?.agentId === undefined && task?.ownerNode !== undefined && crew === undefined && choice === pick(task.ownerNode, '') && (
                      <option value={choice}>{routed ? `Picked on ${task.ownerName ?? task.ownerNode} when it starts` : `Sparky picks${task.ownerName === undefined ? '' : ` on ${task.ownerName}`}`}</option>
                    )}
                    {task?.agentId !== undefined && agent === undefined && choice === pick(task.ownerNode ?? '', task.agentId) && (
                      <option value={choice}>{task.agentName ?? 'An agent'}{task.ownerName === undefined ? '' : ` on ${task.ownerName}`}</option>
                    )}
                  </select>
                </div>
                {builderAccess !== undefined && <p id="task-agent-access" className="field-hint" role="status">{builderAccess}</p>}
                {recheckBuilder && agent && <CheckAccess key={`${projectId}:${agent.id}`} bot={agent} projectId={projectId} card
                  onChecked={result => {
                    if (agentAccessBlock(result) === undefined) setError(current => current === builderAccess ? undefined : current)
                  }} />}
                {task?.pin !== undefined && <p className="field-hint">
                  Pinned: this task stays{task.pin.agentId === undefined ? '' : ` with ${crews.find(each => each.nodeId === task.pin?.nodeId)?.agents.find(each => each.id === task.pin?.agentId)?.name ?? task.agentName ?? task.pin.agentId}`} on {crews.find(each => each.nodeId === task.pin?.nodeId)?.name ?? task.ownerName ?? task.pin.nodeId}.
                  {' '}<button type="button" onClick={() => { void window.perkos.tasks.update(task.id, { pin: false }).then(onClose, (failure: unknown) => setError(reason(failure))) }}>Unpin</button>
                </p>}
                {routerChoice && <p className="field-hint">The router gives it to a free agent when it is ready. Choose an agent to pin it to that agent.</p>}
                {sparkyPicks && !routed
                  ? <p className="field-hint">Sparky picks a free agent{crew === undefined || crew.local ? '' : ` on ${crew.short}`} when the task starts.</p>
                  : crew !== undefined && !crew.local && <p className="field-hint">{crew.short} runs this task with its own agent{crew.offline ? '; it is offline now' : ''}.</p>}
                {task?.route?.last && [...task.route.last].sort((a, b) => b.at - a.at).map(move =>
                  <p key={move.at} className="field-hint">Moved from {move.fromName} to {move.toName}{move.agentName === undefined ? '' : `, ${move.agentName}`}: {move.text}</p>
                )}
              </div>}

              {task !== undefined && ['Predecessors', 'Successors'].map(label => {
                const related = label === 'Predecessors' ? parents.flatMap(id => tasks.find(each => each.id === id) ?? []) : tasks.filter(each => each.parents?.includes(task.id))
                return related.length === 0 ? null : (
                  <div className="field" key={label}><strong>{label}</strong>
                    <div className="task-parents">{related.map(each => (
                      <TaskChip key={each.id} task={each} onOpen={() => onOpen?.(each)} />
                    ))}</div>
                  </div>
                )
              })}

              <div className="field">
                <label htmlFor="task-parents">Blocked by <span className="field-hint">(optional)</span></label>
                <input id="task-parents" readOnly={locked} value={parentText} placeholder="TASK-41, TASK-42" aria-invalid={parentError !== undefined} aria-describedby={parentError ? 'task-parents-error' : undefined}
                  onChange={event => setParentText(event.target.value)} onBlur={() => { if (!locked) commitParents() }}
                  onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); if (!locked) commitParents() } }} />
                {parentError && <p id="task-parents-error" className="error-line" role="alert">{parentError}</p>}
                <div className="task-parents">
                  {parents.map(id => {
                    const parent = tasks.find(each => each.id === id)
                    const remove = () => {
                      const rest = parents.filter(each => each !== id)
                      setParents(rest)
                      setParentText(rest.map(each => tasks.find(item => item.id === each)?.code).filter(Boolean).join(', '))
                      setParentError(undefined)
                    }
                    const deleted = task?.deletedParents?.find(each => each.id === id)
                    return parent === undefined
                      ? <span key={id}>{deleted?.code ?? deleted?.name ?? 'Missing task'} (unavailable) {!locked && <button type="button" className="ghost" onClick={remove}>Remove wait</button>}</span>
                      : <TaskChip key={id} task={parent} onOpen={() => onOpen?.(parent)} onRemove={locked ? undefined : remove} />
                  })}
                  {outsideWaits.map(wait => <span key={outsideWaitKey(wait)}>{wait.label}
                    {!locked && <button type="button" className="ghost" aria-label={`Remove wait for ${wait.label}`}
                      onClick={() => setRemovedOutsideWaits(current => [...current, outsideWaitKey(wait)])}>Remove wait</button>}
                  </span>)}
                </div>
              </div>

              <div className="field">
                <label id="task-priority-label">Priority</label>
                <div className="segmented" role="radiogroup" aria-labelledby="task-priority-label">
                  {PRIORITIES.map(item => (
                    <button key={item} type="button" role="radio" aria-checked={priority === item} data-priority={item} onClick={() => setPriority(item)}>{item}</button>
                  ))}
                </div>
              </div>

              <div className="field">
                <label htmlFor="task-status">Column</label>
                <select id="task-status" disabled={columns !== undefined} value={column} onChange={event => setColumn(event.target.value as TaskStatus)}>
                  {columns ? <option value={column}>{columnLabel}</option> : STATUSES.map(item => <option key={item} value={item}>{item}</option>)}
                </select>
              </div>

              {task?.splitFrom !== undefined && (
                <div className="field">
                  <strong>Part of {task.splitFrom.name}</strong>
                  <p style={{ whiteSpace: 'pre-wrap' }}>{task.splitFrom.prompt}</p>
                </div>
              )}
            </div>
          </div>

          {confirmDelete && task !== undefined
            ? <div className="task-dialog-footer" role="group" aria-labelledby="delete-task-question" style={{ flexWrap: 'wrap' }}>
              <p id="delete-task-question" style={{ flexBasis: '100%', margin: 0 }}>If other tasks wait for this one, what should happen to their waits? Keeping any wait keeps this task on the board.</p>
              <button type="button" className="ghost" disabled={deleting} onClick={() => setConfirmDelete(false)}>Cancel deletion</button>
              {([false, true] as const).map(free => <button key={String(free)} type="button" className="danger" disabled={deleting} onClick={() => {
                setDeleting(true)
                setError(undefined)
                void window.perkos.tasks.remove(task.id, free).then(onClose, (failure: unknown) => {
                  setDeleting(false)
                  setError(reason(failure))
                })
              }}>{free ? 'Free waits and delete' : 'Keep existing waits'}</button>)}
            </div>
            : <div className="task-dialog-footer">
              {task !== undefined && <button type="button" className="ghost" onClick={() => setConfirmDelete(true)}>Delete task</button>}
              <span className="dialog-spacer" />
              <button type="button" className="ghost" onClick={onClose}>Cancel</button>
              <button type="submit" className="primary" disabled={name.trim() === '' || deliveryProblem !== undefined}>{task === undefined ? 'Add task' : 'Save'}</button>
            </div>}
        </form>
      </div>
    </div>
  )
}
