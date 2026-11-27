import { agoText } from '../../../shared/recap'
import type { SparkyCard } from '../../../shared/sparky-status'
import type { ProjectTheme } from '../../../shared/themes'
import { useThemeRevision } from '../theme'

type ThemeChange = NonNullable<Extract<SparkyCard, { kind: 'proposal' }>['rows'][number]['theme']>

function ThemeComparison({ current, proposed }: ThemeChange) {
  useThemeRevision()
  const appearance = window.perkosTheme
  const preference = appearance?.getPreference() ?? 'perkos'
  const personalId = preference === 'system'
    ? appearance?.getSystemTheme(window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') ?? 'perkos'
    : preference
  const personalTheme = appearance?.getCustomTheme(personalId) ?? personalId
  return <>
    <div className="sparky-theme-comparison">
      <ThemeSwatches label="Before" theme={current} personalTheme={personalTheme} />
      <ThemeSwatches label="After" theme={proposed} personalTheme={personalTheme} />
    </div>
    {proposed !== null && appearance?.getUseProjectThemes() === false &&
      <p>Use project themes is off. The project theme will be saved and your window will keep its current appearance.</p>}
    {proposed !== null && preference === 'high-contrast' &&
      <p>Your High contrast choice overrides the project theme.</p>}
    {proposed !== null && preference === 'system' &&
      <p>Your Match the system choice overrides the project theme.</p>}
  </>
}

function ThemeSwatches({ label, theme, personalTheme }: { label: string; theme: ProjectTheme | null; personalTheme: ProjectTheme }) {
  const palette = theme ?? personalTheme
  const appearance = window.perkosTheme
  const name = typeof palette === 'string' ? appearance?.themes[palette]?.label ?? palette : palette.name
  return <div className="sparky-theme-side">
    <strong>{label}</strong>
    <span>{theme === null ? 'No project theme (' + name + ')' : name}</span>
    <div className="theme-preview sparky-theme-swatches" aria-hidden="true"
      data-theme={typeof palette === 'string' ? palette : undefined}
      data-theme-scheme={typeof palette === 'string' ? undefined : palette.scheme}
      style={typeof palette === 'string' ? undefined : appearance?.cssTokens(palette)}>
      {['--bg', '--surface', '--bg-raised', '--text', '--ember'].map(token =>
        <span key={token} style={{ backgroundColor: `var(${token})` }} />)}
    </div>
  </div>
}

export function ProposalCard({ proposal: { intro, rows, unavailableReason, missingProjects, retryResult }, at, active, blockedReason, onDecision, onRetryProject, retryingProject, pinned = false, notification = false, project = false, busy = false }: {
  proposal: Extract<SparkyCard, { kind: 'proposal' }>
  at: number
  active: boolean
  pinned?: boolean
  notification?: boolean
  project?: boolean
  busy?: boolean
  blockedReason: string | undefined
  onDecision: (accept: boolean) => void
  onRetryProject?: ((projectId: string) => void) | undefined
  retryingProject?: string | undefined
}) {
  const introduction = intro !== '' && <div className="sparky-proposal-text">{intro}</div>
  const actions = <ul className="sparky-block">
    {rows.map((row, index) => <li className="sparky-proposal-row" key={index}>
      {row.details.length === 0 ? row.label : <details open={row.setting}>
        <summary>{row.label}</summary>
        {row.theme === undefined
          ? row.details.map((detail, at) => <p className="sparky-proposal-text" key={at}>{detail}</p>)
          : <ThemeComparison {...row.theme} />}
      </details>}
    </li>)}
  </ul>
  const label = project ? 'Proposed project' : pinned ? 'Pinned proposal' : 'Proposed actions'
  const reason = active ? blockedReason : unavailableReason
  // Calculate the age when the card renders so saved proposals stay idle between updates.
  const age = agoText(at, Date.now())
  return <>
    {!pinned && introduction}
    <section className={pinned ? 'sparky-card sparky-pinned-proposal' : 'sparky-card'} aria-label={label}>
      <div className="sparky-card-head">{label}<time dateTime={new Date(at).toISOString()}>{age}</time></div>
      {pinned ? <div className="sparky-pinned-details" tabIndex={0}>{introduction}{actions}</div> : actions}
      {retryResult !== undefined && <p className="sparky-proposal-blocked" role="status">{retryResult}</p>}
      {active && onRetryProject !== undefined && missingProjects?.map(({ projectId, name }) =>
        <div className="sparky-proposal-buttons" key={projectId}>
          <button type="button" className="ghost" disabled={blockedReason !== undefined} onClick={() => onRetryProject(projectId)}>
            {retryingProject === projectId ? `Retrying ${name}…` : `Retry ${name}`}
          </button>
        </div>)}
      {reason !== undefined && <p className="sparky-proposal-blocked" role="status">{reason}</p>}
      {active && <div className="sparky-proposal-buttons">
        {(!project || blockedReason === undefined) && <button type="button" className="primary" disabled={busy || blockedReason !== undefined} onClick={() => onDecision(true)}>{project ? busy ? 'Creating…' : 'Create' : 'Do it'}</button>}
        <button type="button" className="ghost" disabled={busy || (!project && blockedReason !== undefined)} onClick={() => onDecision(false)}>{project ? 'Open in wizard' : notification ? 'Dismiss' : 'Cancel'}</button>
      </div>}
    </section>
  </>
}
