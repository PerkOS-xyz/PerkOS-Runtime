import { Activity, ChartColumn, List } from 'lucide-react'
import type { ReactNode } from 'react'
import type { Bot } from '../../../shared/contract'
import { HealthSection } from '../settings/HealthSection'
import { LogsSection } from '../settings/LogsSection'
import { UsageSection } from '../settings/UsageSection'

const SECTIONS = [
  { id: 'usage', label: 'Usage', Icon: ChartColumn },
  { id: 'health', label: 'Health', Icon: Activity },
  { id: 'logs', label: 'Logs', Icon: List },
] as const

export type ActivityTab = typeof SECTIONS[number]['id']
export const isActivityTab = (tab: string): tab is ActivityTab => SECTIONS.some(section => section.id === tab)

type ActivityNavigation = { tab: ActivityTab; onTab: (tab: ActivityTab) => void }

export function ActivityShell({ tab, onTab, children }: ActivityNavigation & { children: ReactNode }) {
  return <main className="stage">
    <header className="stage-head">
      <span className="head-tile"><Activity aria-hidden="true" /></span>
      <div><h1>Activity</h1></div>
    </header>
    <div className="settings-layout">
      <aside className="settings-rail">
        <nav aria-label="Activity sections">
          {SECTIONS.map(({ id, label, Icon }) => <button key={id} type="button" className="settings-tab"
            aria-current={tab === id ? 'page' : undefined} onClick={() => onTab(id)}>
            <Icon aria-hidden="true" />{label}
          </button>)}
        </nav>
      </aside>
      <div className="settings-body">
        <h2>{SECTIONS.find(section => section.id === tab)?.label}</h2>
        {children}
      </div>
    </div>
  </main>
}

export function ActivityView({ tab, onTab, bots }: ActivityNavigation & { bots: Bot[] }) {
  return <ActivityShell tab={tab} onTab={onTab}>
    {tab === 'usage' ? <UsageSection bots={bots} /> : tab === 'health' ? <HealthSection /> : <LogsSection />}
  </ActivityShell>
}
