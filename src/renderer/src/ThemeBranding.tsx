import { useSyncExternalStore } from 'react'
import type { ThemeTemplate } from '../../shared/themes'
import { networkNotices } from '../../shared/trademarks'
import sparkyHead from './avatars/sparky-head.webp'
import { onThemeChange, useThemeImage } from './theme'

export type NetworkHeaderDraft = Omit<NonNullable<ThemeTemplate['networkHeader']>, 'logo'> &
  { logo?: ThemeTemplate['logo'] }

export function useActiveTemplate() {
  return useSyncExternalStore(onThemeChange, () => window.perkosTheme?.getActiveTemplate?.(), () => undefined)
}

export function ThemeLogo({ image, fallback = false }: { image: ThemeTemplate['logo']; fallback?: boolean }) {
  const src = useThemeImage(image)
  return src ? <img className="theme-brand-logo" src={src} alt="" />
    : fallback ? <span className="theme-studio-mark" aria-hidden="true" /> : null
}

export function ThemeSparkyAvatar({ image, className }: { image: ThemeTemplate['sparky']; className?: string }) {
  const src = useThemeImage(image)
  return <img className={className} src={src ?? sparkyHead} alt="" draggable={false} />
}

export function ThemeNotices({ notices }: { notices: readonly string[] }) {
  return notices.length > 0
    ? <div className="theme-notices">{notices.map((notice, index) => <p key={index}>{notice}</p>)}</div>
    : null
}

export function ThemeNetworkHeader({ network }: { network: NetworkHeaderDraft | undefined }) {
  const mark = useThemeImage(network?.logo)
  if (!network || (!network.name.trim() && !mark)) return null
  return <div className="theme-network-header">
    <div className="theme-network-name">
      {mark && <img src={mark} alt="" />}
      <strong>{network.name}</strong>
    </div>
    <ThemeNotices notices={networkNotices(network)} />
  </div>
}
