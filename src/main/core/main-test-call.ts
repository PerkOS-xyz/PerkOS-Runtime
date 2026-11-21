export const MAIN_TEST_CALL = 'projects.checkTestOnMain'
export const MAIN_TEST_RUN_MS = 5 * 60_000

export interface MainTestResult {
  status: 'passed' | 'failed'
  commit: string
  at: number
  load: number[]
  output: string
}

export function isMainTestResult(value: unknown): value is MainTestResult {
  if (!value || typeof value !== 'object') return false
  const run = value as Partial<MainTestResult>
  return (run.status === 'passed' || run.status === 'failed')
    && typeof run.commit === 'string' && /^[a-f0-9]{40,64}$/.test(run.commit)
    && typeof run.at === 'number' && Number.isFinite(run.at) && run.at > 0 && run.at <= 8.64e15
    && Array.isArray(run.load) && run.load.length === 3 && run.load.every(Number.isFinite)
    && typeof run.output === 'string' && run.output.length <= 2000
}
