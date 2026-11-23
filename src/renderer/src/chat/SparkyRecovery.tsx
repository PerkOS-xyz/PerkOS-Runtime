import type { SparkyFailure, SparkyProblem } from '../../../shared/sparky-recovery'

export interface SparkyRecoveryControls {
  openModels?: (kind: SparkyProblem['kind']) => void
  retry?: (requestId: string) => void
}

export function SparkyModelNotice({ problem, controls }: { problem: SparkyProblem; controls?: SparkyRecoveryControls | undefined }) {
  return <p className="home-model" role="status">
    {problem.sentence}{problem.progress !== undefined && <span aria-hidden="true"> {problem.progress}%</span>}
    {' '}<ModelsAction kind={problem.kind} open={controls?.openModels} />
  </p>
}

function ModelsAction({ kind, open }: { kind: SparkyProblem['kind']; open: SparkyRecoveryControls['openModels'] }) {
  const label = kind === 'signed-out' ? 'Sign in under Settings, Models'
    : kind === 'missing' ? 'Install it under Settings, Models'
    : kind === 'too-old' ? 'Update it under Settings, Models'
    : kind === 'no-model' ? 'Choose a model under Settings, Models'
    : 'Open Settings, Models'
  return open === undefined ? <>{label} on the computer running Sparky.</>
    : <button type="button" className="link-button" onClick={() => open(kind)}>{kind === 'no-model' ? 'Choose how I think' : label}</button>
}

export function SparkyRecoveryAction({ failure, requestId, controls }: {
  failure: SparkyFailure
  requestId: string
  controls: SparkyRecoveryControls | undefined
}) {
  const retry = controls?.retry
  if (retry !== undefined && (failure.alternative !== undefined || failure.action === 'retry')) {
    return <button type="button" className="link-button" onClick={() => retry(requestId)}>
      {failure.kind === 'timeout' ? 'Continue' : failure.alternative === undefined ? 'Try again' : `Answer with ${failure.alternative.label} this time`}
    </button>
  }
  return <ModelsAction kind={failure.kind} open={controls?.openModels} />
}
