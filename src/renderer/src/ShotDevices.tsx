import type { AgentConnection } from '../../shared/agent-setup'
import { ConnectAgent } from './settings/ConnectAgent'
import { SettingsTabs } from './settings/SettingsView'

const connection: AgentConnection = {
  launch: async () => ({
    command: '/Applications/PerkOS Bot.app/Contents/MacOS/PerkOS Bot',
    script: '/Applications/PerkOS Bot.app/Contents/Resources/app.asar.unpacked/out/coordinator/index.cjs',
    port: 3170,
  }),
  pair: async () => ({ id: 'example', code: '123456', expiresAt: Date.now() + 120_000 }),
  test: async () => false,
}

export function ShotDevices() {
  return (
    <main className="stage settings" data-shot-ready>
      <header className="stage-head"><h1>Settings</h1></header>
      <SettingsTabs tab="devices" onTab={() => {}} />
      <div className="settings-body">
        <section className="settings-section devices"><ConnectAgent connection={connection} enabled /></section>
      </div>
    </main>
  )
}
