import type { ProofCaptureRun, TaskProof } from '../../shared/contract'
import type { BrowserCheck, BrowserEvidence, BrowserObservation } from './project-browser'
import { storeProofImage } from './proof'
import { reviewedTree } from './reviewer-merge'

type Captured = BrowserObservation & { check: BrowserCheck; at: number }

/** Keep at most one before/after pair for a build attempt. */
export function browserEvidence(folder: string, dataDir: string, baseline: string): BrowserEvidence & { proof(run: ProofCaptureRun & { runId: string }): Promise<TaskProof[]> } {
  let before: Captured | undefined
  let after: Captured | undefined
  const tree = (): Promise<string> => reviewedTree(folder)
  return {
    tree,
    afterCheck() {
      if (before === undefined) throw new Error('Record the browser defect before editing.')
      return { ...before.check, phase: 'after' }
    },
    record(check, observation) {
      if (observation.png.length > 8 * 1024 * 1024) throw new Error('The browser screenshot exceeds 8 MiB.')
      if (check.phase === 'before') {
        if (before !== undefined) throw new Error('This attempt already has a before check. Use the same check for after.')
        if (observation.tree !== baseline) throw new Error('The files changed before this check. The first capture must use the original worktree.')
        if (observation.matches) throw new Error('The expected text is already visible. Reproduce the defect before capturing it.')
        before = { ...observation, check, at: Date.now() }
        return
      }
      if (before === undefined) throw new Error('Record the browser defect before editing.')
      if (before.path !== observation.path || before.check.selector !== check.selector || before.check.expected !== check.expected) {
        throw new Error('Use the same page, selector and expected text as the before check.')
      }
      if (before.tree === observation.tree) throw new Error('Update the project and reopen the page before recording the fix.')
      after = { ...observation, check, at: Date.now() }
    },
    async proof(run) {
      if (before === undefined) return []
      const { computer } = run
      // Silent: If the current tree cannot be read, mark the after capture as stale.
      const current = after === undefined ? undefined : await tree().catch(() => undefined)
      const lines: TaskProof[] = []
      for (const capture of after === undefined ? [before] : [before, after]) {
        const initial = capture.check.phase === 'before'
        const label = initial ? 'Browser before fix' : 'Browser after fix'
        try {
          const image = await storeProofImage(dataDir, capture.png)
          const stale = !initial && capture.tree !== current
          const note = initial ? 'Reproduced the issue in the browser.'
            : stale ? 'The files changed after this check. Repeat the browser check on the current work.'
            : capture.matches ? 'The expected text appeared in the browser.' : 'The expected text did not appear in the browser.'
          lines.push({ label, at: capture.at, computer, image, note, status: stale || (!initial && !capture.matches) ? 'failed' : 'passed',
            capture: { ...run, browserPhase: capture.check.phase }, ...(stale ? {} : { tree: capture.tree }) })
        } catch {
          lines.push({ label, at: capture.at, computer, note: 'Could not save the browser screenshot.', status: 'failed' })
        }
      }
      if (after === undefined) lines.push({ label: 'Browser after fix', at: Date.now(), computer, status: 'failed', note: 'The agent did not record the browser result after editing.' })
      return lines
    },
  }
}
