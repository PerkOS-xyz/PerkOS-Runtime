export const AGENT_ACCESS_ITEMS = [
  ['read', 'Read a file', 'Choose a runtime with file tools and check its read permissions.'],
  ['edit', 'Edit a file', 'Allow the agent to edit files in the task folder.'],
  ['run', 'Run project check', 'Configure a short project check, install its dependencies and allow the command in Project settings.'],
  ['commit', 'Commit on a branch', 'Check Git identity and commit permissions on this computer.'],
  ['github', 'Reach GitHub', 'Check this computer’s network access to github.com.'],
] as const

export type AgentAccessItem = typeof AGENT_ACCESS_ITEMS[number][0]
export type AgentAccessResult = { at: number; passed: Record<AgentAccessItem, boolean>; folderReady: boolean }

export function readAgentAccess(value: unknown): AgentAccessResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { at, passed, folderReady } = value as Partial<AgentAccessResult>
  if (typeof at !== 'number' || !Number.isFinite(new Date(at).getTime()) || typeof folderReady !== 'boolean' || !passed ||
      !AGENT_ACCESS_ITEMS.every(([key]) => typeof passed[key] === 'boolean')) return undefined
  return { at, folderReady, passed: { read: passed.read, edit: passed.edit, run: passed.run, commit: passed.commit, github: passed.github } }
}

export function agentAccessLines(result: AgentAccessResult): string[] {
  return AGENT_ACCESS_ITEMS.map(([key, label, fix]) => {
    if (result.passed[key]) return label + ' · Passed'
    return label + ' · Failed. ' + (!result.folderReady && key !== 'github' ? 'Choose a project with a usable Git folder on this computer.' : fix)
  })
}

export function agentAccessBlock(result: AgentAccessResult | undefined): string | undefined {
  if (!result) return undefined
  if (!result.folderReady) return 'Access check failed. Choose a project with a usable Git folder on this computer.'
  const { edit, run } = result.passed
  if (!edit && !run) return 'Access check failed for editing files and running the project check.'
  if (!edit) return 'Access check failed for editing files.'
  if (!run) return 'Access check failed for running the project check.'
}
