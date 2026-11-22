import { Palette } from 'lucide-react'
import { ThemesSection } from './settings/ThemesSection'

export function ThemesPage({ shot = false }: { shot?: boolean }) {
  return <main className="stage settings" data-shot-ready={shot || undefined}>
    <header className="stage-head">
      <span className="head-tile"><Palette aria-hidden="true" /></span>
      <h1>Themes</h1>
    </header>
    <div className="settings-body">
      <ThemesSection />
    </div>
  </main>
}
