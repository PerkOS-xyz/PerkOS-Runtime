import { useEffect, useState } from 'react'
import type { Bot, CoreEvent, PerkosApi, UsageReport } from '../../../shared/contract'
import { AgentOrb } from '../avatars/AgentOrb'

function tokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 100_000 ? 0 : 1)}K`
  return String(count)
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * Activity, Usage: the tokens each agent used today against its daily limit,
 * the last seven days by agent and by model, and providers resting after
 * they failed.
 */
export function UsageSection({ bots, api = window.perkos }: { bots: Bot[]; api?: Pick<PerkosApi, 'usage' | 'onEvent'> }) {
  const [report, setReport] = useState<UsageReport | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const load = (): void => {
      api.usage.report().then(setReport, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
    }
    load()
    const off = api.onEvent((event: CoreEvent) => {
      if (event.type === 'turn/done' || event.type === 'runtimes' || event.type === 'bots') load()
    })
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      off()
      clearInterval(timer)
    }
  }, [api])

  if (report === undefined) {
    return <section className="settings-section"><div className="conn-section-head"><h3>Usage</h3><p>{error ?? 'Loading…'}</p></div></section>
  }
  const botOf = (id: string): Bot | undefined => bots.find(bot => bot.id === id)
  const peak = Math.max(1, ...report.week.days.map(day => day.tokens))
  const week = report.week.days.reduce((sum, day) => sum + day.tokens, 0)
  const cooling = report.cooling.filter(item => item.until > now)
  return (
    <>
      <section className="settings-section usage" aria-labelledby="usage-today">
        <div className="conn-section-head">
          <h3 id="usage-today">Today</h3>
          <p>Tokens each agent used since midnight. Local and free models cost nothing; a daily limit keeps an agent from running away. Answers through your own Claude Code, Codex or Grok count against your plan with the vendor, not here.</p>
        </div>
        {report.today.length === 0
          ? <p className="usage-empty">No agent has worked today yet.</p>
          : (
            <ul className="usage-today">
              {report.today.map(row => {
                const bot = botOf(row.botId)
                const share = row.limit === undefined ? undefined : Math.min(1, row.tokens / row.limit)
                return (
                  <li key={row.botId} data-level={share === undefined ? 'none' : share >= 1 ? 'stop' : share >= 0.8 ? 'warn' : 'ok'}>
                    {bot === undefined ? <span className="usage-face" /> : <AgentOrb name={bot.name} role={bot.role} {...(bot.avatar === undefined ? {} : { avatar: bot.avatar })} size={30} />}
                    <div className="usage-who">
                      <b>{bot?.name ?? 'A removed agent'}</b>
                      <span>{tokens(row.tokens)} tokens · {row.turns} {row.turns === 1 ? 'model call' : 'model calls'}{row.limit === undefined ? ' · no limit' : ` of ${tokens(row.limit)}`}</span>
                    </div>
                    {share !== undefined && <span className="usage-meter" aria-label={`${Math.round(share * 100)}% of today's limit`}><i style={{ width: `${Math.round(share * 100)}%` }} /></span>}
                  </li>
                )
              })}
            </ul>
          )}
        {cooling.length > 0 && (
          <ul className="usage-cooling" aria-label="Resting providers">
            {cooling.map(item => (
              <li key={item.label}><span className="usage-cool-dot" /><b>{item.label}</b> is {item.reason}; agents use another provider for {Math.max(0, Math.ceil((item.until - now) / 1000))} s.</li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-section usage" aria-labelledby="usage-week">
        <div className="conn-section-head">
          <h3 id="usage-week">Last seven days</h3>
          <p>{tokens(week)} tokens in all.</p>
        </div>
        <div className="usage-days" role="img" aria-label="Tokens per day, last seven days">
          {report.week.days.map((day, index) => (
            <div key={day.day} className="usage-day" data-today={index === report.week.days.length - 1}>
              <span className="usage-bar" style={{ height: `${Math.max(day.tokens > 0 ? 4 : 0, Math.round((day.tokens / peak) * 100))}%` }} title={`${tokens(day.tokens)} tokens`} />
              <small>{WEEKDAY[new Date(`${day.day}T12:00:00`).getDay()]}</small>
            </div>
          ))}
        </div>
        <div className="usage-tables">
          <UsageTable title="By agent" rows={report.week.agents} />
          <UsageTable title="By model" rows={report.week.models} />
        </div>
      </section>
    </>
  )
}

function UsageTable({ title, rows }: { title: string; rows: UsageReport['week']['agents'] }) {
  return (
    <table className="usage-table">
      <caption>{title}</caption>
      <thead><tr><th scope="col">Name</th><th scope="col">Prompt</th><th scope="col">Output</th><th scope="col">Calls</th></tr></thead>
      <tbody>
        {rows.length === 0
          ? <tr><td colSpan={4} className="usage-empty">Nothing yet.</td></tr>
          : rows.map(row => <tr key={row.key}><td>{row.label}</td><td>{tokens(row.prompt)}</td><td>{tokens(row.output)}</td><td>{row.turns}</td></tr>)}
      </tbody>
    </table>
  )
}
