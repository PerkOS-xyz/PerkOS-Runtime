import { useId, useState } from 'react'
import type { DeskActivationSummary, DeskCard } from '../../../shared/desks'

export function DeskUsage({ desks }: { desks: readonly DeskCard[] }) {
  const id = useId()
  const [rows, setRows] = useState<DeskActivationSummary[]>()
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)

  function toggle(): void {
    setOpen(!open)
    if (open) return
    setRows(undefined)
    setError('')
    void window.perkos.desks.activationSummary().then(setRows, (failure: unknown) => {
      setError(failure instanceof Error ? failure.message : String(failure))
    })
  }

  return <div>
    <button type="button" className="ghost" aria-expanded={open} aria-controls={open ? id : undefined} onClick={toggle}>Desk usage on this computer</button>
    {open && <section id={id} aria-label="Desk activation summary">
      <p className="hint">Created counts projects with a confirmed first task. Activated counts accepted first tasks. Repeated counts activated projects with another accepted task created by a person after activation.</p>
      {error ? <p className="error-line" role="alert">{error}</p> : rows === undefined ? <p role="status">Loading Desk usage…</p>
        : rows.length === 0 ? <p>No projects have a confirmed first task.</p>
          : <table aria-label="Desk usage by version">
            <thead><tr><th scope="col">Desk</th><th scope="col">Version</th><th scope="col">Created</th><th scope="col">Activated</th><th scope="col">Repeated</th></tr></thead>
            <tbody>{rows.map(row => <tr key={`${row.deskId}:${row.version}`}>
              <th scope="row">{desks.find(desk => desk.id === row.deskId)?.name ?? row.deskId}</th>
              <td>{row.version}</td><td>{row.created}</td><td>{row.activated} / {row.created}</td><td>{row.repeated} / {row.activated}</td>
            </tr>)}</tbody>
          </table>}
    </section>}
  </div>
}
