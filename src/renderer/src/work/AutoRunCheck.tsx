import type { AutoRunProblem } from '../../../shared/auto-run-check'

/** What would keep the board from running on its own, shown before it is turned on; Cancel receives initial focus. */
export function AutoRunCheck({ problems, onConfirm, onCancel }: {
  problems: readonly AutoRunProblem[]
  onConfirm: () => void
  onCancel: () => void
}) {
  let settled = false
  const finish = (action: () => void): void => {
    if (settled) return
    settled = true
    action()
  }
  return <dialog className="dialog auto-run-check" aria-labelledby="auto-run-check-title"
    ref={element => { if (element && !element.open) element.showModal() }}
    onCancel={event => { event.preventDefault(); finish(onCancel) }}>
    <h2 id="auto-run-check-title">{problems.length === 1 ? 'One thing would stop the board' : `${problems.length} things would stop the board`}</h2>
    <p>The board can run on its own, but this work would not finish until it is sorted out.</p>
    <ul className="auto-run-problems">
      {problems.map(problem => <li key={problem.text}>
        <strong>{problem.text}</strong>
        <span>{problem.fix}</span>
        {problem.tasks !== undefined && <small>{problem.tasks.slice(0, 8).join(', ')}{problem.tasks.length > 8 ? ` and ${problem.tasks.length - 8} more` : ''}</small>}
      </li>)}
    </ul>
    <div className="dialog-actions">
      <button type="button" className="ghost" autoFocus onClick={() => finish(onCancel)}>Not yet</button>
      <button type="button" className="primary" onClick={() => finish(onConfirm)}>Turn it on anyway</button>
    </div>
  </dialog>
}
