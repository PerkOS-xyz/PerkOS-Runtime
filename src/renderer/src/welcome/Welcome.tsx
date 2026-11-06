import logoName from '../assets/logo-name.png'
import sparkyTeam from '../assets/sparky-team.webp'

const CHECKS = ['No account needed', 'Keys stay encrypted on this computer', 'They draft. You approve.']

/**
 * The first screen, also shown while the app checks for a model: Sparky and
 * the team, as in PerkOS Runtime. With a model it moves on by itself; without
 * one it offers the setup.
 */
export function Welcome({ phase, onStart }: { phase: 'checking' | 'ready' | 'setup'; onStart: () => void }) {
  return (
    <main className="hero">
      <div className="hero-copy">
        <img className="hero-mark" src={logoName} alt="PerkOS" />
        <span className="hero-kicker">PerkOS Agent</span>
        <h1 className="hero-title">
          Hi, I&apos;m Sparky.
          <span>Let&apos;s get your team thinking.</span>
        </h1>
        <p className="hero-sub">
          Your agents live on this computer. They need a model to think with: one that runs right here, or a free one online. I&apos;ll help you pick.
        </p>
        <div className="hero-cta">
          {phase === 'setup'
            ? (
              <>
                <button type="button" className="pill" autoFocus onClick={onStart}>Get started <span aria-hidden="true">→</span></button>
                <p className="hero-status">No model yet. It takes a minute, and you can start for free.</p>
              </>
            )
            : (
              <div className="hero-status" role="status">
                <div className="hero-wait" aria-hidden="true"><i /></div>
                {phase === 'ready' ? 'Your team is ready.' : 'Checking this computer…'}
              </div>
            )}
        </div>
        <ul className="hero-checks">
          {CHECKS.map(check => (
            <li key={check}>
              <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
              {check}
            </li>
          ))}
        </ul>
      </div>
      <div className="hero-stage" aria-hidden="true">
        <div className="hero-glow" />
        <img className="hero-team" src={sparkyTeam} alt="" width={1600} height={800} draggable={false} />
      </div>
    </main>
  )
}
