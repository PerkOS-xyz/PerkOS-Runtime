import { stepsLabel, type TaskStep } from '../../../shared/task-steps'

/** Where a task is on its way to Done: one mark per step, the one going on now lit. */
export function TaskSteps({ steps }: { steps: readonly TaskStep[] }) {
  return <ol className="board-card-steps" aria-label={stepsLabel(steps)}>
    {steps.map(step => <li key={step.id} data-state={step.state} title={`${step.label}: ${step.note}`}>{step.label}</li>)}
  </ol>
}
