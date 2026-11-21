import type { AgentConnection } from '../../shared/agent-setup'
import { LINK_ACTIONS, type LinkPermissionDraft } from '../../shared/contract'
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
      bots: { list: async () => [{ id: 'builder', name: 'Builder' }, { id: 'reviewer', name: 'Reviewer' }] },
      projects: { list: async () => [{ id: 'runtime', name: 'Runtime changes' }] },
      remote: { invite: async (address: string, permission: LinkPermissionDraft) => {
        const code = '042917'
        const fingerprint = '07C5-A6F2-D320-1B4F'
        return { id: 'example-invitation', code, fingerprint, expiresAt: Date.now() + 570_000,
          permission: { ...permission, completed: 0, givenAt: Date.now(), givenBy: 'Ana' },
          text: 'perkos-link://invite?' + new URLSearchParams({ address, code, fingerprint }) }
      }, linkRequests: async () => new URLSearchParams(location.search).has('linkRequest') ? [{
        id: 'joining', name: 'Workshop Mac', system: 'macOS', version: '0.1.1236',
        address: '100.92.18.42', network: 'Private overlay network', requestedAt: Date.now(),
        fingerprint: '56E9-D81A-390B-05D2', permissionSource: 'invitation',
        permission: { agents: ['agent'], projects: ['project'], may: ['see state', 'assign tasks'],
          until: new Date(2026, 10, 27).getTime(), taskLimit: 10 },
      }] : [], status: async () => ({
        fingerprint: '07C5-A6F2-D320-1B4F', enabled: true, port: 3170, reach: 'network', urls: ['http://studio.local:3170/'],
        devices: [
          { id: 'phone', name: 'Ana’s phone', online: true, pairedAt: Date.now(), scope: 'act' },
          { id: 'studio', name: 'Studio', invitationId: '1cf27df4-8d90-4f09-a802-a33ac2bb8ee8', lastSeenAt: Date.now(), fingerprint: '56E9-D81A-390B-05D2', online: true, pairedAt: Date.now(), computer: true,
            permission: { agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: Date.now(), givenBy: 'Ana' } },
          { id: 'laptop', name: 'Laptop', linkedByAccount: true, fingerprint: 'F408-369D-AB84-7642', lastSeenAt: Date.now() - 3600000, online: false, pairedAt: Date.now(), computer: true,
            permission: { agents: ['agent'], projects: ['project'], may: ['see state', 'assign tasks'], taskLimit: 10, completed: 3, givenAt: Date.now(), givenBy: 'Ana' } },
        ],
      }) },
    },
  })
  return <SettingsShell tab="devices" onTab={() => {}} shot voice
    entries={{ devices: [{ names: ['Your devices'], content: <DevicesSection /> }] }} />
}
