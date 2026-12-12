import { RuntimeModelOptions } from '../RuntimeModelOptions'
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useRef, useState } from 'react'
import { Check, FolderOpen, TriangleAlert } from 'lucide-react'
import type { Bot, Org, Project, RuntimeStatus, Task } from '../../../shared/contract'
import { DESK_FIRST_TASK_LIMITS, POWER_WORDS, type DeskFirstTask, type SeatChoice, type WizardState, answersOf, firstProblem, firstTaskPreview, firstTaskSeat, newAgent, repositoryLines, reviewerSeated, seatCandidates, startState, stepProblem, summary, withLook } from '../../../shared/desk-wizard'
import { answerFor, type Desk, type DeskCard, type DeskLook, type DeskPickerCatalogue, type DeskQuestion, type DeskSeat } from '../../../shared/desks'
import { supportsReview } from '../../../shared/review'
import { AgentOrb } from '../avatars/AgentOrb'
import { chooseFolder } from '../chat/FolderPath'
import { ThemePreview } from '../ThemePreview'
import { useOnDevice } from '../remote/device'
import { BOARD_POLL_MS } from '../work/activity-store'
import { DeskUsage } from './DeskUsage'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** Where Tab can stop inside a dialog, in order. */
const stopsOf = (box: HTMLElement): HTMLElement[] => [...box.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')].filter(each => !each.hasAttribute('disabled'))

/**
 * What makes a dialog one: it takes the focus when it opens, Escape closes it, and Tab stays inside it.
 * @returns what to put on the dialog's own element.
 */
function useModal(onClose: () => void): { ref: (element: HTMLDivElement | null) => void; tabIndex: -1; onKeyDown: (event: ReactKeyboardEvent<HTMLDivElement>) => void } {
  const box = useRef<HTMLDivElement | null>(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    // The page behind keeps the focus otherwise, and its keys keep working under the dialog.
    if (box.current !== null && !box.current.contains(document.activeElement)) box.current.focus()
    const onKey = (event: KeyboardEvent): void => {
      // A key that belongs to writing a character, such as choosing one from a list, is not for the dialog.
      if (event.isComposing) return
      if (event.key === 'Escape') return close.current()
      // The focus can fall out of the dialog, for example when the button that held it goes: Tab brings it back in.
      if (event.key !== 'Tab' || box.current === null || box.current.contains(document.activeElement)) return
      event.preventDefault()
      const stops = stopsOf(box.current)
      ;(event.shiftKey ? stops.at(-1) : stops[0] ?? box.current)?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return {
    ref: element => { box.current = element },
    tabIndex: -1,
    onKeyDown: event => {
      if (event.key !== 'Tab' || box.current === null) return
      const stops = stopsOf(box.current)
      const first = stops[0]
      const last = stops.at(-1)
      if (first === undefined || last === undefined) return event.preventDefault()
      const at = document.activeElement
      if (event.shiftKey && (at === first || at === box.current)) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && at === last) { event.preventDefault(); first.focus() }
    },
  }
}

/** Daily token limits to choose from; zero means none. The same ones the agent dialog offers. */
const DAILY_LIMITS: ReadonlyArray<readonly [number, string]> = [[0, 'No limit'], [50_000, '50K tokens a day'], [200_000, '200K tokens a day'], [500_000, '500K tokens a day'], [1_000_000, '1M tokens a day'], [2_000_000, '2M tokens a day']]

const TIER: Readonly<Record<DeskCard['tier'], string>> = { public: 'Public', account: 'With your PerkOS account', member: 'PerkOS Cloud members' }

/**
 * Where a project starts: a desk, or a blank project as before. A desk is a template with a team and its own
 * questions; nothing is made until its last screen.
 */
const loadCatalogue = async (): Promise<DeskPickerCatalogue> => window.perkos.desks.picker()

export function DeskPicker({ onPick, onBlank, onClose, usageOrgId, getCatalogue = loadCatalogue }: {
  onPick: (deskId: string) => void; onBlank: () => void; onClose: () => void
  usageOrgId?: string
  getCatalogue?: () => Promise<DeskPickerCatalogue>
}) {
  const [catalogue, setCatalogue] = useState<DeskPickerCatalogue>()
  const [error, setError] = useState<string>()
  const [search, setSearch] = useState('')
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<string>()
  const onDevice = useOnDevice()
  const alive = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])
  const importFile = async () => {
    setImporting(true)
    setImportError(undefined)
    try {
      const id = await window.perkos.desks.importFile()
      if (alive.current && id !== undefined) onPick(id)
    } catch (failure) {
      if (alive.current) setImportError(reason(failure))
    } finally {
      if (alive.current) setImporting(false)
    }
  }
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const read = async (): Promise<void> => {
      try {
        const found = await getCatalogue()
        if (live) { setCatalogue(found); setError(undefined) }
      } catch (failure) {
        if (live) setError(reason(failure))
      } finally {
        if (live) timer = setTimeout(() => void read(), BOARD_POLL_MS)
      }
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [getCatalogue])
  const desks = catalogue?.desks ?? []
  const canSearch = desks.length > 6
  const query = canSearch ? search.toLowerCase() : ''
  const visibleDesks = desks
    .filter(desk => desk.name.toLowerCase().includes(query) || desk.description.toLowerCase().includes(query))
    .sort((a, b) => a.name.localeCompare(b.name))
  const modal = useModal(onClose)
  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dialog desk-picker" role="dialog" aria-modal="true" aria-labelledby="desk-picker-title" {...modal}>
        <h2 id="desk-picker-title">Start a project</h2>
        <p className="dialog-lead">A desk brings a team and asks what it needs to know. You answer, look it over, and then it is made.</p>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {catalogue?.offlineSince !== undefined && <p className="dialog-lead" role="status">Showing the desks from {new Date(catalogue.offlineSince).toLocaleDateString()}. Could not reach PerkOS just now.</p>}
        {canSearch && (
          <div className="field">
            <label htmlFor="desk-search">Search desks</label>
            <input id="desk-search" type="search" value={search} onChange={event => setSearch(event.target.value)} />
          </div>
        )}
        {canSearch && visibleDesks.length === 0 && <p className="dialog-lead" role="status">No desk matches. Try another word, or start a blank project.</p>}
        <ul className="desk-cards" aria-busy={catalogue === undefined && error === undefined}>
          {visibleDesks.map(desk => (
            <li key={desk.id}>
              <button type="button" className="desk-card" disabled={desk.unavailable !== undefined} onClick={() => onPick(desk.id)}>
                <span className="desk-card-head"><b>{desk.name}</b><small>{TIER[desk.tier]}</small></span>
                <span className="desk-card-text">{desk.description}</span>
                <span className="desk-card-foot">{desk.unavailable ?? `Starts with ${desk.seats === 1 ? '1 seat' : `${desk.seats} seats`} and Sparky`}</span>
              </button>
            </li>
          ))}
          <li>
            <button type="button" className="desk-card" data-plain="true" onClick={onBlank}>
              <span className="desk-card-head"><b>Blank project</b><small>Custom</small></span>
              <span className="desk-card-text">A name and a goal. You add the folder, the agents and the settings yourself.</span>
            </button>
          </li>
        </ul>
        {usageOrgId !== undefined && <DeskUsage key={usageOrgId} desks={desks} />}
        {importError !== undefined && <p className="error-line" role="alert">{importError}</p>}
        <div className="dialog-actions">
          {!onDevice && <button type="button" className="ghost" disabled={importing} onClick={() => void importFile()}>Import Desk file</button>}
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

/**
 * The wizard of one desk: its steps, then a last screen that says what will be made. Every answer lands only
 * where the desk's file allows, and the core checks them again before making anything.
 * @param seed - a name, goal and folder already talked through with Sparky.
 */
const loadDesk = (id: string): Promise<Desk> => window.perkos.desks.get(id)

export function DeskWizard({ deskId, getDesk = loadDesk, org, bots, runtimes, seed, onCreated, onStageConfirmation, onClose }: {
  deskId: string
  getDesk?: (id: string) => Promise<Desk>
  org: Org
  bots: Bot[]
  runtimes: RuntimeStatus[]
  seed?: { name?: string; goal?: string; folder?: string } | undefined
  onCreated: (project: Project, firstTask?: Task) => void
  onStageConfirmation?: () => void
  onClose: () => void
}) {
  const onDevice = useOnDevice()
  const [desk, setDesk] = useState<Desk | undefined>()
  const [state, setState] = useState<WizardState | undefined>()
  const [step, setStep] = useState(0)
  const [error, setError] = useState<string | undefined>()
  const [busy, setBusy] = useState(false)
  const [addFirstTask, setAddFirstTask] = useState(false)
  const [firstTask, setFirstTask] = useState<Omit<DeskFirstTask, 'requestId'>>({ name: '', prompt: '', acceptance: '' })
  const requestId = useRef<string | undefined>(undefined)
  const creating = useRef(false)
  const [folderPath, setFolderPath] = useState(seed?.folder ?? '')
  const [folderExample, setFolderExample] = useState<string | undefined>()
  const [looking, setLooking] = useState(false)
  const [typedName, setTypedName] = useState(seed?.name !== undefined && seed.name.trim() !== '')
  // Escape does not throw away a project that is being made.
  const modal = useModal(() => { if (!busy) onClose() })
  // Who reviews follows the reviewer's seat only until the person chooses it themselves.
  const reviewChosen = useRef<WizardState['power']['review'] | undefined>(undefined)
  // The last screen is there to be read: its button takes a press only a moment after it appears, so the second
  // press of a hurried double press on Next never makes the project.
  const [armed, setArmed] = useState(false)

  useEffect(() => {
    let live = true
    getDesk(deskId).then(async found => {
      if (!live) return
      setDesk(found)
      setState(startState(found, bots, runtimes, org.id, seed))
      if (!seed?.folder || !found.steps.some(item => item.questions.some(question => question.kind === 'folder'))) return
      setLooking(true)
      try {
        const look = await window.perkos.desks.look(seed.folder)
        if (live) took(found, look)
      } finally {
        if (live) setLooking(false)
      }
    }).catch((failure: unknown) => { if (live) setError(reason(failure)) })
    return () => { live = false }
    // Read once: the answers the person gives must not be replaced when the lists behind them refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deskId, getDesk])

  const last = desk === undefined ? 0 : desk.steps.length
  // A step's button goes when the step does, and the focus with it: each step starts with the focus back in the dialog.
  useEffect(() => {
    const box = document.querySelector<HTMLElement>('.desk-wizard')
    if (box !== null && !box.contains(document.activeElement)) box.focus()
  }, [step])
  useEffect(() => {
    setArmed(false)
    if (desk === undefined || step !== last) return
    const timer = window.setTimeout(() => setArmed(true), 600)
    return () => window.clearTimeout(timer)
  }, [desk, step, last])
  const problem = desk === undefined || state === undefined || step >= last ? undefined : stepProblem(desk, step, state, bots, org.id)
  const folderNeedsLookup = desk?.steps[step]?.questions.some(each => each.kind === 'folder') === true
    && folderPath !== (state?.look?.folder ?? '')
  const blocked = desk === undefined || state === undefined ? undefined : firstProblem(desk, state, bots, org.id)
  const offerTask = desk !== undefined && !onDevice && firstTaskSeat(desk, deskId) !== undefined
  const wantsFirstTask = offerTask && addFirstTask
  const confirmInChat = wantsFirstTask && onStageConfirmation !== undefined
  const preview = wantsFirstTask && state !== undefined ? firstTaskPreview(desk, state, bots, runtimes, deskId) : undefined
  const firstTaskProblem = !wantsFirstTask ? undefined : preview?.problem
    ?? (Object.values(firstTask).some(value => value.trim() === '') ? 'Enter the first task’s name, objective and acceptance criteria.' : undefined)
  const lines = useMemo(() => (desk === undefined || state === undefined ? undefined : summary(desk, state, bots, runtimes, org.name)), [desk, state, bots, runtimes, org.name])

  const took = (found: Desk, look: DeskLook | undefined): void => {
    if (look === undefined) return
    setFolderPath(look.folder)
    setState(current => (current === undefined ? current : withLook(found, current, look, typedName)))
  }
  const checkFolder = (read: () => Promise<void>): void => {
    if (looking) return
    setError(undefined)
    setLooking(true)
    void read().catch((failure: unknown) => setError(reason(failure))).finally(() => setLooking(false))
  }
  const pickFolder = (found: Desk, questionId: string): void => {
    checkFolder(() => chooseFolder(async () => { took(found, await window.perkos.desks.pickFolder()) }, example => {
      setFolderExample(example)
      document.getElementById('desk-' + questionId + '-path')?.focus()
    }))
  }
  const lookUpFolder = (found: Desk): void => {
    if (folderPath.trim() === '') return
    checkFolder(async () => { took(found, await window.perkos.desks.look(folderPath)) })
  }
  const create = (): void => {
    if (desk === undefined || state === undefined || blocked !== undefined || creating.current || !armed || firstTaskProblem) return
    if (wantsFirstTask) requestId.current ??= crypto.randomUUID()
    const id = wantsFirstTask ? requestId.current : undefined
    creating.current = true
    setBusy(true)
    setError(undefined)
    const input = { deskId, version: desk.version, orgId: org.id,
      ...(typeof desk.release === 'object' ? { release: desk.release } : {}), answers: answersOf(desk, state, !onDevice),
      ...(id === undefined ? {} : { firstTask: { ...firstTask, requestId: id } }),
    }
    const saving = confirmInChat ? window.perkos.home.stageDeskConfirmation(input).then(onStageConfirmation)
      : window.perkos.desks.create(input).then(made => made.firstTask === undefined ? onCreated(made.project) : onCreated(made.project, made.firstTask))
    void saving.catch((failure: unknown) => setError(reason(failure)))
      .finally(() => { creating.current = false; setBusy(false) })
  }
  const setValue = (id: string, value: string): void => setState(current => (current === undefined ? current : { ...current, values: { ...current.values, [id]: value } }))
  const setSeat = (id: string, choice: SeatChoice): void => setState(current => {
    if (current === undefined || desk === undefined) return current
    // A seat with nobody in it merges nothing: the choice goes back to the person.
    const power = current.power.merger === id && choice.kind === 'empty' ? { ...current.power, merger: '' } : current.power
    const next = { ...current, seats: { ...current.seats, [id]: choice }, power }
    if (reviewerSeated(desk, next) === reviewerSeated(desk, current)) return next
    // Nobody in the reviewer's seat means the person reviews. Someone in it means the agent does, unless the person already chose.
    return { ...next, power: { ...power, review: reviewerSeated(desk, next) ? reviewChosen.current ?? 'reviewer' : 'person' } }
  })
  const setPower = (patch: Partial<WizardState['power']>): void => {
    if (patch.review !== undefined) reviewChosen.current = patch.review
    setState(current => (current === undefined ? current : { ...current, power: { ...current.power, ...patch } }))
  }

  const question = (each: DeskQuestion) => {
    if (desk === undefined || state === undefined) return null
    if (each.kind === 'folder') {
      return (
        <div className="field" key={each.id}>
          <label htmlFor={`desk-${each.id}-path`}>{each.label}</label>
          <div className="desk-folder">
            <input id={`desk-${each.id}-path`} type="text" value={folderPath} placeholder={folderExample ?? 'Absolute folder path'} readOnly={looking}
              autoCapitalize="off" autoCorrect="off" spellCheck={false}
              onChange={event => { setFolderPath(event.target.value); setError(undefined) }}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); lookUpFolder(desk) }
              }} />
            <button type="button" className="ghost" disabled={looking || folderPath.trim() === ''} onClick={() => lookUpFolder(desk)}>{looking ? 'Looking…' : 'Use it'}</button>
            <button type="button" className="ghost" disabled={looking} onClick={() => pickFolder(desk, each.id)}><FolderOpen size={14} aria-hidden="true" />{state.look === undefined ? 'Choose folder' : 'Change'}</button>
          </div>
          {state.look !== undefined && <div className="desk-folder"><code title={state.look.folder}>{state.look.folder}</code></div>}
          {each.help !== undefined && <span className="field-hint">{each.help}</span>}
        </div>
      )
    }
    if (each.kind === 'detected') {
      if (state.look === undefined) return null
      const look = state.look
      return each.shows === 'repository'
        ? <ul className="desk-found" key={each.id} aria-label="What was found in the folder">
          {repositoryLines(look).map(line => <li key={line.text} data-tone={line.tone}>{line.tone === 'ok' ? <Check size={14} aria-hidden="true" /> : <TriangleAlert size={14} aria-hidden="true" />}{line.text}</li>)}
        </ul>
        : <div className="desk-commands" key={each.id}>
          <span className="desk-commands-title">What the repository asks to run</span>
          {look.setup === undefined && look.checks.length === 0
            ? <p className="field-hint">No setup command and no checks were found in this folder.</p>
            : <ul>
              {look.setup !== undefined && <li><code>{look.setup.command}</code><small>Setup, once for each task</small><em data-ask={look.setup.runsInAskFirst}>{look.setup.runsInAskFirst ? 'Runs with Ask first' : 'Needs Full access'}</em></li>}
              {look.checks.map(check => <li key={check.command}><code>{check.command}</code><small>Check, after each task</small><em data-ask={check.runsInAskFirst}>{check.runsInAskFirst ? 'Runs with Ask first' : 'Needs Full access'}</em></li>)}
            </ul>}
          <p className="field-hint">Found in this folder as it is now. Each task reads them again from its own copy of the repository.</p>
        </div>
    }
    if (each.kind === 'text' || each.kind === 'long-text') {
      const value = state.values[each.id] ?? ''
      const change = (text: string): void => { if (each.fills === 'project.name') setTypedName(true); setValue(each.id, text) }
      return (
        <div className="field" key={each.id}>
          <label htmlFor={`desk-${each.id}`}>{each.label}</label>
          {each.kind === 'text'
            ? <input id={`desk-${each.id}`} value={value} maxLength={each.fills === 'project.name' ? 120 : 1000} onChange={event => change(event.target.value)} />
            : <textarea id={`desk-${each.id}`} value={value} maxLength={1000} onChange={event => change(event.target.value)} />}
          {each.help !== undefined && <span className="field-hint">{each.help}</span>}
        </div>
      )
    }
    if (each.kind === 'seat') {
      const seat = desk.seats.find(item => item.id === each.seat)
      return seat === undefined ? null : <Seat key={each.id} seat={seat} choice={state.seats[seat.id] ?? { kind: 'empty' }} candidates={seatCandidates(seat, bots, org.id, state)} runtimes={runtimes} onChange={choice => setSeat(seat.id, choice)} />
    }
    return each.kind === 'power' ? <Power key={each.id} asks={each.asks} desk={desk} state={state} bots={bots} onDevice={onDevice} onChange={setPower} /> : null
  }

  return (
    <div className="scrim" role="presentation">
      <div className="dialog desk-wizard" role="dialog" aria-modal="true" aria-labelledby="desk-wizard-title" {...modal}>
        <h2 id="desk-wizard-title">{desk === undefined ? 'Opening the desk' : `${desk.name} desk`}</h2>
        {desk !== undefined && (
          <ol className="desk-steps" aria-label="Steps">
            {[...desk.steps.map(item => item.title), 'Look it over'].map((title, index) => <li key={title} data-state={index === step ? 'now' : index < step ? 'done' : 'next'}><span>{index + 1}</span>{title}</li>)}
          </ol>
        )}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        {desk !== undefined && state !== undefined && step < last && <div className="desk-step">{desk.steps[step]?.questions.map(question)}</div>}
        {desk !== undefined && state !== undefined && lines !== undefined && step === last && (
          <div className="desk-step desk-summary">
            <SummaryGroup title="The project" lines={lines.project} />
            <SummaryGroup title="The team" lines={lines.team} />
            <SummaryGroup title="What the team may do" lines={lines.reach} />
            {onDevice && <p className="field-hint">Who merges, merging after approval and stuck work are chosen at the computer itself. They stay as a new project has them.</p>}
            {lines.warnings.length > 0 && <ul className="desk-found" aria-label="Worth knowing">{lines.warnings.map(text => <li key={text} data-tone="warn"><TriangleAlert size={14} aria-hidden="true" />{text}</li>)}</ul>}
            {offerTask && <section className="desk-summary-group" aria-label="First task">
              <label>
                <input type="checkbox" checked={addFirstTask} disabled={busy || requestId.current !== undefined} onChange={event => {
                  setAddFirstTask(event.currentTarget.checked)
                  if (!firstTask.prompt) setFirstTask(current => ({
                    ...current, prompt: answerFor(desk, answersOf(desk, state, true), 'project.goal')
                      ?? seed?.goal?.trim().slice(0, DESK_FIRST_TASK_LIMITS.prompt) ?? '',
                  }))
                }} /> Add a first task
              </label>
              {wantsFirstTask && (
                <>
                  <div className="field"><label htmlFor="desk-first-task-name">Task name</label>
                    <input id="desk-first-task-name" value={firstTask.name} maxLength={DESK_FIRST_TASK_LIMITS.name} disabled={busy}
                      onChange={event => setFirstTask({ ...firstTask, name: event.currentTarget.value })} /></div>
                  <div className="field"><label htmlFor="desk-first-task-objective">Objective</label>
                    <textarea id="desk-first-task-objective" value={firstTask.prompt} maxLength={DESK_FIRST_TASK_LIMITS.prompt} disabled={busy}
                      onChange={event => setFirstTask({ ...firstTask, prompt: event.currentTarget.value })} /></div>
                  <div className="field"><label htmlFor="desk-first-task-acceptance">Acceptance criteria</label>
                    <textarea id="desk-first-task-acceptance" value={firstTask.acceptance} maxLength={DESK_FIRST_TASK_LIMITS.acceptance} disabled={busy}
                      onChange={event => setFirstTask({ ...firstTask, acceptance: event.currentTarget.value })} /></div>
                  {preview !== undefined && <SummaryGroup title="First task setup" lines={preview.lines} />}
                  {preview?.notice !== undefined && <p className="field-hint">{preview.notice}</p>}
                  {firstTaskProblem !== undefined && <p className="field-hint" role="status">{firstTaskProblem}</p>}
                </>
              )}
            </section>}
            <p className="desk-makes">{wantsFirstTask ? 'The first task waits in Backlog until you start it.' : lines.makes}</p>
            {blocked !== undefined && <p className="error-line" role="alert">{blocked.problem}</p>}
          </div>
        )}
        {desk?.theme !== undefined && (
          <section className="desk-theme" aria-label="Project theme preview">
            <p>Project theme · {desk.theme.name}</p>
            <ThemePreview theme={desk.theme} />
          </section>
        )}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <span className="dialog-spacer" />
          {problem !== undefined && <span className="desk-problem" role="status">{problem}</span>}
          {step > 0 && <button type="button" className="ghost" onClick={() => setStep(step - 1)} disabled={busy}>Back</button>}
          {step < last
            ? <button key="next" type="button" className="primary" disabled={desk === undefined || problem !== undefined || looking || folderNeedsLookup} onClick={() => setStep(step + 1)}>Next</button>
            : <button key="create" type="button" className="primary" disabled={busy || blocked !== undefined || !armed || firstTaskProblem !== undefined} onClick={create}>{confirmInChat ? busy ? 'Preparing…' : 'Review with Sparky' : busy ? 'Creating…' : wantsFirstTask ? 'Create project and task' : 'Create project'}</button>}
        </div>
      </div>
    </div>
  )
}

function SummaryGroup({ title, lines }: { title: string; lines: Array<{ label: string; value: string; more?: boolean }> }) {
  return (
    <section className="desk-summary-group">
      <h3>{title}</h3>
      <dl>{lines.map(line => <div key={line.label} data-more={line.more === true}><dt>{line.label}</dt><dd>{line.value}{line.more === true && <small>Your choice</small>}</dd></div>)}</dl>
    </section>
  )
}

/** One seat of the team: an agent that is already here, a new one, or nobody when the seat allows it. */
function Seat({ seat, choice, candidates, runtimes, onChange }: { seat: DeskSeat; choice: SeatChoice; candidates: Bot[]; runtimes: RuntimeStatus[]; onChange: (choice: SeatChoice) => void }) {
  const reviewer = seat.role.trim().toLowerCase() === 'reviewer'
  const able = runtimes.filter(runtime => !reviewer || supportsReview(runtime.id))
  const runtime = choice.kind === 'new' ? runtimes.find(item => item.id === choice.runtime) : undefined
  const picked = choice.kind === 'agent' ? candidates.find(bot => bot.id === choice.agentId) : undefined
  const value = choice.kind === 'agent' ? `agent:${choice.agentId}` : choice.kind
  const pick = (next: string): void => {
    if (next === 'empty') onChange({ kind: 'empty' })
    else if (next === 'new') onChange(choice.kind === 'new' ? choice : newAgent(seat, runtimes))
    else onChange({ kind: 'agent', agentId: next.slice('agent:'.length) })
  }
  return (
    <section className="desk-seat" data-empty={choice.kind === 'empty'}>
      <header>
        <AgentOrb name={picked?.name ?? (choice.kind === 'new' ? choice.name : seat.name)} role={picked?.role ?? seat.role} {...(picked?.avatar === undefined ? {} : { avatar: picked.avatar })} size={40} />
        <div>
          <b>{seat.name}</b>
          <small>{reviewer ? 'Reviews finished tasks, with no tools' : 'Does tasks in the project\'s folder'}{seat.optional === true ? ' · optional' : ''}</small>
        </div>
        <select aria-label={`Who sits as ${seat.name}`} value={value} onChange={event => pick(event.target.value)}>
          {/* Seated, and since gone or moved: the field says so instead of showing someone else as if chosen. */}
          {choice.kind === 'agent' && picked === undefined && <option value={value} disabled>No longer available</option>}
          {seat.optional === true && <option value="empty">Nobody</option>}
          {candidates.map(bot => <option key={bot.id} value={`agent:${bot.id}`}>{bot.name}{bot.role === '' ? '' : ` · ${bot.role}`}</option>)}
          <option value="new">A new agent</option>
        </select>
      </header>
      {choice.kind === 'agent' && picked !== undefined && !reviewer && picked.role.trim().toLowerCase() !== seat.role && <p className="field-hint">{picked.name} keeps its own role and instructions. A seat does not change an agent that is already here.</p>}
      {reviewer && choice.kind !== 'new' && candidates.length === 0 && <p className="field-hint">No agent here has the role reviewer on something that can review. A new one can be made for this seat.</p>}
      {choice.kind === 'new' && (
        <div className="desk-seat-new">
          <div className="field">
            <label htmlFor={`seat-name-${seat.id}`}>Name</label>
            <input id={`seat-name-${seat.id}`} value={choice.name} maxLength={60} onChange={event => onChange({ ...choice, name: event.target.value })} />
          </div>
          <div className="field">
            <label htmlFor={`seat-runtime-${seat.id}`}>Runs on</label>
            <select id={`seat-runtime-${seat.id}`} value={choice.runtime} onChange={event => onChange({ ...choice, runtime: event.target.value, model: '' })}>
              {able.length === 0 && <option value="">Nothing here can {reviewer ? 'review' : 'run an agent'} yet</option>}
              {able.map(item => <option key={item.id} value={item.id}>{item.label} · {item.where}</option>)}
            </select>
            {runtime !== undefined && runtime.state !== 'ready' && <span className="hint">{runtime.detail}</span>}
            {reviewer && <span className="field-hint">A review runs with no commands and no file writes, so only what can promise that is offered.</span>}
          </div>
          <div className="field">
            <label htmlFor={`seat-model-${seat.id}`}>Model</label>
            <select id={`seat-model-${seat.id}`} value={choice.model} onChange={event => onChange({ ...choice, model: event.target.value })}>
              <RuntimeModelOptions runtime={runtime} runtimeId={choice.runtime} value={choice.model} />
            </select>
          </div>
          <div className="field">
            <label htmlFor={`seat-limit-${seat.id}`}>Daily limit</label>
            <select id={`seat-limit-${seat.id}`} value={choice.dailyTokens} onChange={event => onChange({ ...choice, dailyTokens: Number(event.target.value) })}>
              {DAILY_LIMITS.map(([amount, label]) => <option key={amount} value={amount}>{label}</option>)}
            </select>
          </div>
          {/* Every seat, the reviewer's too: what a new agent is told is always shown whole before it is made. */}
          <div className="field desk-seat-wide">
            <label htmlFor={`seat-instructions-${seat.id}`}>Instructions</label>
            <textarea id={`seat-instructions-${seat.id}`} value={choice.instructions} maxLength={8000} placeholder="How this agent should work. Leave empty for none." onChange={event => onChange({ ...choice, instructions: event.target.value })} />
            {seat.instructions !== undefined && <span className="field-hint">Proposed by this desk. Change it or clear it: this is everything the new agent is told.</span>}
          </div>
          <p className="field-hint desk-seat-wide">The new agent joins the business and can work in its other projects too.</p>
        </div>
      )}
    </section>
  )
}

/** A question about what the team may do, in the app's own words, with the value a new project has marked. */
function Power({ asks, desk, state, bots, onDevice, onChange }: { asks: keyof typeof POWER_WORDS; desk: Desk; state: WizardState; bots: Bot[]; onDevice: boolean; onChange: (patch: Partial<WizardState['power']>) => void }) {
  const words = POWER_WORDS[asks]
  const power = state.power
  const id = `desk-power-${asks.replace('.', '-')}`
  const skipped = state.look === undefined ? [] : [...(state.look.setup !== undefined && !state.look.setup.runsInAskFirst ? [state.look.setup] : []), ...state.look.checks.filter(check => !check.runsInAskFirst)]
  const seated = desk.seats.filter(seat => state.seats[seat.id] !== undefined && state.seats[seat.id]?.kind !== 'empty')
  const nameOf = (seat: DeskSeat): string => { const choice = state.seats[seat.id]; return choice?.kind === 'agent' ? bots.find(bot => bot.id === choice.agentId)?.name ?? seat.name : choice?.kind === 'new' ? choice.name.trim() || seat.name : seat.name }
  const atComputer = <span className="field-hint">Chosen at the computer itself.</span>
  if (asks === 'project.allow' && power.access !== 'ask') return null
  return (
    <div className="field desk-power">
      <label htmlFor={id}>{words.label}</label>
      {asks === 'project.access' && <>
        <select id={id} aria-describedby={power.access === 'full' ? id + '-full-hint' : undefined} value={power.access} onChange={event => onChange({ access: event.target.value === 'full' ? 'full' : 'ask' })}><option value="ask">Ask first</option><option value="full">Full access</option></select>
        {power.access === 'full' && <span id={id + '-full-hint'} className="hint">With Full access this agent can read any file of this user on this computer, your notes included.</span>}
        {power.access === 'ask' && skipped.length > 0 && <span className="hint">With Ask first these will not run: {skipped.map(command => command.command).join(', ')}</span>}
      </>}
      {asks === 'project.allow' && <textarea id={id} value={power.allow} rows={2} placeholder="npm run e2e" onChange={event => onChange({ allow: event.target.value })} />}
      {asks === 'project.review' && <>
        <select id={id} aria-label="Who reviews tasks" value={power.review} onChange={event => onChange({ review: event.target.value === 'reviewer' ? 'reviewer' : 'person' })}><option value="person">You</option><option value="reviewer" disabled={!reviewerSeated(desk, state)}>Reviewer agent</option></select>
        {!reviewerSeated(desk, state) && <span className="hint">Nobody sits in a reviewer's seat, so finished tasks wait for you.</span>}
        {power.review === 'reviewer' && <span className="hint">After a reviewer agent approves work in a repository on GitHub, the app opens the pull request and merges it when every check passes.</span>}
      </>}
      {asks === 'project.merger' && (onDevice ? atComputer : <select id={id} value={power.merger} onChange={event => onChange({ merger: event.target.value })}><option value="">You, on GitHub</option>{seated.map(seat => <option key={seat.id} value={seat.id}>{nameOf(seat)}</option>)}</select>)}
      {asks === 'project.mergeAfterApproval' && (onDevice ? atComputer : <select id={id} value={power.mergeAfterApproval ? 'auto' : 'ask'} onChange={event => onChange({ mergeAfterApproval: event.target.value === 'auto' })}><option value="ask">Ask me to merge</option><option value="auto">Merge on its own</option></select>)}
      {asks === 'project.selfRepair' && (onDevice ? atComputer : <select id={id} value={power.selfRepair ? 'sparky' : 'ask'} onChange={event => onChange({ selfRepair: event.target.value === 'sparky' })}><option value="sparky">Sparky moves it</option><option value="ask">Ask me</option></select>)}
      {asks === 'project.autoRun' && <select id={id} value={power.autoRun === undefined ? 'default' : power.autoRun ? 'yes' : 'no'} onChange={event => {
        const value = event.target.value
        onChange({ autoRun: value === 'default' ? undefined : value === 'yes' })
      }}>
        {desk.columns === undefined && <option value="default">Yes if the project starts with an eligible builder</option>}
        <option value="no">No, I start the work</option>
        <option value="yes">Yes, start ready tasks without me</option>
      </select>}
      <span className="field-hint">{words.hint}</span>
    </div>
  )
}
