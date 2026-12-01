import type { RunAssignment } from '../../../shared/work-assignments'
import { ArrowLeft, FolderOpen, MonitorSmartphone } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { FolderInfo, NodeView, Org, ProjectFolderJob, ProjectFolderPreview } from '../../../shared/contract'
import { adoptableNodes, FOLDER_WAIT_SUFFIX, homeRelative, type JoinedProject, type NodeChip, shortNodeName } from '../../../shared/projects-across-nodes'
import { folderInfo, FolderPathField } from '../chat/FolderPath'
import { useOnDevice } from '../remote/device'

import type { Task } from '../../../shared/contract'
import type { Crew } from './crews'
import { projectComputers } from '../../../shared/project-computers'
import { ProjectComputers, computerCounts, teamTotals } from './ProjectComputers'
import { railProjects } from './rail-projects'
import { BOARD_POLL_MS } from './activity-store'

/** How many threads a row shows before "Show more". */
const THREADS_SHOWN = 5

/** The dot on a chip, same palette as nodes and agents. */
function Dot({ state }: { state: NodeChip['state'] }) {
  return <i className="rail-chip-dot" data-state={state} aria-hidden="true" />
}

/**
 * A chip for one node a project lives on: a small round for this computer,
 * a monitor icon with the short name for a linked one. The dot colours say
 * what happens there now; an offline chip shows dimmed.
 */
function Chip({ chip }: { chip: NodeChip }) {
  const title = chip.nodeId === undefined
    ? `${chip.name}${chip.state === 'waiting' ? ' · waits for you' : chip.state === 'working' ? ' · working now' : ''}`
    : `${chip.name}${chip.offline ? ' · offline' : chip.state === 'waiting' ? ' · waits for you' : chip.state === 'working' ? ' · working now' : ''}`
  return (
    <span className="rail-chip" data-local={chip.nodeId === undefined} data-offline={chip.offline} title={title}>
      {chip.nodeId === undefined
        ? <span className="rail-chip-here" aria-hidden="true" />
        : <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />}
      <span className="rail-chip-name">{chip.short}</span>
      {chip.state !== 'waiting' && <Dot state={chip.state} />}
    </span>
  )
}

/**
 * The open project in the sidebar: its board and chat, its conversations on
 * every computer it lives on, newest first, and where its agents work on each.
 * With no project open the sidebar lists none: they are on the Projects page.
 */
export function RailProjects({ tasks = [], work = [], crews = [], projects, orgs = [], nodes, onOpenLocal, onOpenRemote, onAdopt, openProjectId, onAllProjects, onBoard, sparkyUnread = {}, onSparky }: {
  tasks?: readonly Task[]
  work?: readonly RunAssignment[]
  crews?: readonly Crew[]
  openProjectId?: string
  onAllProjects: () => void
  onBoard: (project: JoinedProject) => void
  /** The person's businesses; a row names its business when there is more than one. */
  orgs?: Org[]
  projects: JoinedProject[]
  nodes: NodeView[]
  /** Open a thread on this computer: the project, and its chat with that speaker (or the project chat). */
  onOpenLocal: (projectId: string, orgId: string, speaker: string | undefined) => void
  /** Open a thread on a linked node: the remote project chat view. */
  onOpenRemote: (nodeId: string, projectId: string, botId: string | undefined) => void
  /** Ask a linked node to take on this project under the same id. */
  onAdopt: (nodeId: string, project: JoinedProject) => Promise<void>
  /** Sparky's messages each project's own chat with him has that the person did not read. */
  sparkyUnread?: Record<string, number>
  /** Open the project with Sparky beside its board. */
  onSparky?: (project: JoinedProject) => void
}) {
  // This computer's home and picker: a folder chosen here suggests the same place, from ~, on another computer.
  const [here, setHere] = useState<FolderInfo | undefined>()
  useEffect(() => {
    folderInfo().then(setHere, () => undefined)
  }, [])
  if (openProjectId === undefined) return null
  const listed = railProjects(projects, openProjectId)
  return (
    <div className="rail-group rail-projects-group" aria-label="The open project">
      <button type="button" className="rail-tab" onClick={onAllProjects} aria-label="All projects" title="All projects"><ArrowLeft aria-hidden="true" /><span>All projects</span></button>
      <ul className="rail-projects">
        {listed.map(project => (
          <Row
            key={project.projectId}
            project={project}
            tasks={tasks} work={work} crews={crews}
            {...(orgs.length > 1 ? { business: orgs.find(org => org.id === project.orgId)?.name ?? project.orgId } : {})}
            focused={openProjectId === project.projectId}
            onBoard={onBoard}
            nodes={nodes}
            here={here}
            onOpenLocal={onOpenLocal}
            onOpenRemote={onOpenRemote}
            onAdopt={onAdopt}
            unread={sparkyUnread[project.projectId] ?? 0}
            {...(onSparky === undefined ? {} : { onSparky })}
          />
        ))}
      </ul>
    </div>
  )
}

/** One project, with its chips and (when open) its threads. */
function Row({ tasks, work, crews, project, business, focused, onBoard, nodes, here, onOpenLocal, onOpenRemote, onAdopt, unread, onSparky }: {
  tasks: readonly Task[]
  work: readonly RunAssignment[]
  crews: readonly Crew[]
  /** The project's business, named when the person has more than one. */
  business?: string
  focused: boolean
  onBoard: (project: JoinedProject) => void
  project: JoinedProject
  nodes: NodeView[]
  here: FolderInfo | undefined
  onOpenLocal: (projectId: string, orgId: string, speaker: string | undefined) => void
  onOpenRemote: (nodeId: string, projectId: string, botId: string | undefined) => void
  onAdopt: (nodeId: string, project: JoinedProject) => Promise<void>
  unread: number
  onSparky?: (project: JoinedProject) => void
}) {
  // Only the open project is listed, and it always shows what is in it.
  const open = focused
  const teamProject = { id: project.projectId, orgId: project.orgId }
  const totals = teamTotals(projectComputers(teamProject, tasks, work, crews))
  const folderHolds = [...new Set(tasks.filter(task => task.projectId === project.projectId)
    .flatMap(task => task.waitNotice?.endsWith(FOLDER_WAIT_SUFFIX) ? [task.waitNotice] : []))]
  const label = business === undefined ? project.name : `${project.name} · ${business}`
  /** The node being asked to take the project on, and why the last ask failed. */
  const [adopting, setAdopting] = useState<string | undefined>()
  const [adoptError, setAdoptError] = useState<string | undefined>()
  /** The node whose folder is being typed; `local` for this computer. */
  const [editing, setEditing] = useState<string | undefined>()
  const adopt = (nodeId: string): void => {
    setAdopting(nodeId)
    setAdoptError(undefined)
    onAdopt(nodeId, project).then(
      () => {
        setAdopting(undefined)
        if (!project.nodes.some(chip => chip.folderProvisioning)) setEditing(nodeId)
      },
      (error: unknown) => {
        setAdopting(undefined)
        setAdoptError(error instanceof Error ? error.message : String(error))
      },
    )
  }
  const [showAll, setShowAll] = useState(false)
  const threads = showAll ? project.threads : project.threads.slice(0, THREADS_SHOWN)
  const moreThreads = project.threads.length - threads.length
  // Linked nodes that could still take this project on; only offered when this computer works on it.
  const localChip = project.nodes.find(chip => chip.nodeId === undefined)
  const canAdoptFrom = localChip === undefined ? [] : adoptableNodes(project, nodes.map(node => ({ nodeId: node.id, nodeName: node.name, offline: node.state !== 'online' })))

  return (
    <li className="rail-project" data-open={open} data-waiting={project.waiting > 0} data-working={project.working}>
      <div className="rail-project-row">
        <button
          type="button"
          className="rail-project-head"
          title={`${label} · ${computerCounts(totals)}`}
          aria-label={label}
          aria-description={project.waiting > 0 ? project.waiting + ' need you' : undefined}
          aria-current={focused ? 'page' : undefined}
          onClick={() => onBoard(project)}
        >
          <span className="rail-needs-you" aria-hidden="true">{project.waiting > 0 ? project.waiting : null}</span>
          <span className="project-mark" aria-hidden="true" />
          <FolderOpen className="rail-project-icon" aria-hidden="true" />
          <span className="rail-team-badge" aria-label={`${totals.working} working`}>{totals.working}</span>
          <span className="rail-project-name" title={label}>{label}</span>
          {/* Which computers it lives on, when there is more than this one: alone, the chip only repeated the computer's name. */}
          {project.nodes.some(chip => chip.nodeId !== undefined) && (
            <span className="rail-project-chips">
              {project.nodes.map(chip => <Chip key={chip.nodeId ?? 'local'} chip={chip} />)}
            </span>
          )}
        </button>
      </div>

      {open && (
        <div className="rail-project-body">
          <button type="button" className="rail-tab" title="Board" onClick={() => onBoard(project)}>Board</button>
          <button type="button" className="rail-tab" title="Project chat" onClick={() => {
            if (localChip !== undefined) onOpenLocal(project.projectId, project.orgId, undefined)
            else {
              const node = project.nodes[0]
              if (node?.nodeId !== undefined) onOpenRemote(node.nodeId, project.projectId, undefined)
            }
          }}>Project chat</button>
          {/* The person's own chat with Sparky lives on this computer, beside the project's board here. */}
          {onSparky !== undefined && localChip !== undefined && (
            <button type="button" className="rail-tab" title={unread > 0 ? `Sparky · ${unread} new` : 'Sparky'} onClick={() => onSparky(project)}>
              Sparky{unread > 0 && <span className="rail-count" aria-label={`${unread} new`}>{unread}</span>}
            </button>
          )}
          {project.threads.length === 0
            ? <p className="rail-project-empty" title="No conversations yet.">No conversations yet.</p>
            : (
              <ul className="rail-threads">
                {threads.map(thread => (
                  <li key={`${thread.nodeId ?? 'local'}:${thread.chatId}`}>
                    <button
                      type="button"
                      className="rail-thread"
                      data-offline={thread.offline}
                      onClick={() => {
                        if (thread.nodeId === undefined) onOpenLocal(project.projectId, project.orgId, thread.botId)
                        else onOpenRemote(thread.nodeId, project.projectId, thread.botId)
                      }}
                      title={thread.nodeId === undefined ? `${thread.title} · this computer` : `${thread.title} · ${thread.nodeName}${thread.offline ? ' (offline)' : ''}`}
                    >
                      <Dot state={thread.state === 'waiting' ? 'waiting' : thread.state === 'working' ? 'working' : 'idle'} />
                      <span className="rail-thread-title">{thread.title}</span>
                      <span className="rail-thread-where">
                        {thread.nodeId === undefined
                          ? <span className="rail-chip-here" aria-hidden="true" />
                          : (
                            <>
                              <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />
                              <span>{thread.short}</span>
                            </>
                          )}
                      </span>
                    </button>
                  </li>
                ))}
                {moreThreads > 0 && (
                  <li>
                    <button type="button" className="rail-thread-more" title={`Show ${moreThreads} more`} onClick={() => setShowAll(true)}>
                      Show {moreThreads} more
                    </button>
                  </li>
                )}
              </ul>
            )}

          <ProjectComputers key={project.projectId} project={teamProject} tasks={tasks} work={work} crews={crews} />

          <Folders holds={folderHolds} project={project} nodes={nodes} here={here} editing={editing} onEdit={setEditing} />

          {canAdoptFrom.length > 0 && (
            <div className="rail-project-adopt" aria-label="Work on this project from another computer">
              <span className="rail-project-adopt-head" title="Also work on it from">Also work on it from</span>
              {canAdoptFrom.map(node => (
                <button
                  key={node.nodeId}
                  type="button"
                  className="rail-adopt-link"
                  data-offline={node.offline}
                  disabled={node.offline || adopting !== undefined}
                  onClick={() => adopt(node.nodeId)}
                  title={node.offline ? `${node.nodeName} is offline` : `${node.nodeName} takes this project on; then choose its folder there`}
                >
                  <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />
                  <span>{adopting === node.nodeId ? 'Asking…' : shortNodeName(node.nodeName)}</span>
                </button>
              ))}
              {adoptError !== undefined && <p className="rail-project-error" role="alert" title={adoptError}>{adoptError}</p>}
            </div>
          )}
        </div>
      )}
    </li>
  )
}

/** The last part of a folder's path, which is what the rail has room for. */
const folderName = (folder: string): string => folder.split(/[\\/]/).filter(part => part !== '').pop() ?? folder

/**
 * Where the project's agents work on each node, and a way to choose it from
 * here: this computer's picker, or the path typed for another node, which
 * that node checks. A folder chosen here is offered, from ~, to the others.
 */
function Folders({ holds, project, nodes, here, editing, onEdit }: {
  holds: string[]
  project: JoinedProject
  nodes: NodeView[]
  here: FolderInfo | undefined
  editing: string | undefined
  onEdit: (key: string | undefined) => void
}) {
  const [problem, setProblem] = useState<string | undefined>()
  // A paired phone or browser sees where they work; it is chosen at a computer.
  const onDevice = useOnDevice()
  const local = project.nodes.find(chip => chip.nodeId === undefined)
  const guess = homeRelative(local?.folder, here?.home)
  // A node that just took the project on shows before its overview is read again.
  const pending = editing === undefined || editing === 'local' || project.nodes.some(chip => chip.nodeId === editing)
    ? undefined
    : nodes.find(node => node.id === editing)
  const rows: NodeChip[] = pending === undefined
    ? project.nodes
    : [...project.nodes, { nodeId: pending.id, short: shortNodeName(pending.name), name: pending.name, state: 'idle', offline: pending.state !== 'online', orgId: project.orgId }]
  const keyOf = (chip: NodeChip): string => chip.nodeId ?? 'local'

  const choose = (chip: NodeChip): void => {
    setProblem(undefined)
    if (chip.nodeId === undefined && here?.picker === true) {
      window.perkos.projects.pickFolder(project.projectId).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)))
      return
    }
    onEdit(keyOf(chip))
  }
  const save = async (chip: NodeChip, path: string): Promise<void> => {
    if (chip.nodeId === undefined) await window.perkos.projects.setFolderPath(project.projectId, path)
    else {
      // The other computer checks the path and answers about itself: say which one.
      await window.perkos.nodes.call<string>(chip.nodeId, 'projects.setFolderPath', [project.projectId, path]).catch((error: unknown) => {
        throw new Error(`${chip.name}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    onEdit(undefined)
  }

  return (
    <div className="rail-folders" aria-label="Where its agents work on each computer">
      <span className="rail-project-adopt-head" title="Folders">Folders</span>
      {holds.map(hold => <span key={hold} className="rail-folder-path" data-none="true" role="status">{hold}</span>)}
      <ul>
        {rows.map(chip => (
          <li key={keyOf(chip)} className="rail-folder" data-set={chip.folderReady === true} data-offline={chip.offline}>
            {chip.nodeId === undefined
              ? <span className="rail-chip-here" aria-hidden="true" />
              : <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />}
            <span className="rail-folder-where" title={chip.nodeId === undefined ? 'This computer' : chip.name}>{chip.nodeId === undefined ? 'This computer' : chip.short}</span>
            {!onDevice && <button
              type="button"
              className="rail-folder-change"
              disabled={chip.offline || editing === keyOf(chip)}
              onClick={() => choose(chip)}
              title={chip.offline ? `${chip.name} is offline` : `Choose where the project's agents work on ${chip.nodeId === undefined ? 'this computer' : chip.name}`}
            >
              {chip.folder === undefined ? 'Choose' : 'Change'}
            </button>}
            {!chip.folderProvisioning && chip.folderReady === true && chip.folder !== undefined
              ? <code className="rail-folder-path" title={chip.folder}>{folderName(chip.folder)}</code>
              : !chip.folderProvisioning && <span className="rail-folder-path" data-none="true" title={chip.folder ?? 'Automatic setup requires a verified GitHub origin and a computer that supports it.'}>Choose its folder to receive tasks</span>}
            {chip.folderProvisioning
              ? <CheckoutSetup projectId={project.projectId} chip={chip} canSetUp={!onDevice} />
              : chip.offline && <span className="rail-folder-field" role="status">Offline</span>}
            {!onDevice && !chip.offline && editing === keyOf(chip) && (
              <div className="rail-folder-field">
                <FolderPathField
                  example={chip.nodeId === undefined ? here?.example ?? '~/Projects' : '~/Projects'}
                  current={chip.folder ?? (chip.nodeId === undefined ? undefined : guess)}
                  onChoose={path => save(chip, path)}
                  onCancel={() => onEdit(undefined)}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      {problem !== undefined && <p className="rail-project-error" role="alert" title={problem}>{problem}</p>}
    </div>
  )
}

const space = (bytes: number) => (bytes / 1024 ** 3).toFixed(1) + ' GiB'

function CheckoutSetup({ projectId, chip: { nodeId, name, offline, folderReady, folder }, canSetUp }: {
  projectId: string
  chip: NodeChip
  canSetUp: boolean
}) {
  const [job, setJob] = useState<ProjectFolderJob | undefined>()
  const [preview, setPreview] = useState<ProjectFolderPreview | undefined>()
  const [path, setPath] = useState<string>()
  const [checking, setChecking] = useState(false)
  const [problem, setProblem] = useState<string | undefined>()
  const pending = useRef(false)
  const revision = useRef(0)
  const [readProblem, setReadProblem] = useState(false)
  useEffect(() => {
    revision.current += 1
    setPreview(undefined)
    if (offline || !canSetUp) return
    let current = true
    let polling = false
    const read = async () => {
      if (polling || pending.current) return
      polling = true
      const before = revision.current
      try {
        const state = nodeId === undefined ? await window.perkos.projects.folderJob(projectId)
          : await window.perkos.nodes.call<ProjectFolderJob | undefined>(nodeId, 'projects.folderJob', [projectId])
        if (current && before === revision.current) {
          setJob(state)
          setReadProblem(false)
        }
      } catch {
        if (current && before === revision.current) setReadProblem(true)
      } finally {
        polling = false
      }
    }
    void read()
    const timer = setInterval(() => void read(), BOARD_POLL_MS)
    return () => { current = false; clearInterval(timer) }
  }, [canSetUp, nodeId, offline, projectId])

  const run = async (work: () => Promise<void>) => {
    if (pending.current) return
    pending.current = true
    revision.current += 1
    setChecking(true)
    setProblem(undefined)
    try { await work() }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)) }
    finally { pending.current = false; setChecking(false) }
  }
  const check = (input: string) => run(async () => {
    setPreview(undefined)
    const destination = input.trim() || undefined
    const before = revision.current
    const result = nodeId === undefined ? await window.perkos.projects.folderPreview(projectId, destination)
      : await window.perkos.nodes.call<ProjectFolderPreview>(nodeId, 'projects.folderPreview', destination === undefined ? [projectId] : [projectId, destination])
    if (before === revision.current) setPreview(result)
  })
  const confirm = (consent: string) => run(async () => {
    setPreview(undefined)
    setJob(nodeId === undefined ? await window.perkos.projects.folderStart(projectId, consent)
      : await window.perkos.nodes.call<ProjectFolderJob>(nodeId, 'projects.folderStart', [projectId, consent]))
  })
  const cancel = (id: string) => run(async () => {
    if (nodeId === undefined) await window.perkos.projects.folderCancel(projectId, id)
    else await window.perkos.nodes.call(nodeId, 'projects.folderCancel', [projectId, id])
  })

  const active = job?.state === 'checking' || job?.state === 'cloning' || job?.state === 'verifying'
  const states = { checking: 'Checking', cloning: 'Cloning', verifying: 'Verifying', ready: 'Ready', canceled: 'Canceled', failed: 'Failed', interrupted: 'Interrupted' }
  const retry = job?.state === 'failed' || job?.state === 'canceled' || job?.state === 'interrupted'
  const input = path ?? (retry ? job.destination : '')
  const readyPath = folderReady ? folder : preview?.status === 'ready' ? preview.destination : undefined
  const lastStatus = folderReady ? 'ready' : job !== undefined && job.state !== 'ready' ? states[job.state].toLowerCase() : 'needs setup'
  const offer = preview?.status === 'confirm' ? preview : undefined

  return <div className="rail-folder-field rail-folder-setup">
    {offline ? <p role="status">Offline · Last reported {lastStatus}</p>
      : readyPath !== undefined ? <div role="status">Ready<code>{readyPath}</code></div>
      : job !== undefined && job.state !== 'ready' ? <div role="status">
        {states[job.state]}{active && job.phase ? ` · ${job.phase}` : ''}
        {active && <>
          <code>{job.destination}</code>
          <progress aria-label="Checkout progress" max={100} value={job.percent} />
        </>}
        {job.error && <p>{job.error}</p>}
      </div> : <p role="status">Needs setup</p>}
    {!offline && canSetUp && <>
      {readProblem && <p role="status">Couldn’t read checkout progress on {name}. Check that the computer is reachable and up to date.</p>}
      {active && readyPath === undefined && <button type="button" className="rail-folder-change" disabled={checking} onClick={() => void cancel(job.id)}>Cancel setup</button>}
      {readyPath === undefined && !active && <>
        <label>Destination <input value={input} disabled={checking} placeholder="Default folder on this computer" onChange={event => {
          setPath(event.currentTarget.value)
          setPreview(undefined)
        }} /></label>
        {offer === undefined && <button type="button" className="rail-folder-change" disabled={checking} onClick={() => void check(input)}>
          {checking ? 'Checking…' : retry ? 'Retry setup' : 'Preview checkout'}
        </button>}
        {offer !== undefined && <div>
          <p>{offer.proposal.repository.owner}/{offer.proposal.repository.name}</p>
          <p><code>{offer.proposal.destination}</code></p>
          {offer.volumes?.map(volume => <p key={volume.kind}>{space(volume.availableBytes)} free on {volume.path}</p>)}
          {offer.consent === undefined
            ? <p role="alert">Confirmation is unavailable. Choose the folder manually or preview again.</p>
            : <button type="button" className="rail-folder-change" disabled={checking} onClick={() => void confirm(offer.consent!)}>
              {offer.proposal.action === 'clone' ? `Clone on ${nodeId === undefined ? 'this computer' : name}` : 'Use existing checkout'}
            </button>}
          <button type="button" className="rail-folder-change" disabled={checking} onClick={() => setPreview(undefined)}>Cancel</button>
        </div>}
        {preview?.status === 'blocked' && <p role="alert">{preview.reason === 'occupied'
          ? `${preview.destination} is occupied. Choose another folder.`
          : preview.volumes.map(volume => `${space(volume.availableBytes)} free on ${volume.path}. Free up space to reach ${space(volume.requiredBytes)}.`).join(' ')}</p>}
      </>}
      {problem !== undefined && <p role="alert">{problem}</p>}
    </>}
  </div>
}
