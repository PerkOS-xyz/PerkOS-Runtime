import { ChevronRight, MonitorSmartphone } from 'lucide-react'
import { useState } from 'react'
import type { NodeView } from '../../../shared/contract'
import { adoptableNodes, type JoinedProject, type NodeChip, shortNodeName } from '../../../shared/projects-across-nodes'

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
    ? `This computer${chip.state === 'waiting' ? ' · waits for you' : chip.state === 'working' ? ' · working now' : ''}`
    : `${chip.name}${chip.offline ? ' · offline' : chip.state === 'waiting' ? ' · waits for you' : chip.state === 'working' ? ' · working now' : ''}`
  return (
    <span className="rail-chip" data-local={chip.nodeId === undefined} data-offline={chip.offline} title={title}>
      {chip.nodeId === undefined
        ? <span className="rail-chip-here" aria-hidden="true" />
        : <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />}
      {chip.nodeId !== undefined && <span className="rail-chip-name">{chip.short}</span>}
      <Dot state={chip.state} />
    </span>
  )
}

/**
 * The rail's "Projects across nodes" list: one row per project id, joining
 * this computer's overview and every linked one. Rows open to their threads,
 * from every node, newest first.
 */
export function RailProjects({ projects, nodes, onOpenLocal, onOpenRemote, onAdopt }: {
  projects: JoinedProject[]
  nodes: NodeView[]
  /** Open a thread on this computer: the project, and its chat with that speaker (or the project chat). */
  onOpenLocal: (projectId: string, orgId: string, speaker: string | undefined) => void
  /** Open a thread on a linked node: the remote project chat view. */
  onOpenRemote: (nodeId: string, projectId: string, botId: string | undefined) => void
  /** Ask a linked node to take on this project under the same id. */
  onAdopt: (nodeId: string, project: JoinedProject) => Promise<void>
}) {
  if (projects.length === 0) return null
  return (
    <div className="rail-group rail-projects-group" aria-label="Projects across your computers">
      <div className="rail-group-label"><span>Projects</span><span className="rail-projects-count">{projects.length}</span></div>
      <ul className="rail-projects">
        {projects.map(project => (
          <Row
            key={project.projectId}
            project={project}
            nodes={nodes}
            onOpenLocal={onOpenLocal}
            onOpenRemote={onOpenRemote}
            onAdopt={onAdopt}
          />
        ))}
      </ul>
    </div>
  )
}

/** One project, with its chips and (when open) its threads. */
function Row({ project, nodes, onOpenLocal, onOpenRemote, onAdopt }: {
  project: JoinedProject
  nodes: NodeView[]
  onOpenLocal: (projectId: string, orgId: string, speaker: string | undefined) => void
  onOpenRemote: (nodeId: string, projectId: string, botId: string | undefined) => void
  onAdopt: (nodeId: string, project: JoinedProject) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  /** The node being asked to take the project on, and why the last ask failed. */
  const [adopting, setAdopting] = useState<string | undefined>()
  const [adoptError, setAdoptError] = useState<string | undefined>()
  const adopt = (nodeId: string): void => {
    setAdopting(nodeId)
    setAdoptError(undefined)
    onAdopt(nodeId, project).then(
      () => setAdopting(undefined),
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
    <li className="rail-project" data-open={open} data-waiting={project.waiting} data-working={project.working}>
      <button
        type="button"
        className="rail-project-head"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
      >
        <ChevronRight className="rail-project-twist" aria-hidden="true" />
        <span className="project-mark" aria-hidden="true" />
        <span className="rail-project-name" title={project.name}>{project.name}</span>
        <span className="rail-project-chips">
          {project.nodes.map(chip => <Chip key={chip.nodeId ?? 'local'} chip={chip} />)}
        </span>
      </button>

      {open && (
        <div className="rail-project-body">
          {project.threads.length === 0
            ? <p className="rail-project-empty">No conversations yet.</p>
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
                    <button type="button" className="rail-thread-more" onClick={() => setShowAll(true)}>
                      Show {moreThreads} more
                    </button>
                  </li>
                )}
              </ul>
            )}

          {canAdoptFrom.length > 0 && (
            <div className="rail-project-adopt" aria-label="Work on this project from another computer">
              <span className="rail-project-adopt-head">Also work on it from</span>
              {canAdoptFrom.map(node => (
                <button
                  key={node.nodeId}
                  type="button"
                  className="rail-adopt-link"
                  data-offline={node.offline}
                  disabled={node.offline || adopting !== undefined}
                  onClick={() => adopt(node.nodeId)}
                  title={node.offline ? `${node.nodeName} is offline` : `${node.nodeName} takes this project on and chooses its folder there`}
                >
                  <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />
                  <span>{adopting === node.nodeId ? 'Asking…' : shortNodeName(node.nodeName)}</span>
                </button>
              ))}
              {adoptError !== undefined && <p className="rail-project-error" role="alert">{adoptError}</p>}
            </div>
          )}
        </div>
      )}
    </li>
  )
}
