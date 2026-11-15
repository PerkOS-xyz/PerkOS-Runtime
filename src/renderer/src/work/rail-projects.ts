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

