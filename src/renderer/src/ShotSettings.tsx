import { SettingsView } from './settings/SettingsView'
import { DEFAULT_NOTICE_PREFS } from '../../shared/notice-prefs'

export function ShotSettings({ view }: { view: 'settings' | 'voice' | 'themes' | 'account' }) {
  if (!window.perkos) Object.assign(window, {
    perkos: {
      reports: { dailyHour: async () => 18 },
      notices: { prefs: async () => DEFAULT_NOTICE_PREFS },
      nodes: { self: async () => ({ name: 'Studio' }) },
      checks: { slots: async () => ({ setting: 'auto', slots: 2, cores: 8, workers: 2 }) },
      account: { status: async () => ({ canSignIn: true }) },
      onEvent: () => () => {},
    },
    runtimeSpeech: {
      status: async () => ({
        model: 'small', chosen: true, models: [
          { id: 'small', label: 'Small', about: 'For a computer with little memory.', credit: 'Sherpa ONNX', bytes: 104_253_757, installed: true },
          { id: 'large', label: 'More accurate', bytes: 436_000_000, installed: false },
        ],
      }),
    },
  })
  return <SettingsView shot tab={view === 'settings' ? 'general' : view} onTab={() => {}} runtimes={[]} connections={[]} bots={[]}
    profile={{ name: 'Ana', introduced: true }} onProfile={() => {}} onRunSetup={() => {}} />
}
