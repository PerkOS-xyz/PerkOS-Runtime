import type { ActivityStats } from '../../../shared/activity-stats'
import { formatCheckWait, formatFailures, formatToday, type FailureFix } from '../agents/activityFormat'

export function NodeToday({ stats, offline = false, onFix }: {
  stats: ActivityStats | undefined
  offline?: boolean
  onFix: (fix: FailureFix) => (() => void) | undefined
}) {
  const row = formatToday(stats, offline, Date.now())
  const failures = formatFailures(stats?.today.failures ?? [])
  const checkWait = formatCheckWait(stats?.today.checkWaitMs)
  return <div className="node-today">
    <p>Today · <strong className="activity-done">{row.done}</strong> · {row.rest}{row.asOf === undefined ? null : ` · ${row.asOf}`}</p>
    {failures !== undefined && <p className="activity-failed">{failures.heading}: {failures.causes.map(({ cause, label, count, fix }, index) => {
      const action = fix === undefined ? undefined : onFix(fix)
      return <span key={cause}>{index === 0 ? '' : ', '}{action === undefined
        ? `${label} ${count}`
        : <button type="button" onClick={action}>{label} {count}</button>}</span>
    })}</p>}
    {checkWait !== undefined && <p className="activity-wait">{checkWait}</p>}
  </div>
}
