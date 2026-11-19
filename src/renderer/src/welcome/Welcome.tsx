import { useEffect, useRef, useState } from 'react'
import type { StartupCheck } from '../../../shared/contract'
import { buildNumber } from '../../../shared/build-version'
import logoName from '../assets/logo-name.png'
import sparkyHaloArena from '../assets/sparky-splash-01-halo-arena.mp4'
import sparkyEquipo from '../assets/sparky-splash-09-equipo.mp4'
import sparkyTeam from '../assets/sparky-team.webp'

const CHECKS = ['No account needed', 'Keys stay encrypted on this computer', 'They draft. You approve.']
const FADE_MS = 800
const BUFFER_TIMEOUT_MS = 4000
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'

function WelcomeArt({ running, version, onSplashActive }: {
  running: boolean
  version: string | undefined
  onSplashActive?: (active: boolean) => void
}) {
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia?.(REDUCED_MOTION).matches ?? false)
  const [state, setState] = useState<'loading' | 'playing' | 'buffering' | 'fading' | 'still'>('loading')
  const video = useRef<HTMLVideoElement>(null)
  const build = buildNumber(version)
  const active = running && build !== undefined && !reducedMotion && state !== 'still'
  const showPicture = state !== 'playing' && state !== 'buffering'

  useEffect(() => {
    const preference = window.matchMedia?.(REDUCED_MOTION)
    const update = (): void => {
      if (preference === undefined) return
      setReducedMotion(preference.matches)
      if (preference.matches) setState('still')
    }
    update()
    preference?.addEventListener('change', update)
    return () => preference?.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    onSplashActive?.(active)
  }, [active, onSplashActive])

  useEffect(() => {
    if (!active || video.current === null) return
    let mounted = true
    void video.current.play().catch(() => {
      if (mounted) setState('still')
    })
    return () => { mounted = false }
  }, [active])

  useEffect(() => {
    if (!active || state === 'playing') return
    const timer = setTimeout(() => setState('still'), state === 'fading' ? FADE_MS : BUFFER_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [active, state])

  return (
    <div className="hero-stage" aria-hidden="true">
      <div className="hero-glow" />
      <div className="hero-team" data-splash={active ? state : 'still'}>
        {active && (
          <video ref={video} src={build % 2 === 0 ? sparkyHaloArena : sparkyEquipo} poster={sparkyTeam} muted playsInline
            onPlaying={() => setState('playing')}
            onWaiting={() => setState(current => current === 'playing' ? 'buffering' : current)}
            onEnded={() => setState('fading')}
            onError={() => setState('still')} />
        )}
        <img src={sparkyTeam} alt="" width={1600} height={800} draggable={false} data-visible={!active || showPicture} />
      </div>
    </div>
  )
}

/**
 * The first screen, also shown while the app checks for a model: Sparky and
 * the team, as in PerkOS Runtime, with a loading line. When the line is full
 * the app moves on by itself: to Home, or the first time to Sparky's questions.
 */
export function Welcome({ phase, duration, running, checks, version, onSplashActive }: {
  phase: 'checking' | 'ready'
  /** How long the loading line takes to fill, in milliseconds. */
  duration: number
  /** The line fills only once the window is on screen. */
  running: boolean
  /** The startup checks, shown while the line fills. */
  checks: StartupCheck[]
  version?: string | undefined
  onSplashActive?: (active: boolean) => void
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
      <WelcomeArt running={running} version={version} onSplashActive={onSplashActive} />
    </main>
  )
}
