// Pilot only existing, standalone test files. Source changes and shared test
// infrastructure can affect tests through dependencies outside Vitest's graph.
const pilotFiles = new Set([
  'tests/account-name.test.ts',
  'tests/card-status.test.ts',
])

const workflow = 'main-full-checks.yml'
const freshnessMs = 8 * 60 * 60_000

export interface AffectedTestPlan {
  mode: 'shadow' | 'enforce'
  files: string[]
}

export interface AffectedTestResult {
  mode: AffectedTestPlan['mode']
  files: string[]
  selectedMs: number
  selectedStatus: 'passed' | 'failed' | 'timed-out'
  fullStatus?: 'passed' | 'failed' | 'inconclusive'
}

/** Parse NUL-delimited raw Git diff output, with rename detection disabled. */
export function affectedFiles(raw: string): string[] | undefined {
  const entries = raw.split('\0')
  if (entries.pop() !== '' || entries.length === 0 || entries.length % 2 !== 0) return undefined
  const files = []
  for (let index = 0; index < entries.length; index += 2) {
    const file = entries[index + 1]!
    if (!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(entries[index]!) || !pilotFiles.has(file)) return undefined
    files.push(file)
  }
  return files
}

export async function planAffectedTests(options: {
  mode: string | undefined
  baseName: string
  base: string
  repo: string
  diff: () => Promise<string | undefined>
  github: (args: string[]) => Promise<string>
  now?: () => number
}): Promise<AffectedTestPlan | undefined> {
  const { mode, baseName, base, repo } = options
  if ((mode !== 'shadow' && mode !== 'enforce') || baseName !== 'main') return undefined
  try {
    const raw = await options.diff()
    const files = raw === undefined ? undefined : affectedFiles(raw)
    if (!files) return undefined
    if (mode === 'shadow') return { mode, files }
    const route = `repos/${repo}/actions/workflows/${workflow}/runs?branch=main&event=schedule&per_page=1`
    const { workflow_runs } = JSON.parse(await options.github(['api', route]))
    const run = workflow_runs?.[0]
    if (run?.head_sha !== base || run.head_branch !== 'main' || run.event !== 'schedule' ||
        run.status !== 'completed' || run.conclusion !== 'success') return undefined
    // Use creation time so rerunning an old scheduled job cannot renew it.
    const age = (options.now ?? Date.now)() - Date.parse(run.created_at)
    if (!(age >= 0 && age < freshnessMs)) return undefined
    return { mode, files }
  } catch {
    // Silent: if the diff or scheduled result cannot be verified, use full checks.
    return undefined
  }
}
