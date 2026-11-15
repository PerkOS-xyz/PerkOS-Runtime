import type { JoinedProject } from '../../../shared/projects-across-nodes'

/**
 * What the sidebar shows of the projects: the one that is open, with its computers and conversations, and nothing
 * else. Every project is listed on the Projects page; a list of them all in the sidebar only repeated it.
 */
export function railProjects(projects: JoinedProject[], openProjectId: string | undefined): JoinedProject[] {
  return openProjectId === undefined ? [] : projects.filter(project => project.projectId === openProjectId)
}

/** Projects that live only on linked computers: this computer has no board for them, only their chat there. */
export function projectsElsewhere(projects: JoinedProject[]): JoinedProject[] {
  return projects.filter(project => project.nodes.length > 0 && project.nodes.every(chip => chip.nodeId !== undefined))
}

/**
 * The linked computer on which a project's chat opens: one that is online when there is one, since a chat on a
 * computer that is off shows nothing new.
 */
export function computerToOpen(project: JoinedProject): string | undefined {
  const linked = project.nodes.filter(chip => chip.nodeId !== undefined)
  return (linked.find(chip => !chip.offline) ?? linked[0])?.nodeId
}

/** A computer's name as a card shows it: without the version the window joins to it elsewhere. */
export function bareComputerName(name: string): string {
  return name.split(' \u00b7 ')[0] ?? name
}

