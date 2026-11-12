import { useEffect, useState } from 'react'
import type { HealthComputer, HealthReport } from '../../../shared/contract'

const when = (at: number): string => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/** What one line says about a computer: whether it is there, what it runs and who reviews on it. */
function computerLine(computer: HealthComputer): string {
  const parts = [
    computer.online ? undefined : 'Offline',
    computer.version === undefined ? undefined : `Version ${computer.version}`,
    computer.updatingTo === undefined ? undefined : `Updating to ${computer.updatingTo}`,
    computer.agents === 0 ? 'No agents announced' : `${computer.agents} ${computer.agents === 1 ? 'agent' : 'agents'}`,
    computer.reviewers.length === 0 ? 'No reviewer agent' : `Reviews: ${computer.reviewers.join(', ')}`,
  ]
  return parts.filter(part => part !== undefined).join(' · ')
}

/**
 * Settings, Health, as it reads: each computer of the person, then what kept failing on them, what still happens
 * first with what to do about it.
 */
export function HealthView({ report }: { report: HealthReport }) {
  const open = report.problems.filter(problem => !problem.over)
  return (
    <>
      <section className="settings-section health" aria-labelledby="health-computers">
        <div className="conn-section-head">
          <h3 id="health-computers">Computers</h3>
          <p>{open.length === 0 ? 'Nothing keeps failing on your computers.' : `${open.length} ${open.length === 1 ? 'thing keeps' : 'things keep'} failing. What to do is below.`}</p>
        </div>
        <ul className="health-computers">
          {report.computers.map(computer => {
            const failing = open.filter(problem => problem.nodeId === computer.nodeId).length
            const level = !computer.online || computer.problem !== undefined || computer.updateError !== undefined ? 'off' : failing > 0 ? 'warn' : 'ok'
            return (
              <li key={computer.nodeId} data-level={level}>
                <span className="health-dot" aria-hidden="true" />
                <div className="health-who">
                  <b>{computer.name}{computer.local && <small>This computer</small>}</b>
                  <span>{computerLine(computer)}</span>
                  {computer.problem !== undefined && <span className="health-trouble">{computer.problem}</span>}
                  {computer.updateError !== undefined && <span className="health-trouble">Its last update failed: {computer.updateError}</span>}
                </div>
                <span className="health-count">{failing === 0 ? 'Fine' : `${failing} ${failing === 1 ? 'problem' : 'problems'} now`}</span>
              </li>
            )
          })}
        </ul>
      </section>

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
                  <small>{problem.over ? 'Has not come back' : 'Still happening'} · {when(problem.at)} · version {problem.version}{problem.times > 1 ? ` · told in ${problem.times} versions` : ''} · {problem.projects.join(', ')}</small>
                </li>
              ))}
            </ul>
          )}
      </section>
    </>
  )
}

/** Settings, Health: loads the report and keeps it fresh while the tab shows. */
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
  return <HealthView report={report} />
}
