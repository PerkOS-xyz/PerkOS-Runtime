import type { ConnectionView, CoreEvent, NodeLoadSample, PerkosApi, Profile, RuntimeStatus } from '../../shared/contract'
import { DEFAULT_NOTICE_PREFS } from '../../shared/notice-prefs'
import { DEFAULT_TRUSTED_ROUTES } from '../../shared/model-choice'
import type { SpeechApi } from '../../shared/speech'
import { SettingsView } from './settings/SettingsView'

const shot = new URLSearchParams(location.search).get('shot')
const voiceShot = shot === 'settings-voice-listening' ? 'listening' : shot === 'settings-voice-silent' ? 'silent'
  : shot === 'voice' || shot === 'settings-voice' ? 'idle' : undefined
const updateWaiting = shot === 'settings-updates-waiting'
export const shotSettingsTab = shot === 'settings' || updateWaiting || shot === 'settings-updates-current' ? 'general'
  : shot === 'themes' ? 'themes'
  : shot === 'account' ? 'account'
  : shot === 'settings-computer' || shot === 'settings-computer-held' ? 'computer'
  : shot === 'settings-models' ? 'models'
  : voiceShot ? 'voice'
  : shot === 'settings-profile' ? 'profile'
  : undefined

const noop = () => {}
const done = async () => {}
const profile: Profile = { name: 'Alex Rivera', introduced: true }
const runtimes: RuntimeStatus[] = [
  {
    id: 'builtin', label: 'Built-in model', where: 'On this computer', local: true, state: 'ready',
    detail: 'Qwen3.5 4B is ready.', models: ['qwen3.5-4b'], defaultModel: 'qwen3.5-4b', actions: [],
    builtin: {
      computer: { chip: 'Apple M2 Max', system: 'macOS', arch: 'arm64', appleSilicon: true, memoryGb: 32, budgetGb: 19.2, freeDiskGb: 120 },
      busy: true,
      sections: [],
      models: [
        {
          id: 'gpt-oss-20b', label: 'GPT-OSS 20B', sizeGb: 11.6, haveGb: 4.9, needMemoryGb: 14,
          section: 'regular', source: 'unsloth/gpt-oss-20b-GGUF', tested: true,
          needDiskGb: 8.7, usesGb: 12.4, thinks: true, fitsDisk: true, fitsMemory: true,
          onDisk: false, inUse: false, recommended: true, download: { state: 'running', percent: 42 },
        },
        {
          id: 'qwen3.5-4b', label: 'Qwen3.5 4B', sizeGb: 2.7, haveGb: 2.7, needMemoryGb: 5.3,
          section: 'regular', source: 'unsloth/Qwen3.5-4B-GGUF', tested: true,
          needDiskGb: 0, usesGb: 5.3, thinks: false, fitsDisk: true, fitsMemory: true,
          onDisk: true, inUse: true, recommended: false, loaded: { context: 16384 },
        },
      ],
    },
  },
  {
    id: 'ollama', label: 'Ollama', where: 'On this computer', local: true, state: 'ready',
    detail: 'One local model is available.', models: ['qwen2.5:7b'], defaultModel: 'qwen2.5:7b', actions: [{ id: 'pull', label: 'Download recommended model' }],
  },
  {
    id: 'codex', label: 'Codex', where: 'Your subscription', local: false, subscription: true,
    state: 'needs-setup', detail: 'Sign in to use your plan on this computer.', models: [], defaultModel: '',
    actions: [{ id: 'login', label: 'Sign in', primary: true }, { id: 'check', label: 'Check again' }],
  },
]
const connections: ConnectionView[] = [{
  providerId: 'groq', label: 'Groq', section: 'free', method: 'key',
  summary: 'Use hosted models with a free API key.', state: 'off', models: [],
}]

// The screenshot window has no preload. Provide only the fixture APIs used by these sections.
if (shotSettingsTab !== undefined && !window.perkos) {
  const held = shot === 'settings-computer-held'
  const loadListeners = new Set<(event: CoreEvent) => void>()
  const load: NodeLoadSample = {
    at: Date.now(), cores: 8, cpuBusy: held ? 62 : 28, loadAverage: [2, 2, 2],
    memoryUsedBytes: (held ? 30 : 20) * 1024 ** 3, memoryFreePercent: held ? 7 : 38,
    swapUsedPercent: held ? 89 : 12, diskFreeBytes: 186.4 * 1024 ** 3,
    work: { agents: 1, checks: 0, reviews: 0, merges: 0, queued: 0 },
    limits: { builders: held ? 0 : 2, builderSetting: 2, checks: 2 },
  }
  const api = {
    reports: { dailyHour: async () => 17 },
    notices: { prefs: async () => ({ ...DEFAULT_NOTICE_PREFS, conflicts: false }) },
    nodes: {
      self: async () => ({
        id: 'demo', name: 'Studio Mac', updatesSupported: true, keepLatest: true,
        version: updateWaiting ? '1.4.182' : '1.4.241', latestBuild: 241,
        ...(updateWaiting ? {
          updatingTo: 'abcdef0', updatePending: true,
          updatePendingSince: Date.now() - 48 * 60_000, updateWaitReason: 'merge check' as const,
        } : {}),
      }),
      builderLimit: async () => 2,
      workFolder: async () => ({
        path: '/Users/studio/Library/Application Support', defaultPath: '/Users/studio/Library/Application Support', available: true,
        disks: [
          { path: '/', name: 'Internal disk', internal: true, freeBytes: 36e9, totalBytes: 460e9 },
          { path: '/Volumes/HD', name: 'HD', internal: false, freeBytes: 1.6e12, totalBytes: 2e12 },
        ],
      }),
      watchLoad: async (open: boolean) => {
        if (open) for (const tell of loadListeners) {
          tell({ type: 'nodes/load', local: { latest: load, series: [load], memoryPressure: held }, linked: {} })
        }
      },
    },
    router: { takes: async () => true },
    runtimes: { refresh: done, trustedRoutes: async () => [...DEFAULT_TRUSTED_ROUTES] },
    checks: { slots: async () => ({ setting: 'auto', slots: 2, cores: 8, workers: 2 }) },
    account: { status: async () => ({ canSignIn: true, canSignInWithCode: false, signingIn: false }) },
    diagnostics: { report: done },
    onEvent: (tell: (event: CoreEvent) => void) => {
      loadListeners.add(tell)
      return () => { loadListeners.delete(tell) }
    },
  } satisfies { [Key in keyof PerkosApi]?: Partial<PerkosApi[Key]> }
  window.perkos = api as unknown as PerkosApi

  const speech: SpeechApi = {
    status: async () => ({
      model: 'large', chosen: true, fits: 'large', installed: true, bytes: 620_000_000,
      models: [
        { id: 'large', label: 'Large', about: 'More accurate on a computer with enough memory.', credit: 'Open-source speech model', bytes: 620_000_000, installed: true, kept: 620_000_000 },
        { id: 'small', label: 'Small', about: 'Uses less memory.', credit: 'Open-source speech model', bytes: 105_000_000, installed: false, kept: 0 },
      ],
    }),
    ready: done, pause: done, start: async () => 'demo', pcm: async () => false,
    stop: async () => '', cancel: done, choose: done, remove: done, note: done,
  }
  window.runtimeSpeech = speech
}

export function ShotSettings({ tab = shotSettingsTab }: { tab?: NonNullable<typeof shotSettingsTab> }) {
  return <SettingsView shot voiceShot={voiceShot} tab={tab === 'profile' ? 'account' : tab ?? 'general'} onTab={noop}
    runtimes={runtimes} connections={connections}
    profile={profile} onProfile={noop} onRunSetup={noop} />
}
