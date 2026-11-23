import type { CSSProperties } from 'react'
import { Circle, House, PanelsTopLeft } from 'lucide-react'
import type { ThemeFile, ThemeTemplate } from '../../../shared/themes'
import sparkyHead from '../avatars/sparky-head.webp'
import { themePreviewScope } from '../ThemePreview'
import { useThemeImage } from '../theme'

const cards = [
  { status: 'Done', icon: '✓', task: 'Review copy' },
  { status: 'Waiting', icon: '◷', task: 'Approve assets' },
  { status: 'Failed', icon: '!', task: 'Check preview' },
]

export function ThemeStudioPreview({ draft, palette }: { draft: ThemeTemplate; palette?: ThemeFile }) {
  const { colors } = draft
  const logo = useThemeImage(draft.logo)
  const avatar = useThemeImage(draft.sparky)
  const network = draft.networkHeader
  const mark = useThemeImage(network?.logo)
  const scope = themePreviewScope(palette)
  const stops = colors.gradient ?? [colors.primary, colors.primary]
  // Keep showing the current swatches while a contrast failure prevents compilation.
  const style = scope.style ?? {
    '--bg': colors.background,
    '--surface': colors.surface,
    '--text': colors.text,
    '--accent-fill': colors.primary,
    '--sparky': colors.secondary,
    '--ok': colors.success,
    '--warn': colors.warning,
    '--danger': colors.danger,
    '--bar-fill': colors.bar ?? colors.surface,
    '--brand-gradient': 'linear-gradient(90deg, ' + stops.join(', ') + ')',
  } as CSSProperties
  return <section className="theme-studio-panel">
    <h4>Live preview</h4>
    <div className="theme-preview theme-studio-sample" data-theme-scheme={draft.scheme} style={style}>
      <header className="theme-studio-bar">
        {logo ? <img src={logo} alt="" /> : <span className="theme-studio-mark" aria-hidden="true" />}
        <strong>Launch board</strong>
      </header>
      {network && <div className="theme-studio-network">
        {mark && <img src={mark} alt="" />}
        <strong>{network.name}</strong>
        {network.notices.map((notice, index) => <p key={index}>{notice}</p>)}
      </div>}
      <div className="theme-studio-scene">
        <div className="theme-studio-rail" aria-hidden="true">
          <House size={15} /><PanelsTopLeft size={15} /><Circle size={15} />
        </div>
        <div className="theme-studio-content">
          <h5>Board</h5>
          <div className="theme-studio-board">
            {cards.map(({ status, icon, task }) => <div className="theme-studio-card" key={status}>
              <strong data-status={status}><span aria-hidden="true">{icon}</span> {status}</strong>{task}
            </div>)}
          </div>
          <div className="theme-studio-chat">
            <h5>Chat with Sparky</h5>
            <div className="theme-studio-message">
              <img src={avatar ?? sparkyHead} alt="" />
              <div className="theme-studio-card"><strong>Sparky</strong><p>The board is ready for review.</p></div>
            </div>
            <p className="theme-studio-card theme-studio-reply">I’ll check the assets first.</p>
            <div className="theme-studio-card theme-studio-composer">
              <span>Message Sparky…</span><b>Send</b>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
}
