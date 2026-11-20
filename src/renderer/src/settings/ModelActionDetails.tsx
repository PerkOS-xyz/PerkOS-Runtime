import type { ReactNode } from 'react'

export function ModelActionDetails({ children, label = 'More actions' }: { children: ReactNode; label?: string }) {
  return <details className="model-action-details">
    <summary>{label}</summary>
    <div className="actions">{children}</div>
  </details>
}
