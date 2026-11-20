import type { AgentConnection } from '../../shared/agent-setup'
import { DevicesSection } from './settings/DevicesSection'
import { SettingsShell } from './settings/SettingsShell'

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
  if (!window.perkos) Object.assign(window, {
    runtimeAgentConnection: connection,
    perkos: {
      onEvent: () => () => {},
      remote: { status: async () => ({
        fingerprint: '07C5-A6F2-D320-1B4F', enabled: true, port: 3170, reach: 'network', urls: ['http://studio.local:3170/'],
        devices: [{ id: 'phone', name: 'Ana’s phone', online: true, pairedAt: Date.now(), scope: 'act' }],
      }) },
    },
  })
  return <SettingsShell tab="devices" onTab={() => {}} shot voice
    entries={{ devices: [{ names: ['Your devices'], content: <DevicesSection /> }] }} />
}
