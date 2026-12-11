export const AGENT_ACCESS_ITEMS = [
  ['read', 'Read a file', 'Choose a runtime with file tools and check its read permissions.'],
  ['edit', 'Edit a file', 'Allow the agent to edit files in the task folder.'],
  ['run', 'Run project check', 'Configure a short project check, install its dependencies and allow the command in Project settings.'],
  ['commit', 'Commit on a branch', 'Check Git identity and commit permissions on this computer.'],
  ['github', 'Reach GitHub', 'Check this computer’s network access to github.com.'],
] as const

export type AgentAccessItem = typeof AGENT_ACCESS_ITEMS[number][0]
export type AgentAccessResult = {
  at: number
  projectId?: string
  passed: Record<AgentAccessItem, boolean>
  folderReady: boolean
  skipped?: Partial<Record<'run' | 'commit', true>>
}

const FOLDER_FIX = 'Choose a project with a usable folder on this computer.'

export function readAgentAccess(value: unknown): AgentAccessResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { at, projectId, passed, folderReady, skipped } = value as Partial<AgentAccessResult>
  if (typeof at !== 'number' || !Number.isFinite(new Date(at).getTime()) || typeof folderReady !== 'boolean' || !passed ||
      !AGENT_ACCESS_ITEMS.every(([key]) => typeof passed[key] === 'boolean')) return undefined
  const skippedRun = skipped?.run === true
  const skippedCommit = skipped?.commit === true
  return {
    at, folderReady, passed: { read: passed.read, edit: passed.edit, run: passed.run, commit: passed.commit, github: passed.github },
    ...(typeof projectId === 'string' && { projectId }),
    ...(skippedRun || skippedCommit ? { skipped: { ...(skippedRun && { run: true }), ...(skippedCommit && { commit: true }) } } : {}),
  }
}

export function agentAccessLines(result: AgentAccessResult): string[] {
  return AGENT_ACCESS_ITEMS.map(([key, label, fix]) => {
    if (key === 'run' && result.skipped?.run) return label + ' · Skipped. This project has no check configured.'
    if (key === 'commit' && result.skipped?.commit) return label + ' · Skipped. This project folder has no Git repository.'
    if (result.passed[key]) return label + ' · Passed'
    return label + ' · Failed. ' + (!result.folderReady && key !== 'github' ? FOLDER_FIX : fix)
  })
}

/** An access check applies to the folder it tested. Older unscoped results still apply everywhere. */
export function accessCheckForProject(result: AgentAccessResult | undefined, projectId: string): AgentAccessResult | undefined {
  return result?.projectId === undefined || result.projectId === projectId ? result : undefined
}

export function agentAccessBlock(result: AgentAccessResult | undefined): string | undefined {
  if (!result) return undefined
  if (!result.folderReady) return 'Access check failed. ' + FOLDER_FIX
  const { edit } = result.passed
  const run = result.passed.run || result.skipped?.run
  if (!edit && !run) return 'Access check failed for editing files and running the project check.'
  if (!edit) return 'Access check failed for editing files.'
  if (!run) return 'Access check failed for running the project check.'
}
