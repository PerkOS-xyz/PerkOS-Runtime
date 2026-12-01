import { SettingRow, SettingSwitch } from './SettingControls'
import { formatBuildVersion } from '../../../shared/build-version'
import { mainThreadWarningText } from '../../../shared/main-thread'
import { useEffect, useState } from 'react'
import type { HealthComputer, HealthDay, HealthReport } from '../../../shared/contract'

const when = (at: number): string => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** What one line says about a computer: whether it is there, what it runs and who reviews on it. */
function computerLine(computer: HealthComputer): string {
  const parts = [
    computer.online ? undefined : 'Offline',
    formatBuildVersion(computer.version),
    computer.updatingTo === undefined ? undefined : 'Updating',
    computer.agents === 0 ? 'No agents announced' : `${computer.agents} ${computer.agents === 1 ? 'agent' : 'agents'}`,
    computer.reviewers.length === 0 ? 'No reviewer agent' : `Reviews: ${computer.reviewers.join(', ')}`,
  ]
  return parts.filter(part => part !== undefined).join(' · ')
}

/** The last day of this computer in sentences: what got done, and what stopped and why. */
export function dayLines(day: HealthDay): string[] {
  const times = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`
  const notStarted = day.reviewsNotStarted ?? 0
  const cancelled = day.reviewsCancelled ?? 0
  if (notStarted + cancelled + day.finished + day.approved + day.sentBack + day.reviewsFailed + day.mergesStopped + day.moved + day.asked === 0) return ['Nothing ran on this computer in the last day.']
  return [
    `Its agents finished ${times(day.finished, 'task', 'tasks')}; ${times(day.approved, 'was', 'were')} approved and ${times(day.sentBack, 'was', 'were')} sent back.`,
    `${times(day.reviewsFailed, 'review', 'reviews')} could not finish and ${times(day.mergesStopped, 'merge', 'merges')} stopped.`,
    ...(notStarted + cancelled > 0 ? [`${times(notStarted, 'review', 'reviews')} did not start and ${times(cancelled, 'was', 'were')} cancelled.`] : []),
    `Sparky moved stuck work ${times(day.moved, 'time', 'times')} by itself and asked you ${times(day.asked, 'time', 'times')}.`,
  ]
}

/**
 * Activity, Health, as it reads: each computer of the person, then what kept failing on them, what still happens
 * first with what to do about it.
 */
export function HealthView({ report, onSave, onWatchdog }: { report: HealthReport; onSave?: () => Promise<boolean>; onWatchdog?: (enabled: boolean) => Promise<void> }) {
  const open = report.problems.filter(problem => !problem.over)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState<string | undefined>()
  const [changingWatchdog, setChangingWatchdog] = useState(false)
  const [watchdogError, setWatchdogError] = useState<string>()
  const crashes = report.crashes ?? []
  return (
    <>
      {report.updateRollback !== undefined && (
        <section className="settings-section health" aria-labelledby="health-update-rollback">
          <div className="conn-section-head">
            <h3 id="health-update-rollback">Update rollback · {when(report.updateRollback.at)}</h3>
            <p>{report.updateRollback.text} The database from the failed update is saved in the data folder under backups.</p>
          </div>
        </section>
      )}
      <section className="settings-section health" aria-labelledby="health-computers">
        <div className="conn-section-head">
          <h3 id="health-computers">Computers</h3>
          <p>{open.length > 0 ? `${open.length} ${open.length === 1 ? 'thing keeps' : 'things keep'} failing. What to do is below.`
            : report.computers.some(computer => computer.disk !== undefined) ? 'Check the disk warnings below.' : 'Nothing keeps failing on your computers.'}</p>
        </div>
        <ul className="health-computers">
          {report.computers.map(computer => {
            const problems = open.filter(problem => problem.nodeId === computer.nodeId).length + Number(computer.disk !== undefined)
            const level = !computer.online || computer.problem !== undefined || computer.updateError !== undefined || computer.disk?.level === 'critical'
              ? 'off' : problems > 0 ? 'warn' : 'ok'
            return (
              <li key={computer.nodeId} data-level={level}>
                <span className="health-dot" aria-hidden="true" />
                <div className="health-who">
                  <b>{computer.name}{computer.local && <small>This computer</small>}</b>
                  <span title={computer.versionCommit}>{computerLine(computer)}</span>
                  {computer.problem !== undefined && <span className="health-trouble">{computer.problem}</span>}
                  {computer.updateError !== undefined && <span className="health-trouble">Its last update failed: {computer.updateError}</span>}
                  {computer.disk !== undefined && <span className="health-trouble">{computer.disk.text}</span>}
                </div>
                <span className="health-count">{problems === 0 ? 'Fine' : `${problems} ${problems === 1 ? 'problem' : 'problems'} now`}</span>
              </li>
            )
          })}
        </ul>
      </section>

      {report.taskFolders !== undefined && (
        <section className="settings-section health" aria-labelledby="health-task-folders">
          <div className="conn-section-head">
            <h3 id="health-task-folders">Task folders on this computer</h3>
          </div>
          <ul className="health-day" style={{ overflowWrap: 'anywhere' }}>
            <li>New task folders go in <b>{report.taskFolders.root}</b>.</li>
            {report.taskFolders.insideData > 0 && <li style={{ color: 'var(--warn)' }}>
              <span role="status">{report.taskFolders.insideData} {report.taskFolders.insideData === 1 ? 'task folder is' : 'task folders are'} still inside the app’s data folder at <b>{report.taskFolders.data}</b>.</span>
            </li>}
          </ul>
        </section>
      )}

      {report.mainThreadWarnings !== undefined && report.mainThreadWarnings.length > 0 && (
        <section className="settings-section health" aria-labelledby="health-main-thread">
          <div className="conn-section-head">
            <h3 id="health-main-thread">Main-thread warnings on this computer</h3>
          </div>
          <ul className="health-crashes">
            {report.mainThreadWarnings.map(warning => (
              <li key={`${warning.at}:${warning.op}`}>
                <b>{mainThreadWarningText(warning)}</b>
                <small>{when(warning.at)}</small>
              </li>
            ))}
          </ul>
        </section>
      )}

      {report.day !== undefined && (
        <section className="settings-section health" aria-labelledby="health-day">
          <div className="conn-section-head">
            <h3 id="health-day">The last day on this computer</h3>
            <p>Counted from its own event log. Each computer keeps its own.</p>
          </div>
          <ul className="health-day">{dayLines(report.day).map(line => <li key={line}>{line}</li>)}</ul>
          {report.day.causes.length > 0 && (
            <table className="usage-table health-causes">
              <caption>Why reviews and merges stopped</caption>
              <thead><tr><th scope="col">Cause</th><th scope="col">Times</th><th scope="col">Tasks</th></tr></thead>
              <tbody>{report.day.causes.map(cause => <tr key={cause.text}><td>{cause.text}</td><td>{cause.count}</td><td>{cause.tasks}</td></tr>)}</tbody>
            </table>
          )}
        </section>
      )}

      <section className="settings-section health" aria-labelledby="health-problems">
        <div className="conn-section-head">
          <h3 id="health-problems">What kept failing</h3>
          <p>Failures that came back several times in an hour, which no single task shows. Sparky tells you about each one once, and settles it when it stops.</p>
        </div>
        {report.problems.length === 0
          ? <p className="usage-empty">Nothing kept failing in your projects.</p>
          : (
            <ul className="health-problems">
              {report.problems.map(problem => (
                <li key={problem.id} data-over={problem.over}>
                  <b>{problem.text}</b>
                  {!problem.over && <span>{problem.fix}</span>}
                  <small>{problem.over ? 'Has not come back' : 'Still happening'} · {when(problem.at)} · version {problem.version}{problem.times > 1 ? ` · told in ${problem.times} versions` : ''}{problem.projects.length > 0 && ` · ${problem.projects.join(', ')}`}</small>
                </li>
              ))}
            </ul>
          )}
      </section>

      {(report.crashes !== undefined || onSave !== undefined) && (
        <section className="settings-section health" aria-labelledby="health-crashes">
          <div className="conn-section-head">
            <h3 id="health-crashes">Crashes on this computer</h3>
            <p>Kept on this computer only; nothing is sent anywhere. The same crash in a newer version counts as one.</p>
          </div>
          {onWatchdog !== undefined && report.watchdogEnabled !== undefined && (
            <SettingRow label="Restart the app when it stops answering or ends by itself" help="Automatically recover from a stopped or unresponsive app.">
              <SettingSwitch label="Restart the app when it stops answering or ends by itself" checked={report.watchdogEnabled} disabled={changingWatchdog} onChange={async on => {
                setChangingWatchdog(true)
                setWatchdogError(undefined)
                try { await onWatchdog(on) } catch (failure) {
                  setWatchdogError(failure instanceof Error ? failure.message : String(failure))
                } finally { setChangingWatchdog(false) }
              }} />
            </SettingRow>
          )}
          {watchdogError !== undefined && <p role="alert">{watchdogError}</p>}
          {crashes.length === 0
            ? <p className="usage-empty">Nothing crashed in the last 30 days.</p>
            : (
              <ul className="health-crashes">
                {crashes.map(crash => (
                  <li key={crash.id} data-kind={crash.kind}>
                    <b>{crash.text}</b>
                    <small>{when(crash.at)} · version {crash.version} · commit {crash.commit.slice(0, 7)}{crash.times > 1 ? ` · ${crash.times} times` : ''}{crash.versions > 1 ? ` in ${crash.versions} versions` : ''}</small>
                  </li>
                ))}
              </ul>
            )}
          {onSave !== undefined && (
            <div className="health-save">
              <button type="button" className="ghost" disabled={saving} onClick={async () => {
                setSaving(true)
                setSaved(undefined)
                try { if (await onSave()) setSaved('Report saved. Share the file by hand with whoever helps you.') } catch (failure) { setSaved(failure instanceof Error ? failure.message : String(failure)) } finally { setSaving(false) }
              }}>Save a report</button>
              <span>{saved ?? 'One file with the journal, the crash list and the versions. Crash dumps stay out: they can hold what was in memory.'}</span>
            </div>
          )}
        </section>
      )}

      {report.errors !== undefined && (
        <section className="settings-section health" aria-labelledby="health-errors">
          <div className="conn-section-head">
            <h3 id="health-errors">Errors on this computer</h3>
            <p>Errors the app survived in the last 24 hours, one row for each kind and place. Repeats are counted.</p>
          </div>
          {report.errors.length === 0
            ? <p className="usage-empty">No errors in the last 24 hours.</p>
            : (
              <ul className="health-crashes">
                {report.errors.map(row => (
                  <li key={`${row.code}\0${row.where}`}>
                    <b>{row.code} · {row.where}</b>
                    <small>{row.count} {row.count === 1 ? 'time' : 'times'}{row.tasks.length > 0 ? ` · ${row.tasks.join(', ')}` : ''} · first {when(row.firstAt)} · last {when(row.lastAt)}</small>
                    {row.message !== '' && <small>{row.message}</small>}
                  </li>
                ))}
              </ul>
            )}
        </section>
      )}
    </>
  )
}

/** Activity, Health: loads the report and keeps it fresh while the tab shows. */
export function HealthSection() {
  const [report, setReport] = useState<HealthReport | undefined>()
  const [error, setError] = useState<string | undefined>()
  useEffect(() => {
    const load = (): void => {
      window.perkos.health.report().then(setReport, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
    }
    load()
    const timer = setInterval(load, 20_000)
    return () => clearInterval(timer)
  }, [])
  if (report === undefined) return <section className="settings-section"><div className="conn-section-head"><h3>Health</h3><p>{error ?? 'Loading…'}</p></div></section>
  // Only this computer's own window saves a report: a phone or browser has no such window.
  const local = 'runtimeLifecycle' in window
  return local ? <HealthView report={report} onSave={() => window.perkos.health.saveReport()} onWatchdog={async enabled => {
    await window.perkos.health.setWatchdog(enabled)
    setReport(current => current && { ...current, watchdogEnabled: enabled })
  }} /> : <HealthView report={report} />
}
