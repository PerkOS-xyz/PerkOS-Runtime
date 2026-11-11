/** A browser modal keeps focus inside; Cancel receives initial focus. */
export function CloseCycleConfirm({ number, onConfirm, onCancel }: {
  number: number
  onConfirm: () => void
  onCancel: () => void
}) {
  let settled = false
  const finish = (action: () => void): void => {
    if (settled) return
    settled = true
    action()
  }
  return <dialog className="dialog close-cycle-confirm" aria-labelledby="close-cycle-title"
    ref={element => { if (element && !element.open) element.showModal() }}
    onCancel={event => { event.preventDefault(); finish(onCancel) }}>
    <h2 id="close-cycle-title">Close Cycle {number}?</h2>
    <p>Done tasks stay here. Backlog, In progress and Review tasks move to the next cycle.</p>
    <div className="dialog-actions">
      <button type="button" className="ghost" autoFocus onClick={() => finish(onCancel)}>Cancel</button>
      <button type="button" className="primary" onClick={() => finish(onConfirm)}>Close cycle</button>
    </div>
  </dialog>
}
