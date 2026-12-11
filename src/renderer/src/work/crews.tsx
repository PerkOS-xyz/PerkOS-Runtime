import { MonitorSmartphone } from 'lucide-react'
import type { Bot, RuntimeStatus, Task } from '../../../shared/contract'
import { shortNodeName } from '../../../shared/projects-across-nodes'

/** The agents of one computer that works on a project, who can take its tasks. */
export interface Crew {
  /** The project's business on this computer. */
  orgId?: string
  nodeId: string
  /** "Mac Studio" from "zkNexus's Mac Studio". */
  short: string
  name: string
  /** This computer. */
  local: boolean
  offline: boolean
  permissionEnded?: number | undefined
  lastSeenAt?: number
  updatingTo?: string
  updateForcedUntil?: number
  agents: Bot[]
  busyAgents?: ReadonlySet<string>
  runtimes?: readonly Pick<RuntimeStatus, 'id' | 'state'>[]
}

/**
 * @param crews - the project's computers, this one first.
 * @param task - a task.
 * @returns the computer that does the task, or undefined when nobody does yet.
 */
export function crewOf(crews: readonly Crew[], task: Pick<Task, 'ownerNode' | 'agentId'>): Crew | undefined {
  if ((task.agentId ?? '') === '' && (task.ownerNode ?? '') === '') return undefined
  return task.ownerNode === undefined ? crews.find(crew => crew.local) : crews.find(crew => crew.nodeId === task.ownerNode)
}

/**
 * @param crews - the project's computers.
 * @param task - a task.
 * @returns its agent as its computer shows it, when this window can see that computer.
 */
export function agentOf(crews: readonly Crew[], task: Pick<Task, 'ownerNode' | 'agentId'>): Bot | undefined {
  return crewOf(crews, task)?.agents.find(agent => agent.id === task.agentId)
}

/** The short name of the computer that does a task, even one this window is not linked to. */
export function ownerShort(crews: readonly Crew[], task: Pick<Task, 'ownerNode' | 'agentId' | 'ownerName'>): string | undefined {
  const crew = crewOf(crews, task)
  if (crew !== undefined) return crew.local ? 'This computer' : crew.short
  return task.ownerName === undefined ? undefined : shortNodeName(task.ownerName)
}

/**
 * The computer a task runs on, as the rail shows computers: a small diamond
 * for this one, a screen and a short name for a linked one.
 */
export function ComputerChip({ crews, task }: { crews: readonly Crew[]; task: Task }) {
  if (task.agentId === undefined && task.ownerNode === undefined) return null
  const crew = crewOf(crews, task)
  const local = crew?.local === true
  const name = crew?.short ?? ownerShort(crews, task) ?? 'Another computer'
  return (
    <span className="rail-chip board-computer" data-local={local} data-offline={crew?.offline === true} title={local ? `Runs on ${name}` : `Runs on ${crew?.name ?? task.ownerName ?? name}${crew?.offline === true ? ', offline now' : ''}`}>
      {local ? <span className="rail-chip-here" aria-hidden="true" /> : <MonitorSmartphone className="rail-chip-icon" aria-hidden="true" />}
      <span className="rail-chip-name">{name}</span>
    </span>
  )
}
