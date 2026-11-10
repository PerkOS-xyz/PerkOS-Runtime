import type { JoinedProject } from '../../../shared/projects-across-nodes'

/** Keep the full list outside a project; never show unrelated projects inside one. */
export function railProjects(projects: JoinedProject[], openProjectId: string | undefined): JoinedProject[] {
  return openProjectId === undefined ? projects : projects.filter(project => project.projectId === openProjectId)
}

