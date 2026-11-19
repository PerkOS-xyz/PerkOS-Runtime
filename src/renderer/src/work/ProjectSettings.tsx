import { boardStats, statLines } from '../../../shared/board-stats'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { REVIEW_LIMIT, REVIEW_LIMIT_MAX } from '../../../shared/review-limit'
import { DEFAULT_CHECK_MINUTES, MIN_CHECK_MINUTES, MAX_CHECK_MINUTES, DEFAULT_MERGE_MAX_DIFF, MAX_MERGE_MAX_DIFF, MAX_MERGE_MAX_LINES, MIN_MERGE_MAX_DIFF } from '../../../shared/review'
import { X } from 'lucide-react'
import type { Project, RouterSettings, Task } from '../../../shared/contract'
import { buildersFor } from '../../../shared/setup'
import type { Crew } from './crews'
import { chooseFolder, FolderPathField } from '../chat/FolderPath'
import { useOnDevice } from '../remote/device'

export function reviewMergeSummary(review: Project['review'], automatic: boolean, merger?: string): string {
  const reviewer = review === 'reviewer' ? 'the Reviewer agent reviews' : 'you review'
  const merge = merger === undefined ? 'you merge on GitHub' : automatic ? `${merger} merges on its own` : `${merger} asks you to merge`
  return `Agents work, ${reviewer}, ${merge}.`
}

type Save = (operation: () => Promise<unknown>) => Promise<void>

/** Feedback belongs to the control whose API call completed. */
function Setting({ label, hint, children }: { label: string; hint: string; children: (save: Save, id: string) => ReactNode }) {
  const id = useId()
  const [feedback, setFeedback] = useState<{ saved?: boolean; error?: string }>({})
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const revision = useRef(0)
  useEffect(() => () => { clearTimeout(timer.current); revision.current++ }, [])
  const save: Save = operation => {
    const attempt = ++revision.current
    clearTimeout(timer.current)
    setFeedback({})
    return Promise.resolve().then(operation).then(() => {
      if (attempt !== revision.current) return
      setFeedback({ saved: true })
      timer.current = setTimeout(() => setFeedback({}), 2200)
    }, failure => {
      if (attempt === revision.current) setFeedback({ error: failure instanceof Error ? failure.message : String(failure) })
    })
  }
  return <div className="project-setting">
    <label htmlFor={id}>{label}</label>
    <div className="project-setting-control">{children(save, id)}
      {feedback.saved && <span className="setting-saved" role="status">Saved</span>}
      <small id={`${id}-hint`}>{hint}</small>
      {feedback.error && <p className="error-line" role="alert">{feedback.error}</p>}
    </div>
  </div>
}

export function ProjectSettings({ project, crews, tasks = [], projectTasks = tasks, localId = '', linkedNodes = [], readOnly, onCloseCycle }: { project: Project; crews: Crew[]; /** The tasks of the cycle the board shows, for how it is going. */ tasks?: readonly Task[]; projectTasks?: readonly Task[]; localId?: string; linkedNodes?: readonly { id: string }[]; readOnly: boolean; onCloseCycle: () => void }) {
  const [auditMessage, setAuditMessage] = useState('')
  const [exporting, setExporting] = useState(false)
  const [typing, setTyping] = useState<string>()
  // A paired phone or browser sees the folder; it is chosen at a computer.
  const onDevice = useOnDevice()
  const access = project.access ?? 'ask'
  const candidates = crews.flatMap(crew => crew.agents.map(agent => ({ nodeId: crew.nodeId, agentId: agent.id, name: `${agent.name} on ${crew.short.split(' · ')[0]}` })))
  const merger = candidates.find(item => item.nodeId === project.merger?.nodeId && item.agentId === project.merger?.agentId)
  const mergerName = merger?.name ?? project.merger?.name?.split(' · ')[0]
  const routingHere = project.router?.nodeId === localId
  const unlinkedOwners = new Map<string, string>()
  if (routingHere) {
    const linkedIds = new Set(linkedNodes.map(node => node.id))
    for (const task of projectTasks) {
      const owner = task.ownerNode
      if (task.projectId === project.id && owner !== undefined && owner !== localId && !linkedIds.has(owner)) {
        unlinkedOwners.set(owner, task.ownerName ?? unlinkedOwners.get(owner) ?? owner)
      }
    }
  }
  const routing = project.router?.settings
  const builders = project.router === undefined ? [] : crews.map(crew => ({
    crew,
    choices: buildersFor(crew.agents, crew.orgId ?? project.orgId).candidates,
  }))
  const saveRouting = (save: Save, settings: RouterSettings) => save(() => window.perkos.projects.setRouter(project.id, { settings }))
  const paths = (project.mergeSensitivePaths ?? ['.github/**']).join('\n')
  const checkMinutes = project.checkMinutes ?? DEFAULT_CHECK_MINUTES
  const maxDiff = project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF
  const currentCycle = project.cycles?.find(cycle => cycle.id === project.currentCycleId)
  return <>
    {!onDevice && <section className="project-settings-section"><h2>Audit</h2>
      <button type="button" className="ghost" disabled={exporting} onClick={async () => {
        setExporting(true); setAuditMessage('')
        try { if (await window.perkos.projects.exportAudit(project.id)) setAuditMessage('Audit trail saved.') }
        catch (error) { setAuditMessage(error instanceof Error ? error.message : String(error)) }
        finally { setExporting(false) }
      }}>Export audit trail</button>
      {auditMessage && <p role="status">{auditMessage}</p>}
    </section>}
    <section className="project-settings-section"><h2>Workspace</h2>
      <Setting label="Folder" hint={onDevice ? 'Agents work in this folder on the computer. Choose it there.' : 'Agents work in this folder on this computer.'}>{(save, id) => typing !== undefined
        ? <FolderPathField example={typing} current={project.folder} onChoose={path => save(async () => { await window.perkos.projects.setFolderPath(project.id, path); setTyping(undefined) })} onCancel={() => setTyping(undefined)} />
        : <div className="folder-chip" id={id}>
          <code title={project.folder}>{project.folder ?? 'No folder selected'}</code>
          {!onDevice && <button type="button" className="folder-link" onClick={() => { void chooseFolder(async () => { await save(() => window.perkos.projects.pickFolder(project.id)) }, setTyping).catch(failure => save(() => Promise.reject(failure))) }}>{project.folder ? 'Change' : 'Choose'}</button>}
          {!onDevice && project.folder && <button type="button" className="folder-clear" aria-label="Stop working in this folder" onClick={() => save(() => window.perkos.projects.clearFolder(project.id))}><X size={13} /></button>}
        </div>}
      </Setting>
      {project.folder !== undefined && <Setting label="Access" hint={onDevice ? 'Ask first limits commands. Full access allows any command on the computer. Change it there.' : 'Ask first limits commands. Full access allows any command on this computer.'}>{(save, id) => <select id={id} aria-describedby={`${id}-hint`} value={access} disabled={onDevice} onChange={event => { const value = event.target.value as 'ask' | 'full'; save(() => window.perkos.projects.setAccess(project.id, value)) }}><option value="ask">Ask first</option><option value="full">Full access</option></select>}</Setting>}
      {project.folder !== undefined && access === 'ask' && <Setting label="Commands agents may run" hint="Each allowed command may run with any arguments on every project computer.">{save => <AllowedCommands project={project} onSave={save} readOnly={onDevice} />}</Setting>}
    </section>
    <section className="project-settings-section"><h2>Review and merge</h2>
      <Setting label="Review" hint="Choose who reviews completed tasks.">{(save, id) => <select id={id} aria-label="Who reviews tasks" value={project.review ?? 'person'} onChange={event => { const value = event.target.value as 'person' | 'reviewer'; save(() => window.perkos.projects.setReview(project.id, value)) }}><option value="person">Person</option><option value="reviewer">Reviewer agent</option></select>}</Setting>
      <Setting label="Who merges" hint="Choose an agent and computer, or merge yourself on GitHub.">{(save, id) => <select id={id} value={project.merger ? `${project.merger.nodeId}:${project.merger.agentId}` : ''} onChange={event => { const picked = candidates.find(item => `${item.nodeId}:${item.agentId}` === event.target.value); save(() => window.perkos.projects.setMerger(project.id, picked)) }}><option value="">You, on GitHub</option>{project.merger && !merger && <option value={`${project.merger.nodeId}:${project.merger.agentId}`}>{mergerName}</option>}{candidates.map(item => <option key={`${item.nodeId}:${item.agentId}`} value={`${item.nodeId}:${item.agentId}`}>{item.name}</option>)}</select>}</Setting>
      <Setting label="Who routes" hint="The routing computer looks at every computer's free builders. Choose the computer you control the others from.">{(save, id) => <>
        <select id={id} aria-describedby={`${id}-hint`} value={project.router === undefined ? 'nobody' : routingHere ? 'here' : 'elsewhere'} disabled={onDevice} onChange={event => {
          const value = event.target.value === 'here' ? true : null
          save(() => window.perkos.projects.setRouter(project.id, value))
        }}>
          <option value="nobody">Nobody</option>
          <option value="here">This computer</option>
          {project.router && !routingHere && <option value="elsewhere" disabled>{project.router.name}</option>}
        </select>
        {Array.from(unlinkedOwners, ([owner, name]) => <p key={owner}>{name} is not linked to this computer, so its tasks are not routed.</p>)}
      </>}</Setting>
      {project.router && <Setting label="Move tasks" hint="Off: the router only writes in the journal what it would move.">{(save, id) =>
        <input id={id} type="checkbox" role="switch" aria-describedby={`${id}-hint`} checked={project.router?.moves === true} disabled={onDevice} onChange={event => {
          const moves = event.target.checked
          save(() => window.perkos.projects.setRouter(project.id, { moves }))
        }} />
      }</Setting>}
      {project.router && <>
        <Setting label="Computers that take moved tasks" hint="Each computer can also turn off incoming tasks in its own Settings.">{(save, id) =>
          <div id={id} className="routing-choices" role="group" aria-label="Computers that take moved tasks" aria-describedby={id + '-hint'}>
            {crews.map(crew => <label key={crew.nodeId}>
              <input type="checkbox" checked={!routing?.excluded?.includes(crew.nodeId)} disabled={onDevice || readOnly} onChange={event => {
                const excluded = routing?.excluded ?? []
                const next = event.target.checked ? excluded.filter(node => node !== crew.nodeId) : [...excluded, crew.nodeId]
                void saveRouting(save, { excluded: next })
              }} /> {crew.short}
            </label>)}
          </div>
        }</Setting>
        <Setting label="Builders the router may use" hint="Choose which builders can receive work from the router.">{(save, id) =>
          <div id={id} className="routing-choices" role="group" aria-label="Builders the router may use" aria-describedby={id + '-hint'}>
            {builders.filter(({ choices }) => choices.length > 0).map(({ crew, choices }) => <div className="routing-choices" role="group" aria-label={crew.short} key={crew.nodeId}>
              <strong>{crew.short}</strong>
              {choices.map(builder => {
                const key = crew.nodeId + ':' + builder.id
                return <label key={key}>
                  <input type="checkbox" checked={routing?.builders?.includes(key) ?? true} disabled={onDevice || readOnly} onChange={event => {
                    const allowed = routing?.builders ?? builders.flatMap(({ crew, choices }) => choices.map(agent => crew.nodeId + ':' + agent.id))
                    const next = event.target.checked ? [...allowed, key] : allowed.filter(each => each !== key)
                    void saveRouting(save, { builders: next })
                  }} /> {builder.name}
                </label>
              })}
            </div>)}
          </div>
        }</Setting>
        <Setting label="The merging computer builds" hint="Choose when the router sends tasks to the merging computer.">{(save, id) =>
          <select id={id} aria-describedby={id + '-hint'} value={routing?.mergerBuilds ?? 'last'} disabled={onDevice || readOnly} onChange={event => {
            void saveRouting(save, { mergerBuilds: event.target.value as NonNullable<RouterSettings['mergerBuilds']> })
          }}>
            <option value="last">Only when no other computer can</option>
            <option value="never">Never</option>
            <option value="any">Like any other</option>
          </select>
        }</Setting>
      </>}
      <Setting label="After you approve" hint="Automatic merging still follows your merge limits.">{(save, id) => <select id={id} value={project.mergeAfterApproval ? 'auto' : 'ask'} onChange={event => { const automatic = event.target.value === 'auto'; save(() => window.perkos.projects.setMergeAfterApproval(project.id, automatic)) }}><option value="ask">Ask me to merge</option><option value="auto">Merge on its own</option></select>}</Setting>
      <p className="project-merge-summary">{reviewMergeSummary(project.review, project.mergeAfterApproval === true, mergerName)}</p>
      <Setting label="Stuck work" hint="Choose whether Sparky moves stuck work or asks you first.">{(save, id) => <select id={id} value={project.selfRepair === false ? 'ask' : 'sparky'} onChange={event => { const enabled = event.target.value === 'sparky'; save(() => window.perkos.projects.setSelfRepair(project.id, enabled)) }}><option value="sparky">Sparky moves it</option><option value="ask">Ask me</option></select>}</Setting>
      <details className="project-merge-limits"><summary>Merge limits</summary>
        <Setting label="Sensitive paths" hint="One glob per line. Matching changes require your attention.">{(save, id) => <textarea id={id} disabled={onDevice} key={paths} defaultValue={paths} rows={Math.max(1, paths.split('\n').length)} ref={element => { if (element && element.scrollHeight > 0) element.style.height = `${element.scrollHeight}px` }} onInput={event => { const element = event.currentTarget; element.rows = element.value.split('\n').length; element.style.height = 'auto'; element.style.height = `${element.scrollHeight}px` }} onBlur={event => { const value = event.target.value; if (value !== paths) save(() => window.perkos.projects.setMergePolicy(project.id, value.split('\n'), project.mergeMaxLines ?? 600)) }} />}</Setting>
        <Setting label="Maximum changed lines" hint="Lines added plus removed. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.">{(save, id) => <input id={id} type="number" min="0" max={MAX_MERGE_MAX_LINES} disabled={onDevice} key={project.mergeMaxLines} defaultValue={project.mergeMaxLines ?? 600} onBlur={event => { const value = Number(event.target.value); if (value !== (project.mergeMaxLines ?? 600)) save(() => window.perkos.projects.setMergePolicy(project.id, project.mergeSensitivePaths ?? ['.github/**'], value)) }} />}</Setting>
        <Setting label="Maximum diff size" hint="In characters. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.">{(save, id) =>
          <input id={id} aria-describedby={`${id}-hint`} type="number" min={MIN_MERGE_MAX_DIFF} max={MAX_MERGE_MAX_DIFF} step={1} key={maxDiff} defaultValue={maxDiff} disabled={onDevice} onBlur={event => {
            const value = Number(event.target.value)
            if (value !== maxDiff) save(() => window.perkos.projects.setMergePolicy(project.id, project.mergeSensitivePaths ?? ['.github/**'], project.mergeMaxLines ?? 600, value))
          }} />}
        </Setting>
        <Setting label="Longest time for one check" hint="In minutes. Merge checks that hit this limit retry when the computer is less busy.">{(save, id) =>
          <input id={id} aria-describedby={`${id}-hint`} type="number" min={MIN_CHECK_MINUTES} max={MAX_CHECK_MINUTES} step={1} key={checkMinutes} defaultValue={checkMinutes} disabled={onDevice} onBlur={event => {
            const value = Number(event.target.value)
            if (value !== checkMinutes) save(() => window.perkos.projects.setMergePolicy(project.id, project.mergeSensitivePaths ?? ['.github/**'], project.mergeMaxLines ?? 600, undefined, value))
          }} />}
        </Setting>
      </details>
    </section>
    <section className="project-settings-section"><h2>Board</h2>
      <Setting label="Move waiting tasks to free agents" hint="Move ready tasks when their assigned agent is busy.">{(save, id) => <input id={id} type="checkbox" checked={project.rebalanceWaiting !== false} onChange={event => { const enabled = event.target.checked; save(() => window.perkos.projects.setRebalanceWaiting(project.id, enabled)) }} />}</Setting>
      <Setting label="Review limit" hint="New tasks pause when this many tasks need review or twice as many await merge. 0 disables both limits.">{(save, id) => <input id={id} data-review-limit type="number" min="0" max={REVIEW_LIMIT_MAX} key={project.reviewLimit} defaultValue={project.reviewLimit ?? REVIEW_LIMIT} onBlur={event => { const value = Number(event.target.value); if (value !== (project.reviewLimit ?? REVIEW_LIMIT)) save(() => window.perkos.projects.setReviewLimit(project.id, value)) }} />}</Setting>
      <Setting label="Task code prefix" hint={`Cards show ${project.key ?? 'TASK'}-12`}>{(save, id) => <input id={id} key={project.key} defaultValue={project.key} maxLength={4} onBlur={event => { const value = event.target.value; if (value !== project.key) save(() => window.perkos.projects.update(project.id, { key: value })) }} />}</Setting>
      <Setting label="Cycles" hint="Closing archives this cycle and starts the next. You will confirm first.">{() => <div className="project-cycle"><span>Cycle {currentCycle?.number ?? 1}</span><button type="button" className="ghost setting-danger" disabled={readOnly} onClick={onCloseCycle}>Close cycle</button></div>}</Setting>
    </section>
    <section className="project-settings-section project-stats" aria-labelledby="project-stats-title"><h2 id="project-stats-title">How this cycle is going</h2>
      <ul>{statLines(boardStats(tasks)).map(line => <li key={line}>{line}</li>)}</ul>
    </section>
  </>
}
/**
 * The commands the person also lets the project's agents run in Ask first,
 * on every computer of the project: each one with any arguments.
 */
function AllowedCommands({ project, onSave, readOnly = false }: { project: Project; onSave: (operation: () => Promise<unknown>) => void; /** On a paired phone or browser: the commands show, and are changed at the computer. */ readOnly?: boolean }) {
  const allow = project.allow ?? []
  const [adding, setAdding] = useState<string | undefined>()
  const save = (commands: string[]): void => {
    onSave(async () => { await window.perkos.projects.setAllowed(project.id, commands); setAdding(undefined) })
  }
  return (
    <div className="allowed" role="group" aria-label="Also allowed in Ask first">
      {allow.map(command => (
        <span key={command} className="allowed-chip" title={`Agents may run ${command} with any arguments, without asking`}>
          <code>{command}</code>
          {!readOnly && <button type="button" aria-label={`Stop allowing ${command}`} onClick={() => save(allow.filter(each => each !== command))}><X size={11} aria-hidden="true" /></button>}
        </span>
      ))}
      {readOnly ? (allow.length === 0 ? <span className="source">None</span> : null) : adding === undefined
        ? <button type="button" className="folder-link allowed-add" onClick={() => setAdding('')} title="Let the agents run one more command in Ask first, such as npm run e2e">+ Allow a command</button>
        : (
          <form className="allowed-form" onSubmit={event => { event.preventDefault(); if (adding.trim() !== '') save([...allow, adding]) }}>
            <input autoFocus value={adding} placeholder="npm run e2e" aria-label="Command to allow" onChange={event => setAdding(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') setAdding(undefined) }} />
            <button type="submit" className="folder-link">Allow</button>
          </form>
        )}
    </div>
  )
}
