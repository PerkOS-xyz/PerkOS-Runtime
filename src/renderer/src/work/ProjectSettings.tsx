import { boardStats, statLines } from '../../../shared/board-stats'
import { useEffect, useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react'
import { REVIEW_LIMIT, REVIEW_LIMIT_MAX } from '../../../shared/review-limit'
import { DEFAULT_CHECK_MINUTES, MIN_CHECK_MINUTES, MAX_CHECK_MINUTES, DEFAULT_MERGE_MAX_DIFF, MAX_MERGE_MAX_DIFF, MAX_MERGE_MAX_LINES, MIN_MERGE_MAX_DIFF, REVIEW_ROUND_CAP, MAX_REVIEW_ROUND_LIMIT } from '../../../shared/review'
import { ArrowDown, ArrowUp, X } from 'lucide-react'
import { DeskVersionUpdate } from './DeskVersionUpdate'
import { DeskExport } from './DeskExport'
import { isPortableDesk } from '../../../shared/desks'
import type { Project, RouterSettings, Task } from '../../../shared/contract'
import { DEFAULT_CLEANUP_GRACE_HOURS, isCleanupGraceHours } from '../../../shared/contract'
import { BUILD_AGENT_EXCLUDED } from '../../../shared/routing'
import { buildersFor } from '../../../shared/setup'
import type { Crew } from './crews'
import { chooseFolder } from '../chat/FolderPath'
import { useOnDevice } from '../remote/device'
import { ThemePreview } from '../ThemePreview'
import { ReuseDeskProfile } from './ReuseDeskProfile'
import { KernelProject } from './KernelProject'
import { LinkedInferenceProject } from './LinkedInferenceProject'
import { builtInThemes } from '../../public/theme-palette.js'

const themeMarks = import.meta.glob<string>('../assets/theme-marks/*.{svg,png}', {
  eager: true, query: '?url', import: 'default',
})

export function reviewMergeSummary(review: Project['review'], automatic: boolean, merger?: string): string {
  const reviewer = review === 'reviewer' ? 'the Reviewer agent reviews' : 'you review'
  const merge = merger === undefined ? 'you merge on GitHub' : automatic ? `${merger} merges on its own` : `${merger} asks you to merge`
  return `Agents work, ${reviewer}, ${merge}.`
}

const labels = {
  folder: 'Folder', access: 'Access', allow: 'Commands agents may run', review: 'Review', merger: 'Who merges',
  router: 'Who routes', excluded: 'Computers that take moved tasks',
  routingOrder: 'Routing takeover order', mergingOrder: 'Merging takeover order',
  excludedBuildAgents: 'Builds tasks',
  excludedReviewAgents: 'Reviews tasks',
  excludedBuildNodes: 'Computers left out of new tasks',
  builders: 'Builders the router may use', mergerBuilds: 'The merging computer builds',
  automatic: 'After you approve', selfRepair: 'Stuck work', learnAlone: 'Automatic rule acceptance', fixStoppedTasks: 'Sparky may fix stopped tasks on its own', paths: 'Sensitive paths',
  mergeTrain: 'Merge train',
  lines: 'Maximum changed lines', diff: 'Maximum diff size', checkMinutes: 'Longest time for one check',
  rebalance: 'Move waiting tasks to free agents',
  cleanupFinishedTasks: 'Clean up finished tasks', cleanupGraceHours: 'Merged task grace period (hours)',
  sanitizeKnowledge: 'Mask personal values in knowledge',
  theme: 'Project theme', limit: 'Review limit', rounds: 'Review round limit', key: 'Task code prefix',
} as const

type RoutingChoice = 'nobody' | 'here' | 'elsewhere' | 'watch-here' | 'watch-elsewhere'

function routingChoice(router: Project['router'], localId: string): RoutingChoice {
  if (router === undefined) return 'nobody'
  if (router.nodeId === localId) return router.moves === true ? 'here' : 'watch-here'
  return router.moves === true ? 'elsewhere' : 'watch-elsewhere'
}

function readSettings(project: Project, localId: string, crews: readonly Crew[]) {
  const router = project.router?.nodeId
  const merger = project.merger?.nodeId
  const defaultOrder = (first?: string, second?: string) =>
    [...new Set([first, second, ...crews.map(crew => crew.nodeId).sort()].filter((id): id is string => Boolean(id)))]
  return {
    folder: project.folder ?? null,
    access: project.access ?? 'ask',
    allow: project.allow ?? [],
    review: project.review ?? 'person',
    merger: project.merger ? project.merger.nodeId + ':' + project.merger.agentId : '',
    router: routingChoice(project.router, localId),
    routingOrder: project.routingOrder ?? defaultOrder(router, merger),
    mergingOrder: project.mergingOrder ?? defaultOrder(merger, router),
    excluded: project.router?.settings?.excluded ?? [],
    excludedBuildNodes: project.excludedBuildNodes ?? [],
    excludedBuildAgents: project.excludedBuildAgents ?? [],
    excludedReviewAgents: project.excludedReviewAgents ?? [],
    builders: project.router?.settings?.builders,
    mergerBuilds: project.router?.settings?.mergerBuilds ?? 'last',
    automatic: project.mergeAfterApproval === true,
    mergeTrain: project.mergeTrain !== false,
    selfRepair: project.selfRepair !== false,
    learnAlone: project.learnAlone !== false,
    fixStoppedTasks: project.fixStoppedTasks === true,
    paths: (project.mergeSensitivePaths ?? ['.github/**']).join('\n'),
    lines: String(project.mergeMaxLines ?? 600),
    diff: String(project.mergeMaxDiff ?? DEFAULT_MERGE_MAX_DIFF),
    checkMinutes: String(project.checkMinutes ?? DEFAULT_CHECK_MINUTES),
    rebalance: project.rebalanceWaiting !== false,
    cleanupFinishedTasks: project.cleanupFinishedTasks !== false,
    cleanupGraceHours: String(project.cleanupGraceHours ?? DEFAULT_CLEANUP_GRACE_HOURS),
    sanitizeKnowledge: project.sanitizeKnowledge === true,
    limit: String(project.reviewLimit ?? REVIEW_LIMIT),
    rounds: String(project.reviewRoundLimit ?? REVIEW_ROUND_CAP),
    key: project.key ?? '',
    theme: JSON.stringify(project.theme ?? null),
  }
}

type Values = ReturnType<typeof readSettings>
type Field = keyof Values
type Errors = Partial<Record<Field, string>>
const fields = Object.keys(labels) as Field[]
const mergeFields = ['paths', 'lines', 'diff', 'checkMinutes'] as const
const routerDefaults = { excluded: [], builders: undefined, mergerBuilds: 'last' } satisfies Pick<Values, 'excluded' | 'builders' | 'mergerBuilds'>
const routerOptions = ['excluded', 'builders', 'mergerBuilds'] as const

function equal(field: Field, a: Values[Field], b: Values[Field]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b
  if (a.length !== b.length) return false
  if (field === 'routingOrder' || field === 'mergingOrder') return a.every((value, index) => b[index] === value)
  return a.every(value => b.includes(value))
}

function Setting({ label, hint, changed, error, children }: {
  label: string; hint?: ReactNode; changed?: boolean; error?: string | undefined; children: (id: string) => ReactNode
}) {
  const id = useId()
  return <div className="project-setting">
    <div className="project-setting-label"><label htmlFor={id}>{label}</label>{changed && <small>Changed</small>}</div>
    <div className="project-setting-control">{children(id)}
      {hint && <small id={id + '-hint'}>{hint}</small>}
      {error && <p className="error-line" role="alert">{error}</p>}
    </div>
  </div>
}

export type ProjectSettingsHandle = { dirty: boolean; busy: boolean; reset: () => void; focusReviewLimit: () => void }

const sections = ['Appearance', 'Workspace', 'Review and merge', 'Routing', 'Board', 'Audit', 'Name and goal'] as const
type Section = typeof sections[number]
const sectionForField: Record<Field, Section> = {
  theme: 'Appearance', folder: 'Workspace', access: 'Workspace', allow: 'Workspace',
  cleanupFinishedTasks: 'Workspace', cleanupGraceHours: 'Workspace',
  sanitizeKnowledge: 'Workspace',
  review: 'Review and merge', merger: 'Review and merge', automatic: 'Review and merge', mergeTrain: 'Review and merge',
  selfRepair: 'Review and merge', learnAlone: 'Review and merge', fixStoppedTasks: 'Review and merge', paths: 'Review and merge', lines: 'Review and merge',
  diff: 'Review and merge', checkMinutes: 'Review and merge',
  router: 'Routing', excluded: 'Routing', builders: 'Routing', mergerBuilds: 'Routing',
  routingOrder: 'Routing', mergingOrder: 'Routing',
  excludedBuildNodes: 'Routing', excludedBuildAgents: 'Routing', excludedReviewAgents: 'Routing', rebalance: 'Board', limit: 'Board', rounds: 'Board', key: 'Board',
}

export function ProjectSettings({ project, crews, tasks = [], projectTasks = tasks, localId = '', linkedNodes = [], readOnly, onCloseCycle, workspace, about, ref }: { project: Project; crews: Crew[]; /** The tasks of the cycle the board shows, for how it is going. */ tasks?: readonly Task[]; projectTasks?: readonly Task[]; localId?: string; linkedNodes?: readonly { id: string }[]; readOnly: boolean; onCloseCycle: () => void; workspace?: ReactNode; about?: ReactNode; ref?: Ref<ProjectSettingsHandle> }) {
  const [section, setSection] = useState<Section>('Workspace')
  const [focusLimit, setFocusLimit] = useState(false)
  const content = useRef<HTMLDivElement>(null)
  const reviewLimit = useRef<HTMLInputElement>(null)
  const [auditMessage, setAuditMessage] = useState('')
  const [repositoryMessage, setRepositoryMessage] = useState('')
  const [exporting, setExporting] = useState(false)
  const [typing, setTyping] = useState<string>()
  const [picking, setPicking] = useState(false)
  const [command, setCommand] = useState<string>()
  const [draft, setDraft] = useState<Partial<Values>>({})
  const [confirmed, setConfirmed] = useState<Partial<Record<Field, { previous: Values[Field]; value: Values[Field] }>>>({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [errors, setErrors] = useState<Errors>({})
  const [report, setReport] = useState('')
  const mergeDetails = useRef<HTMLDetailsElement>(null)
  const onDevice = useOnDevice()
  const disabled = onDevice || saving || picking
  const source = readSettings(project, localId, crews)
  const baseline = { ...source }
  for (const field of fields) {
    const entry = confirmed[field]
    if (entry && equal(field, source[field], entry.previous)) Object.assign(baseline, { [field]: entry.value })
  }
  // Keep confirmed writes visible while the board's project update is in flight.
  useEffect(() => {
    const current = readSettings(project, localId, crews)
    setConfirmed(previous => {
      const next = { ...previous }
      for (const field of fields) {
        const entry = previous[field]
        if (entry && !equal(field, current[field], entry.previous)) delete next[field]
      }
      return Object.keys(next).length === Object.keys(previous).length ? previous : next
    })
  }, [project, localId, crews, confirmed])
  const values = { ...baseline, ...draft }
  const changed = (field: Field): boolean =>
    !equal(field, values[field], baseline[field]) || (field === 'allow' && Boolean(command?.trim()))
  const dirty = fields.some(changed)
  const workspaceChanged = changed('folder') || changed('access') || changed('allow') || changed('sanitizeKnowledge')
  const feedback = (field: Field) => ({ label: labels[field], changed: changed(field), error: errors[field] })
  const clearFeedback = (field: Field): void => {
    setErrors(previous => ({ ...previous, [field]: undefined }))
    setSaved(false)
    setReport('')
  }
  const edit = <K extends Field>(field: K, value: Values[K]): void => {
    setDraft(previous => {
      const next = { ...previous }
      if (equal(field, value, baseline[field])) delete next[field]
      else next[field] = value
      if (field === 'router' && value === 'nobody') {
        for (const option of routerOptions) delete next[option]
      }
      return next
    })
    clearFeedback(field)
  }
  const cancel = (): void => {
    setDraft({})
    setTyping(undefined)
    setCommand(undefined)
    setErrors({})
    setSaved(false)
    setReport('')
  }
  const selectSection = (next: Section): void => {
    setSection(next)
    if (content.current) content.current.scrollTop = 0
  }
  useImperativeHandle(ref, () => ({
    dirty, busy: saving || picking,
    reset: () => { cancel(); selectSection('Workspace') },
    focusReviewLimit: () => { selectSection('Board'); setFocusLimit(true) },
  }))
  useEffect(() => {
    if (!focusLimit) return
    reviewLimit.current?.focus()
    setFocusLimit(false)
  }, [focusLimit])


  const candidates = crews.flatMap(crew => crew.agents.map(agent => ({ nodeId: crew.nodeId, agentId: agent.id, name: `${agent.name} on ${crew.short.split(' · ')[0]}` })))
  const merger = candidates.find(item => item.nodeId + ':' + item.agentId === values.merger)
  const mergerName = merger?.name ?? (values.merger ? project.merger?.name?.split(' · ')[0] : undefined)
  const takeoverNames = new Map(Object.entries(project.takeoverComputerNames ?? {}))
  if (project.router) takeoverNames.set(project.router.nodeId, project.router.name)
  for (const crew of crews) takeoverNames.set(crew.nodeId, crew.short.split(' · ')[0]!)
  const routingHere = values.router === 'here' || values.router === 'watch-here'
  const watching = values.router === 'watch-here' || values.router === 'watch-elsewhere'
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
  const builders = values.router === 'nobody' ? [] : crews.map(crew => ({
    crew,
    choices: buildersFor(crew.agents, crew.orgId ?? project.orgId).candidates,
  }))
  const currentCycle = project.cycles?.find(cycle => cycle.id === project.currentCycleId)

  const showErrors = (problems: Errors): void => {
    setErrors({ ...problems })
    const first = fields.find(field => problems[field] !== undefined)
    if (first !== undefined) selectSection(sectionForField[first])
    if (mergeFields.some(field => problems[field]) && mergeDetails.current) mergeDetails.current.open = true
  }

  const save = async (): Promise<void> => {
    if (!dirty || disabled) return
    const problems: Errors = {}
    const number = (field: 'lines' | 'diff' | 'checkMinutes' | 'limit' | 'rounds', min: number, max: number, message: string): number => {
      const value = Number(values[field])
      if (values[field] === '' || !Number.isInteger(value) || value < min || value > max) problems[field] = message
      return value
    }
    const mergeChanged = mergeFields.some(changed)
    const lines = mergeChanged ? number('lines', 0, MAX_MERGE_MAX_LINES, 'Changed lines must be a whole number from 0 to 5,000.') : 0
    const diff = mergeChanged ? number('diff', MIN_MERGE_MAX_DIFF, MAX_MERGE_MAX_DIFF,
      `Diff size must be a whole number from ${MIN_MERGE_MAX_DIFF.toLocaleString('en-US')} to ${MAX_MERGE_MAX_DIFF.toLocaleString('en-US')} characters.`) : 0
    const checkMinutes = mergeChanged ? number('checkMinutes', MIN_CHECK_MINUTES, MAX_CHECK_MINUTES,
      'Check time must be a whole number from 5 to 60 minutes.') : 0
    const limit = changed('limit') ? number('limit', 0, REVIEW_LIMIT_MAX,
      `The Review limit is a whole number from 0 to ${REVIEW_LIMIT_MAX}. Use 0 for no limit.`) : 0
    const rounds = changed('rounds') ? number('rounds', 1, MAX_REVIEW_ROUND_LIMIT,
      `The review round limit is a whole number from 1 to ${MAX_REVIEW_ROUND_LIMIT}.`) : 0
    const key = values.key.trim().toUpperCase()
    if (changed('key')) {
      if (!/^[A-Z]{1,4}$/.test(key)) problems.key = 'Use one to four letters for the task code prefix.'
      else if (key === 'PR') problems.key = 'PR looks like a pull request. Pick another key.'
    }
    const allow = [...new Set([...values.allow, command ?? ''].map(each => each.trim().replace(/\s+/g, ' ')).filter(Boolean))]
    if (changed('allow')) {
      const invalid = allow.find(each => each.length > 120 || !/^[\w@./:=+-]+( [\w@./:=+-]+)*$/.test(each))
      if (invalid) problems.allow = `"${invalid.slice(0, 60)}" is not one plain command. Allow a command like npm run e2e, without pipes, chains or redirections.`
      else if (allow.length > 20) problems.allow = 'Allow up to 20 commands.'
    }
    if (changed('folder') && values.folder !== null && !/^(?:[\\/]|[A-Za-z]:[\\/]|~(?:[\\/]|$))/.test(values.folder.trim())) {
      problems.folder = "Type the folder's full path."
    }
    const cleanupHours = Number(values.cleanupGraceHours)
    if (changed('cleanupGraceHours') && (values.cleanupGraceHours === '' || !isCleanupGraceHours(cleanupHours))) {
      problems.cleanupGraceHours = 'Enter a whole number of hours, 0 or more.'
    }
    if (changed('merger') && values.merger && !merger) problems.merger = 'Choose an available merging agent.'
    if (changed('excluded') && values.excluded.some(id => !/^[^:\s]+$/.test(id))) problems.excluded = 'Choose computers by their IDs.'
    if (changed('builders') && values.builders?.some(id => !/^[^:\s]+:[^:\s]+$/.test(id))) problems.builders = 'Choose builders by their computer and agent IDs.'
    setReport('')
    showErrors(problems)
    if (Object.keys(problems).length) return

    const api = window.perkos.projects
    const id = project.id
    const operations: { fields: Field[]; run: () => Promise<unknown> }[] = []
    const queue = (group: readonly Field[], run: () => Promise<unknown>): void => {
      const edited = group.filter(changed)
      if (edited.length) operations.push({ fields: edited, run })
    }
    const applied = { ...values, allow, key }
    queue(['folder'], async () => {
      if (values.folder === null) await api.clearFolder(id)
      else applied.folder = await api.setFolderPath(id, values.folder, typing === undefined)
    })
    queue(['access'], () => api.setAccess(id, values.access))
    queue(['allow'], () => api.setAllowed(id, allow))
    queue(['cleanupFinishedTasks', 'cleanupGraceHours'], () => api.update(id, {
      ...(changed('cleanupFinishedTasks') ? { cleanupFinishedTasks: values.cleanupFinishedTasks } : {}),
      ...(changed('cleanupGraceHours') ? { cleanupGraceHours: cleanupHours } : {}),
    }))
    if (changed('cleanupGraceHours')) applied.cleanupGraceHours = String(cleanupHours)
    queue(['sanitizeKnowledge'], () => api.update(id, { sanitizeKnowledge: values.sanitizeKnowledge }))
    queue(['review'], () => api.setReview(id, values.review))
    queue(['merger'], () => api.setMerger(id, merger))
    queue(['excludedBuildNodes'], () => api.update(id, { excludedBuildNodes: values.excludedBuildNodes }))
    queue(['excludedBuildAgents'], () => api.update(id, { excludedBuildAgents: values.excludedBuildAgents }))
    queue(['excludedReviewAgents'], () => api.update(id, { excludedReviewAgents: values.excludedReviewAgents }))
    const routing: RouterSettings = {
      ...(changed('excluded') ? { excluded: values.excluded } : {}),
      ...(changed('builders') && values.builders !== undefined ? { builders: values.builders } : {}),
      ...(changed('mergerBuilds') ? { mergerBuilds: values.mergerBuilds } : {}),
    }
    queue(['router', ...routerOptions], () => {
      if (values.router === 'nobody') return api.setRouter(id, null)
      return api.setRouter(id, {
        ...(changed('router') && values.router === 'here' ? { here: true } : {}),
        ...(changed('router') ? { moves: true } : {}),
        ...(Object.keys(routing).length ? { settings: routing } : {}),
      })
    })
    queue(['routingOrder', 'mergingOrder'], () => api.update(id, {
      ...(changed('routingOrder') ? { routingOrder: values.routingOrder } : {}),
      ...(changed('mergingOrder') ? { mergingOrder: values.mergingOrder } : {}),
    }))
    queue(['automatic'], () => api.setMergeAfterApproval(id, values.automatic))
    queue(['mergeTrain'], () => api.update(id, { mergeTrain: values.mergeTrain }))
    queue(['fixStoppedTasks'], () => api.update(id, { fixStoppedTasks: values.fixStoppedTasks }))
    queue(['learnAlone'], () => api.setLearnAlone(id, values.learnAlone))
    queue(['selfRepair'], () => api.setSelfRepair(id, values.selfRepair))
    const paths = values.paths.split('\n').map(path => path.trim()).filter(Boolean)
    queue(mergeFields, () => api.setMergePolicy(id, paths, lines, diff, checkMinutes))
    if (mergeChanged) Object.assign(applied, { paths: paths.join('\n'), lines: String(lines), diff: String(diff), checkMinutes: String(checkMinutes) })
    queue(['rebalance'], () => api.setRebalanceWaiting(id, values.rebalance))
    queue(['limit'], () => api.setReviewLimit(id, limit))
    queue(['rounds'], () => api.setReviewRoundLimit(id, rounds))
    if (changed('limit')) applied.limit = String(limit)
    queue(['key'], () => api.update(id, { key }))
    queue(['theme'], () => api.update(id, { theme: JSON.parse(values.theme) }))

    setSaving(true)
    const succeeded: Field[] = []
    const failed: Field[] = []
    for (const operation of operations) {
      try {
        await operation.run()
        succeeded.push(...operation.fields)
      } catch (error) {
        failed.push(...operation.fields)
        problems[operation.fields[0]!] = error instanceof Error ? error.message : String(error)
      }
    }
    setConfirmed(previous => {
      const next = { ...previous }
      if (succeeded.includes('router') && values.router === 'nobody') {
        for (const field of routerOptions) next[field] = { previous: source[field], value: routerDefaults[field] }
      }
      for (const field of succeeded) next[field] = { previous: source[field], value: applied[field] }
      return next
    })
    setDraft(previous => {
      const remaining = { ...previous }
      for (const field of fields) if (!failed.includes(field)) delete remaining[field]
      return remaining
    })
    if (succeeded.includes('folder')) setTyping(undefined)
    if (succeeded.includes('allow')) setCommand(undefined)
    showErrors(problems)
    if (failed.length) {
      setReport(`Saved: ${succeeded.map(field => labels[field]).join(', ') || 'None'}. Not saved: ${failed.map(field => labels[field]).join(', ')}.`)
    } else setSaved(true)
    setSaving(false)
  }

  const actions = (top = false) => !onDevice && <div className="project-settings-actions">
    <button type="button" className="primary" disabled={!dirty || disabled} onClick={() => { void save() }}>Save</button>
    <button type="button" className="ghost" disabled={disabled} onClick={cancel}>Cancel</button>
    {top && saved && <span className="setting-saved" role="status">Saved</span>}
  </div>

  const appearance = window.perkosTheme
  const themeOptions = new Map([['null', 'None']])
  for (const [id, { label }] of Object.entries(appearance?.themes ?? {})) {
    themeOptions.set(JSON.stringify(appearance?.getCustomTheme(id) ?? id), label)
  }
  if (project.theme && !themeOptions.has(source.theme)) {
    themeOptions.set(source.theme, typeof project.theme === 'string' ? project.theme : project.theme.name)
  }
  if (!themeOptions.has(values.theme)) {
    const selected = JSON.parse(values.theme) as Project['theme']
    themeOptions.set(values.theme, typeof selected === 'object' && selected ? selected.name : selected ?? 'None')
  }

  async function exportFile(saveFile: () => Promise<boolean>, success: string, setMessage: (message: string) => void) {
    setExporting(true)
    setMessage('')
    try { if (await saveFile()) setMessage(success) }
    catch (error) { setMessage(error instanceof Error ? error.message : String(error)) }
    finally { setExporting(false) }
  }

  const panels = <>
    {!onDevice && <section hidden={section !== 'Audit'} className="project-settings-section"><h2>Audit</h2>
      <Setting label="Export audit trail">{id => <div>
        <button id={id} type="button" className="ghost" disabled={exporting}
          onClick={() => void exportFile(() => window.perkos.projects.exportAudit(project.id), 'Audit trail saved.', setAuditMessage)}>Export audit trail</button>
        {auditMessage && <p role="status">{auditMessage}</p>}
      </div>}</Setting>
      <Setting label="Export as desk" hint="Preview the team, setup questions and appearance in the file you’ll share. Project folders, keys, knowledge, chats and tasks are excluded.">{id =>
        <DeskExport key={project.id} projectId={project.id} fieldId={id} disabled={exporting}
          canUpdate={project.desk?.descriptor !== undefined && isPortableDesk(project.desk.descriptor)} />}
      </Setting>
      {project.desk?.descriptor !== undefined && <DeskVersionUpdate key={project.id} projectId={project.id} disabled={disabled || readOnly} />}
    </section>}
    <section hidden={section !== 'Appearance'} className="project-settings-section"><h2>Appearance</h2>
      <Setting {...feedback('theme')} hint="None uses the app theme.">{id =>
        <select id={id} className="project-theme-picker" aria-describedby={id + '-hint'} value={values.theme}
          disabled={disabled || readOnly} onChange={event => edit('theme', event.target.value)}>
          {[...themeOptions].map(([value, label]) => {
            const theme = JSON.parse(value) as Project['theme']
            const themeId = typeof theme === 'string' ? theme : undefined
            const mark = themeId && builtInThemes[themeId]?.mark
            const markUrl = mark && themeMarks[`../assets/theme-marks/${mark}`]
            return <option key={value} value={value}>
              {theme && <ThemePreview id={themeId} theme={typeof theme === 'object' ? theme : undefined}
                mark={markUrl ? <img className="theme-preview-mark" src={markUrl} alt="" /> : undefined} />}
              {label}
            </option>
          })}
        </select>
      }</Setting>
    </section>
    <section hidden={section !== 'Workspace'} className="project-settings-section"><h2>Workspace</h2>
      <Setting {...feedback('folder')} hint={onDevice ? 'Agents work in this folder on the computer. Choose it there.' : 'Agents work in this folder on this computer.'}>{id => typing !== undefined
        ? <div className="folder-chip">
          <input id={id} value={values.folder ?? ''} placeholder={typing} autoFocus disabled={disabled} aria-label="The folder's full path on the computer" onChange={event => edit('folder', event.target.value)} />
        </div>
        : <div className="folder-chip" id={id}>
          <code title={values.folder ?? undefined}>{values.folder ?? 'No folder selected'}</code>
          {!onDevice && <button type="button" className="folder-link" disabled={disabled} onClick={async () => {
            setPicking(true)
            try {
              await chooseFolder(async () => {
                const folder = await window.perkos.projects.pickFolder(project.id, true)
                if (folder !== undefined) edit('folder', folder)
              }, setTyping)
            } catch (error) {
              setErrors(previous => ({ ...previous, folder: error instanceof Error ? error.message : String(error) }))
            } finally {
              setPicking(false)
            }
          }}>{values.folder ? 'Change' : 'Choose'}</button>}
          {!onDevice && values.folder && <button type="button" className="folder-clear" disabled={disabled} aria-label="Stop working in this folder" onClick={() => edit('folder', null)}><X size={13} /></button>}
        </div>
      }</Setting>
      {!onDevice && (project.folder !== undefined || project.repository !== undefined) && <Setting
        label="Shared GitHub repository"
        hint="Use this checkout’s origin for project setup on linked computers."
      >{id => <div id={id}>
        <p>{project.repository ? `${project.repository.owner}/${project.repository.name}` : 'No GitHub repository shared'}</p>
        {project.folder !== undefined && <button type="button" className="folder-link" disabled={disabled || readOnly} onClick={async () => {
          setPicking(true)
          setRepositoryMessage('')
          try {
            await window.perkos.projects.shareRepository(project.id, project.repository?.revision)
            setRepositoryMessage('GitHub repository shared.')
          } catch (error) {
            setRepositoryMessage(error instanceof Error ? error.message : String(error))
          } finally {
            setPicking(false)
          }
        }}>{project.repository ? 'Use this checkout’s origin' : 'Share this checkout’s origin'}</button>}
        {repositoryMessage && <p role="status">{repositoryMessage}</p>}
      </div>}</Setting>}
      {(values.folder !== null || changed('access')) && <Setting {...feedback('access')} hint={<>
        {onDevice ? 'Ask first limits commands. Full access allows any command on the computer. Change it there.' : 'Ask first limits commands. Full access allows any command on this computer.'}
        {values.access === 'full' && <><br />With Full access this agent can read any file of this user on this computer, your notes included.</>}
      </>}>{id =>
        <select id={id} aria-describedby={id + '-hint'} value={values.access} disabled={disabled} onChange={event => edit('access', event.target.value as Values['access'])}><option value="ask">Ask first</option><option value="full">Full access</option></select>
      }</Setting>}
      {((values.folder !== null && values.access === 'ask') || changed('allow')) && <Setting {...feedback('allow')} hint="Each allowed command may run with any arguments on every project computer.">{() =>
        <AllowedCommands allow={values.allow} adding={command} setAdding={value => { setCommand(value); clearFeedback('allow') }}
          onChange={allow => edit('allow', allow)} readOnly={onDevice} disabled={disabled} />
      }</Setting>}
      {((project.allowWaiting?.length ?? 0) > 0 || (project.allowDeclined?.length ?? 0) > 0) &&
        <SharedCommands project={project} readOnly={onDevice} disabled={disabled} />}
      <Setting {...feedback('cleanupFinishedTasks')} hint="Each computer can remove clean task folders after work is saved in main or on the remote.">{id =>
        <select id={id} aria-describedby={id + '-hint'} disabled={disabled || readOnly} value={values.cleanupFinishedTasks ? 'on' : 'off'}
          onChange={event => edit('cleanupFinishedTasks', event.target.value === 'on')}><option value="on">On</option><option value="off">Off</option></select>
      }</Setting>
      <Setting {...feedback('cleanupGraceHours')} hint="How long to keep a merged task’s folder and branch after it reaches Done. Closed and deleted tasks get seven days.">{id =>
        <input id={id} aria-describedby={id + '-hint'} type="number" min={0} step={1} disabled={disabled || readOnly || !values.cleanupFinishedTasks}
          value={values.cleanupGraceHours} onChange={event => edit('cleanupGraceHours', event.target.value)} />
      }</Setting>
      <Setting {...feedback('sanitizeKnowledge')} hint="Replace personal values in knowledge with placeholders before sending it to an online model.">{id =>
        <select id={id} aria-describedby={id + '-hint'} disabled={disabled || readOnly} value={values.sanitizeKnowledge ? 'on' : 'off'}
          onChange={event => edit('sanitizeKnowledge', event.target.value === 'on')}><option value="on">On</option><option value="off">Off</option></select>
      }</Setting>
      {!onDevice && !readOnly && project.desk?.descriptor !== undefined && <Setting label="Reuse an existing agent profile"
        hint={workspaceChanged ? 'Save workspace changes before previewing access.' : undefined}>{() =>
        <ReuseDeskProfile key={project.id} projectId={project.id} disabled={disabled || workspaceChanged} />
      }</Setting>}
      {section === 'Workspace' && !onDevice && !readOnly && project.desk?.descriptor && <LinkedInferenceProject key={`linked-inference:${project.id}`} projectId={project.id} disabled={disabled || workspaceChanged} />}
      {section === 'Workspace' && !onDevice && !readOnly && <KernelProject key={`kernel:${project.id}`} projectId={project.id} />}
      {workspace}
    </section>
    <section hidden={section !== 'Review and merge'} className="project-settings-section"><h2>Review and merge</h2>
      <Setting {...feedback('review')} hint="Choose who reviews completed tasks.">{id => <select id={id} aria-label="Who reviews tasks" value={values.review} disabled={disabled} onChange={event => edit('review', event.target.value as Values['review'])}><option value="person">Person</option><option value="reviewer">Reviewer agent</option></select>}</Setting>
      <Setting {...feedback('merger')} hint="Choose an agent and computer, or merge yourself on GitHub.">{id => <select id={id} value={values.merger} disabled={disabled} onChange={event => edit('merger', event.target.value)}><option value="">You, on GitHub</option>{values.merger && !merger && <option value={values.merger}>{mergerName ?? values.merger}</option>}{candidates.map(item => <option key={item.nodeId + ':' + item.agentId} value={item.nodeId + ':' + item.agentId}>{item.name}</option>)}</select>}</Setting>
      <Setting {...feedback('automatic')} hint="Automatic merging still follows your merge limits.">{id => <select id={id} value={values.automatic ? 'auto' : 'ask'} disabled={disabled} onChange={event => edit('automatic', event.target.value === 'auto')}><option value="ask">Ask me to merge</option><option value="auto">Merge on its own</option></select>}</Setting>
      <p className="project-merge-summary">{reviewMergeSummary(values.review, values.automatic, mergerName)}</p>
      <Setting {...feedback('mergeTrain')} hint="Check up to four approved tasks at once when two or more linked computers can check.">{id =>
        <select id={id} aria-describedby={id + '-hint'} disabled={disabled || readOnly} value={values.mergeTrain ? 'on' : 'off'}
          onChange={event => edit('mergeTrain', event.target.value === 'on')}><option value="on">On</option><option value="off">Off</option></select>
      }</Setting>
      <Setting {...feedback('selfRepair')} hint="Choose whether Sparky moves stuck work or asks you first.">{id => <select id={id} value={values.selfRepair ? 'sparky' : 'ask'} disabled={disabled} onChange={event => edit('selfRepair', event.target.value === 'sparky')}><option value="sparky">Sparky moves it</option><option value="ask">Ask me</option></select>}</Setting>
      <Setting {...feedback('fixStoppedTasks')} hint="Let Sparky widen allowed files or add a wait and send the task back without confirmation.">{id => <select id={id} value={values.fixStoppedTasks ? 'auto' : 'ask'} disabled={disabled} onChange={event => edit('fixStoppedTasks', event.target.value === 'auto')}><option value="ask">Ask me</option><option value="auto">Apply automatically</option></select>}</Setting>
      <Setting {...feedback('learnAlone')} hint="Sparky can accept a rule when three different tasks lead to it.">{id => <select id={id} value={values.learnAlone ? 'auto' : 'ask'} disabled={disabled} onChange={event => edit('learnAlone', event.target.value === 'auto')}><option value="auto">Accept automatically</option><option value="ask">Ask me</option></select>}</Setting>
      <details className="project-merge-limits" ref={mergeDetails}><summary>Merge limits{mergeFields.some(changed) && <small className="merge-limits-changed">Changed</small>}</summary>
        <Setting {...feedback('paths')} hint="One glob per line. Matching changes require your attention.">{id => <textarea id={id} disabled={disabled} value={values.paths} rows={values.paths.split('\n').length} onChange={event => edit('paths', event.target.value)} />}</Setting>
        <Setting {...feedback('lines')} hint="Lines added plus removed. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.">{id => <input id={id} type="number" min={0} max={MAX_MERGE_MAX_LINES} disabled={disabled} value={values.lines} onChange={event => edit('lines', event.target.value)} />}</Setting>
        <Setting {...feedback('diff')} hint="In characters. A larger change is reviewed, then waits for you. Raise it and waiting changes merge by themselves.">{id =>
          <input id={id} aria-describedby={id + '-hint'} type="number" min={MIN_MERGE_MAX_DIFF} max={MAX_MERGE_MAX_DIFF} disabled={disabled} value={values.diff} onChange={event => edit('diff', event.target.value)} />
        }</Setting>
        <Setting {...feedback('checkMinutes')} hint="In minutes. Merge checks that hit this limit retry when the computer is less busy.">{id =>
          <input id={id} aria-describedby={id + '-hint'} type="number" min={MIN_CHECK_MINUTES} max={MAX_CHECK_MINUTES} step={1} disabled={disabled} value={values.checkMinutes} onChange={event => edit('checkMinutes', event.target.value)} />
        }</Setting>
      </details>
    </section>
    <section hidden={section !== 'Routing'} className="project-settings-section"><h2>Routing</h2>
      <Setting {...feedback('router')} hint={watching
        ? 'The routing computer only records potential task moves in the journal.'
        : 'The routing computer looks for free builders and moves ready tasks between computers.'}>{id => <>
        <select id={id} aria-describedby={id + '-hint'} value={values.router} disabled={disabled} onChange={event => edit('router', event.target.value as Values['router'])}>
          <option value="nobody">Nobody</option>
          <option value="here">This computer (moves tasks)</option>
          {(baseline.router === 'elsewhere' || baseline.router === 'watch-elsewhere') &&
            <option value="elsewhere">{project.router?.name} (moves tasks)</option>}
          {baseline.router === 'watch-here' && <option value="watch-here" disabled>This computer (watches only)</option>}
          {baseline.router === 'watch-elsewhere' && <option value="watch-elsewhere" disabled>{project.router?.name} (watches only)</option>}
        </select>
        {Array.from(unlinkedOwners, ([owner, name]) => <p key={owner}>{name} is not linked to this computer, so its tasks are not routed.</p>)}
      </>}</Setting>
      {(['routingOrder', 'mergingOrder'] as const).map(field => <Setting key={field} {...feedback(field)}>{id =>
        <ol id={id} className="takeover-order" aria-label={labels[field]}>
          {values[field].map((nodeId, index, order) => {
            const name = takeoverNames.get(nodeId) ?? nodeId
            const move = (offset: number): void => {
              const next = [...order]
              next.splice(index, 1)
              next.splice(index + offset, 0, nodeId)
              edit(field, next)
            }
            return <li key={nodeId}><div>
              <span>{name}</span>
              <button type="button" className="ghost" aria-label={`Move ${name} up`} disabled={disabled || readOnly || index === 0}
                onClick={() => move(-1)}><ArrowUp size={14} aria-hidden="true" /></button>
              <button type="button" className="ghost" aria-label={`Move ${name} down`} disabled={disabled || readOnly || index === order.length - 1}
                onClick={() => move(1)}><ArrowDown size={14} aria-hidden="true" /></button>
            </div></li>
          })}
        </ol>
      }</Setting>)}
      <Setting {...feedback('excludedBuildNodes')} hint="These computers can finish current builds, review and merge.">{id =>
        <div id={id} className="routing-choices" role="group" aria-label={labels.excludedBuildNodes} aria-describedby={id + '-hint'}>
          {Array.from(new Map([
            ...baseline.excludedBuildNodes.map(nodeId => [nodeId, nodeId] as const),
            ...crews.map(crew => [crew.nodeId, crew.short] as const),
          ]), ([nodeId, name]) => <label key={nodeId}>
            <input type="checkbox" checked={values.excludedBuildNodes.includes(nodeId)} disabled={disabled || readOnly} onChange={event => {
              const ids = values.excludedBuildNodes
              edit('excludedBuildNodes', event.target.checked ? [...ids, nodeId] : ids.filter(id => id !== nodeId))
            }} /> {name}
          </label>)}
        </div>
      }</Setting>
      {(['excludedBuildAgents', 'excludedReviewAgents'] as const).map(field => <Setting key={field} {...feedback(field)}
        hint={field === 'excludedBuildAgents' ? 'Turn off new builds for an agent.' : 'Turn off new reviews for an agent.'}>{id =>
        <div id={id} className="routing-choices" role="group" aria-label={labels[field]} aria-describedby={id + '-hint'}>
          {Array.from(new Map([
            ...baseline[field].map(key => [key, undefined] as const),
            ...crews.flatMap(crew => crew.agents.flatMap(agent => {
              const key = crew.nodeId + ':' + agent.id
              if (field === 'excludedReviewAgents' && agent.role.trim().toLowerCase() !== 'reviewer' && !baseline[field].includes(key)) return []
              return [[key, agent.name + ' · ' + crew.short] as const]
            })),
          ]), ([key, name]) => {
            const excluded = values[field].includes(key)
            if (name === undefined) return excluded && <div key={key}>
              <span>Removed agent</span>{' '}
              <button type="button" className="ghost" aria-label="Clear removed agent" disabled={disabled || readOnly}
                onClick={() => edit(field, values[field].filter(id => id !== key))}>Clear</button>
            </div>
            return <label key={key}>
              <input type="checkbox" checked={!excluded} disabled={disabled || readOnly} onChange={event => {
                const ids = values[field]
                edit(field, event.target.checked ? ids.filter(id => id !== key) : [...ids, key])
              }} /> {name}
            </label>
          })}
        </div>
      }</Setting>)}
      {values.router !== 'nobody' && <>
        <Setting {...feedback('excluded')} hint="Each computer can also turn off incoming tasks in its own Settings.">{id =>
          <div id={id} className="routing-choices" role="group" aria-label={labels.excluded} aria-describedby={id + '-hint'}>
            {crews.map(crew => <label key={crew.nodeId}>
              <input type="checkbox" checked={!values.excluded.includes(crew.nodeId)} disabled={disabled || readOnly} onChange={event => {
                const excluded = values.excluded
                const next = event.target.checked ? excluded.filter(node => node !== crew.nodeId) : [...excluded, crew.nodeId]
                edit('excluded', next)
              }} /> {crew.short}
            </label>)}
          </div>
        }</Setting>
        <Setting {...feedback('builders')} hint="Choose which builders can receive work from the router.">{id =>
          <div id={id} className="routing-choices" role="group" aria-label={labels.builders} aria-describedby={id + '-hint'}>
            {builders.filter(({ choices }) => choices.length > 0).map(({ crew, choices }) => <div className="routing-choices" role="group" aria-label={crew.short} key={crew.nodeId}>
              <strong>{crew.short}</strong>
              {choices.map(builder => {
                const key = crew.nodeId + ':' + builder.id
                return <label key={key}>
                  <input type="checkbox" checked={values.builders?.includes(key) ?? true} disabled={disabled || readOnly} onChange={event => {
                    const allowed = values.builders ?? builders.flatMap(({ crew, choices }) => choices.map(agent => crew.nodeId + ':' + agent.id))
                    const next = event.target.checked ? [...allowed, key] : allowed.filter(each => each !== key)
                    edit('builders', baseline.builders === undefined && next.length === builders.flatMap(({ choices }) => choices).length ? undefined : next)
                  }} /> {builder.name}
                </label>
              })}
            </div>)}
          </div>
        }</Setting>
        <Setting {...feedback('mergerBuilds')} hint="Choose when the router sends tasks to the merging computer.">{id =>
          <select id={id} aria-describedby={id + '-hint'} value={values.mergerBuilds} disabled={disabled || readOnly} onChange={event => {
            edit('mergerBuilds', event.target.value as Values['mergerBuilds'])
          }}>
            <option value="last">Only when no other computer can</option>
            <option value="never">Never</option>
            <option value="any">Like any other</option>
          </select>
        }</Setting>
      </>}
    </section>
    <section hidden={section !== 'Board'} className="project-settings-section"><h2>Board</h2>
      <Setting {...feedback('rebalance')} hint="Move ready tasks when their assigned agent is busy.">{id => <input id={id} type="checkbox" checked={values.rebalance} disabled={disabled} onChange={event => edit('rebalance', event.target.checked)} />}</Setting>
      <Setting {...feedback('limit')} hint="New tasks pause when this many tasks need review or twice as many await merge. 0 disables both limits.">{id => <input id={id} ref={reviewLimit} data-review-limit type="number" min={0} max={REVIEW_LIMIT_MAX} disabled={disabled} value={values.limit} onChange={event => edit('limit', event.target.value)} />}</Setting>
      <Setting {...feedback('rounds')} hint="How many reviewer rounds a task gets before it needs help.">{id => <input id={id} type="number" min={1} max={MAX_REVIEW_ROUND_LIMIT} disabled={disabled} value={values.rounds} onChange={event => edit('rounds', event.target.value)} />}</Setting>
      <Setting {...feedback('key')} hint={`Cards show ${baseline.key || 'TASK'}-12`}>{id => <input id={id} value={values.key} maxLength={4} disabled={disabled} onChange={event => edit('key', event.target.value)} />}</Setting>
      <Setting label="Cycles" hint="Closing archives this cycle and starts the next. You will confirm first.">{() => <div className="project-cycle"><span>Cycle {currentCycle?.number ?? 1}</span><button type="button" className="ghost setting-danger" disabled={disabled || readOnly} onClick={onCloseCycle}>Close cycle</button></div>}</Setting>
    </section>
    <section hidden={section !== 'Board'} className="project-settings-section project-stats" aria-labelledby="project-stats-title"><h2 id="project-stats-title">How this cycle is going</h2>
      <ul>{statLines(boardStats(tasks)).map(line => <li key={line}>{line}</li>)}</ul>
    </section>
    <section hidden={section !== 'Name and goal'} className="project-settings-section project-settings-about">
      <h2>Name and goal</h2>
      <p>{project.name}</p>
      <p>{project.goal || 'No goal yet'}</p>
      {!onDevice && about}
    </section>
  </>

  return <div className="project-settings-layout">
    <nav className="project-settings-nav" aria-label="Project settings sections">
      {sections.filter(item => item !== 'Audit' || !onDevice).map(item =>
        <button key={item} type="button" className="ghost" aria-current={section === item ? 'true' : undefined}
          onClick={() => selectSection(item)}>{item}</button>
      )}
    </nav>
    <div className="project-settings-content" ref={content}>
      {actions(true)}
      {report && <p role="status">{report}</p>}
      {panels}
      {actions()}
    </div>
  </div>
}
/**
 * Commands another computer allowed that are not in effect on this computer: waiting for the person, or declined.
 * Each can be approved here, or taken off the shared list.
 */
function SharedCommands({ project, readOnly, disabled }: { project: Project; readOnly: boolean; disabled: boolean }) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const act = async (run: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    setMessage('')
    try {
      await run()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  const api = window.perkos.projects
  const rows = [
    ...(project.allowWaiting ?? []).map(command => ({ command, state: 'Waiting for you' })),
    ...(project.allowDeclined ?? []).map(command => ({ command, state: 'Declined' })),
  ]
  return <Setting label="Commands allowed on another computer" hint="Not in effect on this computer until you approve them. Remove takes a command off the list on every project computer.">{() =>
    <div className="allowed allowed-shared" role="group" aria-label="Commands allowed on another computer">
      {rows.map(({ command, state }) => (
        <span key={command} className="allowed-shared-row">
          <code>{command}</code> <span className="source">{state}</span>
          {!readOnly && <>
            <button type="button" className="folder-link" aria-label={`Approve ${command}`} disabled={disabled || busy}
              onClick={() => void act(() => api.decideAllowed(project.id, [command], true))}>Approve</button>
            <button type="button" className="folder-link" aria-label={`Remove ${command}`} disabled={disabled || busy}
              onClick={() => void act(() => api.removeAllowed(project.id, [command]))}>Remove</button>
          </>}
        </span>
      ))}
      {message && <p className="error-line" role="alert">{message}</p>}
    </div>
  }</Setting>
}

/**
 * The commands the person also lets the project's agents run in Ask first,
 * on every computer of the project: each one with any arguments.
 */
function AllowedCommands({ allow, adding, setAdding, onChange, readOnly, disabled }: {
  allow: string[]; adding: string | undefined; setAdding: (value?: string) => void
  onChange: (commands: string[]) => void; readOnly: boolean; disabled: boolean
}) {
  return (
    <div className="allowed" role="group" aria-label="Also allowed in Ask first">
      {allow.map(command => (
        <span key={command} className="allowed-chip" title={`Agents may run ${command} with any arguments, without asking`}>
          <code>{command}</code>
          {!readOnly && <button type="button" aria-label={`Stop allowing ${command}`} disabled={disabled} onClick={() => onChange(allow.filter(each => each !== command))}><X size={11} aria-hidden="true" /></button>}
        </span>
      ))}
      {readOnly ? (allow.length === 0 ? <span className="source">None</span> : null) : adding === undefined
        ? <button type="button" className="folder-link allowed-add" disabled={disabled} onClick={() => setAdding('')} title="Let the agents run one more command in Ask first, such as npm run e2e">+ Allow a command</button>
        : (
          <form className="allowed-form" onSubmit={event => { event.preventDefault(); if (!disabled && adding.trim() !== '') { onChange([...allow, adding]); setAdding(undefined) } }}>
            <input autoFocus disabled={disabled} value={adding} placeholder="npm run e2e" aria-label="Command to allow" onChange={event => setAdding(event.target.value)} />
            <button type="submit" className="folder-link" disabled={disabled}>Allow</button>
          </form>
        )}
    </div>
  )
}
