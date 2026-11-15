import type { StartupCheck } from '../../../shared/contract'
import logoName from '../assets/logo-name.png'
import sparkyTeam from '../assets/sparky-team.webp'

const CHECKS = ['No account needed', 'Keys stay encrypted on this computer', 'They draft. You approve.']

/**
 * The first screen, also shown while the app checks for a model: Sparky and
 * the team, as in PerkOS Runtime, with a loading line. When the line is full
 * the app moves on by itself: to Home, or the first time to Sparky's questions.
 */
export function Welcome({ phase, duration, running, checks }: {
  phase: 'checking' | 'ready'
  /** How long the loading line takes to fill, in milliseconds. */
  duration: number
  /** The line fills only once the window is on screen. */
  running: boolean
  /** The startup checks, shown while the line fills. */
  checks: StartupCheck[]
}) {
  return (
    <main className="hero">
      <div className="hero-copy">
        <img className="hero-mark" src={logoName} alt="PerkOS" />
        <span className="hero-kicker">PerkOS Runtime</span>
        <h1 className="hero-title">
          Hi, I&apos;m Sparky.
          <span>Let&apos;s get your team thinking.</span>
        </h1>
        <p className="hero-sub">
          Your agents live on this computer. They need a model to think with: one that runs right here, or a free one online. I&apos;ll help you pick.
        </p>
        <div className="hero-cta">
          <div className="hero-status" role="status">
            <div className="hero-loading" aria-hidden="true" data-running={running} style={{ ['--loading-ms' as string]: `${duration}ms` }}><i /></div>
            <span className="hero-loading-label">{phase === 'ready' ? 'Your team is ready.' : 'Checking this computer for models and agents…'}</span>
          </div>
        </div>
        {checks.length > 0 && (
          <ul className="startup-checks" aria-label="Startup checks">
            {checks.map(check => (
              <li key={check.id} data-state={check.state}>
                <span className="startup-mark" aria-hidden="true">
                  {check.state === 'ok' && <svg viewBox="0 0 16 16"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>}
                  {check.state === 'warn' && '!'}
                </span>
                <span className="startup-text">
                  <span className="startup-label">{check.label}</span>
                  <span className="startup-detail">{check.state === 'waiting' ? 'Waiting…' : check.state === 'running' ? 'Checking…' : check.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {checks.length === 0 && (
        <ul className="hero-checks">
          {CHECKS.map(check => (
            <li key={check}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              {check}
            </li>
          ))}
        </ul>
        )}
      </div>
      <div className="hero-stage" aria-hidden="true">
        <div className="hero-glow" />
        <img className="hero-team" src={sparkyTeam} alt="" width={1600} height={800} draggable={false} />
      </div>
    </main>
  )
}
