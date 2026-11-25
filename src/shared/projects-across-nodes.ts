/**
 * Joining every node's `projects.overview()` by project id, so the window
 * shows one project with chips for every node that works on it, each node's
 * conversations grouped, and the ones with something happening first.
 *
 * Pure functions: no IPC, no React. Called from the window; tested in vitest.
 */
import type { ProjectOverview, ProjectThread } from './contract'

export const FOLDER_WAIT_SUFFIX = ' Choose it in the project’s Folders.'

/** One dot on a project's row. `undefined` nodeId means this computer. */
export interface NodeChip {
  nodeId: string | undefined
  /** The computer's short name: "Mac Studio" from "zkNexus's Mac Studio". */
  short: string
  /** Full name, for the tooltip. */
  name: string
  /** `waiting` beats `working`; otherwise `idle`. */
  state: 'waiting' | 'working' | 'idle'
  /** The node is not reachable now; the chip shows dimmed. Never true for this computer. */
  offline: boolean
  /** Where the project's agents work on that node; none until it chooses a folder there. */
  folder?: string
  folderReady?: boolean
  folderProvisioning?: true
  /** The project's business on that node, whose agents may take its tasks there. */
  orgId: string
}

/** A thread with where it lives, so a click goes to the right node. */
export interface NodeThread extends ProjectThread {
  /** `undefined` means this computer; otherwise the linked node's id. */
  nodeId: string | undefined
  short: string
  nodeName: string
  offline: boolean
}

/** One project across every node that works on it. */
export interface JoinedProject {
  projectId: string
  orgId: string
  name: string
  /** The project folder on this computer, when this computer works on it. */
  folder?: string
  working: boolean
  waiting: number
  waitingSince?: number
  nodes: NodeChip[]
  threads: NodeThread[]
  updatedAt: number
}

/** One linked computer's overview, as the window reads it. */
export interface RemoteOverviews {
  nodeId: string
  nodeName: string
  offline: boolean
  overviews: ProjectOverview[]
}

/** The short name a chip shows: "zkNexus's Mac Studio" becomes "Mac Studio". */
export function shortNodeName(name: string): string {
  const match = /[’']s\s+(.+)$/.exec(name)
  return (match === null ? name : match[1] ?? name).trim()
}

const rankState = (state: NodeChip['state']): number => (state === 'waiting' ? 2 : state === 'working' ? 1 : 0)
const rankThread = (thread: NodeThread): number => (thread.state === 'waiting' ? 2 : thread.state === 'working' ? 1 : 0)

/**
 * Join overviews from this computer and every linked one by project id, so
 * each project row shows one chip per node that works on it and a thread
 * list from all of them. Projects with something waiting come first, then
 * working, then the newest.
 */
export function joinProjectOverviews(input: {
  local: ProjectOverview[]
  localName: string
  remote: RemoteOverviews[]
}): JoinedProject[] {
  const { local, localName, remote } = input
  const projects = new Map<string, JoinedProject>()

  const take = (overview: ProjectOverview, source: { nodeId: string | undefined; name: string; offline: boolean }): void => {
    const existing = projects.get(overview.projectId)
    // Local wins the name and folder; otherwise the first remote.
    const name = source.nodeId === undefined || existing === undefined ? overview.name : existing.name
    const folder = source.nodeId === undefined ? overview.folder : existing?.folder
    const joined: JoinedProject = existing ?? {
      projectId: overview.projectId,
      orgId: overview.orgId,
      name,
      ...(folder === undefined ? {} : { folder }),
      working: false,
      waiting: 0,
      nodes: [],
      threads: [],
      updatedAt: 0,
    }
    if (existing !== undefined) {
      joined.name = name
      if (folder !== undefined) joined.folder = folder
    }
    const waitingHere = overview.waiting > 0
    const workingHere = overview.working > 0
    const chipState: NodeChip['state'] = waitingHere ? 'waiting' : workingHere ? 'working' : 'idle'
    joined.nodes.push({
      nodeId: source.nodeId,
      short: shortNodeName(source.name),
      name: source.name,
      state: chipState,
      offline: source.offline,
      ...(overview.folder === undefined ? {} : { folder: overview.folder }),
      ...(overview.folderProvisioning ? { folderProvisioning: true } : {}),
      ...(overview.folderReady === undefined ? {} : { folderReady: overview.folderReady }),
      orgId: overview.orgId,
    })
    joined.waiting += overview.waiting
    if (waitingHere && overview.waitingSince !== undefined) joined.waitingSince = Math.min(joined.waitingSince ?? Infinity, overview.waitingSince)
    joined.working = joined.working || workingHere
    joined.updatedAt = Math.max(joined.updatedAt, overview.updatedAt)
    for (const thread of overview.threads) {
      joined.threads.push({
        ...thread,
        nodeId: source.nodeId,
        short: shortNodeName(source.name),
        nodeName: source.name,
        offline: source.offline,
      })
    }
    projects.set(overview.projectId, joined)
  }

  // This computer first, so its name and folder win.
  for (const overview of local) take(overview, { nodeId: undefined, name: localName, offline: false })
  for (const source of remote) {
    for (const overview of source.overviews) take(overview, { nodeId: source.nodeId, name: source.nodeName, offline: source.offline })
  }

  const joined = [...projects.values()]
  for (const project of joined) {
    // Chips: this computer first, then by short name. States show in the dot, not the order.
    project.nodes.sort((a, b) => {
      if (a.nodeId === undefined) return -1
      if (b.nodeId === undefined) return 1
      return a.short.localeCompare(b.short)
    })
    // Threads: waiting first, then working, then newest.
    project.threads.sort((a, b) => rankThread(b) - rankThread(a) || b.at - a.at)
  }

  // Projects: waiting first, then working, then newest.
  joined.sort((a, b) => {
    const waiting = Number(b.waiting > 0) - Number(a.waiting > 0)
    if (waiting !== 0) return waiting
    const working = Number(b.working) - Number(a.working)
    if (working !== 0) return working
    return b.updatedAt - a.updatedAt
  })

  return joined
}

/** Which linked nodes do not yet work on this project: offers to adopt it there. */
export function adoptableNodes(project: JoinedProject, every: Array<{ nodeId: string; nodeName: string; offline: boolean }>): Array<{ nodeId: string; nodeName: string; offline: boolean }> {
  const already = new Set(project.nodes.filter(chip => chip.nodeId !== undefined).map(chip => chip.nodeId))
  return every.filter(node => !already.has(node.nodeId))
}

/**
 * A folder written from the home folder, so another computer reads it under its own home:
 * `/Users/ana/Projects/site` becomes `~/Projects/site`, which a Mac, a Linux box or a
 * Windows PC with the same layout finds in its own home.
 * @param folder - a full path on this computer.
 * @param home - this computer's home folder.
 * @returns the path from `~`, or undefined when the folder is not inside the home folder.
 */
export function homeRelative(folder: string | undefined, home: string | undefined): string | undefined {
  if (folder === undefined || home === undefined) return undefined
  const parts = (path: string): string[] => path.split(/[\\/]+/).filter(part => part !== '')
  const base = parts(home)
  const inside = parts(folder)
  if (base.length === 0 || inside.length < base.length) return undefined
  // Windows paths compare without case; others exactly.
  const windows = /^[a-z]:$/i.test(base[0] ?? '')
  const same = (a: string, b: string): boolean => (windows ? a.toLowerCase() === b.toLowerCase() : a === b)
  if (!base.every((part, index) => same(part, inside[index] ?? ''))) return undefined
  const rest = inside.slice(base.length)
  return rest.length === 0 ? '~' : `~/${rest.join('/')}`
}
