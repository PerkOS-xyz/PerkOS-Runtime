import { SpeechSetting } from './SpeechSetting'
import { ComputerUpdateSetting, computerUpdateNames, useComputer } from '../nodes/useComputer'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { DEFAULT_NOTICE_PREFS, NOTICE_KINDS, type NoticeKind } from '../../../shared/notice-prefs'
import type { CheckSlotSetting, CheckSlots, ComputerVersion, ConnectionView, NoticeSettings, Profile, RouteClass, RuntimeStatus } from '../../../shared/contract'
import { isTrustedRoute, ROUTE_CLASSES, ROUTE_CLASS_LABELS } from '../../../shared/model-choice'
import { COMPUTER_NAME_MOST, cleanComputerName } from '../../../shared/computer-name'
import { useOnDevice } from '../remote/device'
import { AccountSection } from './AccountSection'
import { DevicesSection } from './DevicesSection'
import { FreeProviders } from './FreeProviders'
import { RuntimeSection, type CliComparison } from './RuntimeSection'
import { MediaControls } from './MediaControls'
import { ThemesPage } from '../ThemesPage'
import { GlobalThemeSetting } from './ThemesSection'
import { MicrophoneTest, VoiceSample, type VoiceTestShot } from './VoiceTests'
import { ComputerLoadSettings } from './ComputerLoadSettings'

import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { SettingsShell, type SettingsTab } from './SettingsShell'

import { readToastPref, subscribeToastPref, writeToastPref } from '../toast-pref'

const toastLabel = 'Notices inside the app'
const webhookLabel = 'Task notice webhook'
const keepAwakeLabel = 'Keep this computer awake while working'

declare global {
  interface Window {
    runtimePower?: { keepAwake(enabled?: boolean): Promise<boolean> }
  }
}

export type { SettingsTab } from './SettingsShell'

export function SettingsView({ tab, onTab, runtimes, cliComparison, connections, profile, onProfile, onRunSetup, shot, voiceShot, nodes = [] }: {
  shot?: boolean
  voiceShot?: VoiceTestShot
  nodes?: readonly ComputerVersion[]
  tab: SettingsTab
  onTab: (tab: SettingsTab) => void
  runtimes: RuntimeStatus[]
  cliComparison?: CliComparison
  connections: ConnectionView[]
  profile: Profile
  onProfile: (profile: Profile) => void
  onRunSetup: () => void
}) {
  const toastsOn = useSyncExternalStore(subscribeToastPref, readToastPref)
  const [noticeStatus, setNoticeStatus] = useState('')
  const [dailyStatus, setDailyStatus] = useState('')
  const [dailyHour, setDailyHour] = useState<number | null>()
  const [savingDailyHour, setSavingDailyHour] = useState(false)
  useEffect(() => {
    void Promise.resolve().then(() => window.perkos.reports.dailyHour()).then(setDailyHour, () => undefined)
  }, [])
  const saveDailyHour = async (hour: number | null): Promise<void> => {
    setSavingDailyHour(true)
    setDailyStatus('')
    try {
      setDailyHour(await window.perkos.reports.setDailyHour(hour))
    } catch (error) {
      setDailyStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingDailyHour(false)
    }
  }
  const [sendingNotice, setSendingNotice] = useState(false)
  const [noticePrefs, setNoticePrefs] = useState<NoticeSettings>(DEFAULT_NOTICE_PREFS)
  const [savingNoticePrefs, setSavingNoticePrefs] = useState(false)
  const [noticePrefsLoaded, setNoticePrefsLoaded] = useState(false)
  const [noticePrefsError, setNoticePrefsError] = useState('')
  const [webhookDraft, setWebhookDraft] = useState<string>()
  const [webhookSaved, setWebhookSaved] = useState(false)
  const webhookUrl = webhookDraft ?? noticePrefs.webhookUrl ?? ''
  useEffect(() => {
    void Promise.resolve().then(() => window.perkos.notices.prefs())
      .then(setNoticePrefs, () => undefined).finally(() => setNoticePrefsLoaded(true))
  }, [])
  const saveNoticePref = async (id: NoticeKind, on: boolean): Promise<void> => {
    setSavingNoticePrefs(true)
    setNoticePrefsError('')
    setNoticePrefs({ ...noticePrefs, [id]: on })
    try {
      setNoticePrefs(await window.perkos.notices.setPrefs({ [id]: on }))
    } catch (error) {
      setNoticePrefs(noticePrefs)
      setNoticePrefsError(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingNoticePrefs(false)
    }
  }
  const saveWebhook = async (): Promise<void> => {
    setSavingNoticePrefs(true)
    setNoticePrefsError('')
    try {
      setNoticePrefs(await window.perkos.notices.setPrefs({ webhookUrl: webhookUrl.trim() || null }))
      setWebhookDraft(undefined)
      setWebhookSaved(true)
    } catch (error) {
      setNoticePrefsError(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingNoticePrefs(false)
    }
  }
  const noticesOn = NOTICE_KINDS.filter(({ id }) => noticePrefs[id]).length
  const testNotice = async (): Promise<void> => {
    setSendingNotice(true)
    setNoticeStatus('')
    try {
      await window.perkos.notices.test()
      setNoticeStatus('Test notice sent. If it does not appear, check system notification settings.')
    } catch (error) {
      setNoticeStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setSendingNotice(false)
    }
  }
  const onDevice = useOnDevice()
  const ready = runtimes.filter(runtime => runtime.state === 'ready').length
  useEffect(() => {
    if (tab === 'models') void window.perkos.runtimes.refresh().catch(console.error)
  }, [tab])
  if (tab === 'themes') return <ThemesPage shot={shot} />
  return <SettingsShell shot={shot} tab={tab} onTab={onTab} summary={ready === 0 ? 'No model can answer yet' : `${ready} ${ready === 1 ? 'model source' : 'model sources'} ready`}
    entries={{
      general: [
        { names: ['Global theme'], content: <GlobalThemeSetting /> },
        { names: ['Notifications', 'Send test', webhookLabel, ...NOTICE_KINDS.map(({ label }) => label), toastLabel], content:
          <section className="settings-card" aria-labelledby="notifications-title">
            <header><h3 id="notifications-title">Notifications</h3>
              {noticePrefsLoaded && <span className="hint" aria-live="polite">{noticesOn} of {NOTICE_KINDS.length} on</span>}
              <button type="button" className="ghost" disabled={sendingNotice} onClick={() => void testNotice()}>Send test</button>
            </header>
            {(noticePrefs.webhookUrl !== undefined || shot) && <SettingRow label={<label htmlFor="notice-webhook-url">{webhookLabel}</label>}
              help="This computer sends the task code, cause and next action for new stops on tasks it owns. Clear the address and save to turn it off.">
              <form className="computer-name-control" onSubmit={event => { event.preventDefault(); void saveWebhook() }}>
                <input id="notice-webhook-url" type="url" value={webhookUrl} placeholder="https://…" disabled={savingNoticePrefs}
                  onChange={event => { setWebhookDraft(event.target.value); setWebhookSaved(false) }} />
                <button type="submit" className="ghost" disabled={savingNoticePrefs || webhookUrl.trim() === (noticePrefs.webhookUrl ?? '')}>Save</button>
                {webhookSaved && <span className="hint" role="status">Saved.</span>}
              </form>
            </SettingRow>}
            {NOTICE_KINDS.map(({ id, label }) => <SettingRow key={id} label={label} help="Show a desktop notice for this activity.">
              <SettingSwitch label={label} checked={noticePrefs[id]} disabled={!noticePrefsLoaded || savingNoticePrefs}
                onChange={on => void saveNoticePref(id, on)} />
            </SettingRow>)}
            <SettingRow label={toastLabel} help="Show a short notice in a corner of the app when a task in another project finishes, is sent back, stops or needs you. It fades after a few seconds.">
              <SettingSwitch label={toastLabel} checked={toastsOn} onChange={writeToastPref} />
            </SettingRow>
            {noticePrefsError && <p className="hint" role="alert">{noticePrefsError}</p>}
            {noticeStatus && <p className="hint" role="status">{noticeStatus}</p>}
          </section>,
        },
        { names: ['Daily summary'], content:
          <section className="settings-card" aria-labelledby="daily-summary-title">
            <header><h3 id="daily-summary-title">Daily summary</h3></header>
            <SettingRow label="Summary hour" help="Choose when to receive the daily summary.">
              <SettingSelect label="Daily summary" value={String(dailyHour === undefined ? '' : dailyHour ?? 'off')}
                options={[{ value: 'off', label: 'Off' }, ...Array.from({ length: 17 }, (_, index) => {
                  const hour = String(index + 6)
                  return { value: hour, label: hour.padStart(2, '0') + ':00' }
                })]} disabled={dailyHour === undefined || savingDailyHour}
                onChange={value => void saveDailyHour(value === 'off' ? null : Number(value))} />
            </SettingRow>
            {dailyStatus && <p className="hint" role="alert">{dailyStatus}</p>}
          </section>,
        },
        { names: ['Updates', ...computerUpdateNames], content: <ComputerUpdateSetting nodes={nodes} /> },
      ],
      computer: [
        { names: ["This computer's name"], content: <ComputerNameForm /> },
        { names: ['Access levels', 'Ask first', 'Full access'], content:
          <section className="settings-card" aria-labelledby="access-levels-title">
            <header><h3 id="access-levels-title">Access levels</h3></header>
            <p className="hint">Ask first limits the commands agents can run.</p>
            <p className="hint">With Full access this agent can read any file of this user on this computer, your notes included.</p>
          </section>,
        },
        ...(window.runtimePower || shot ? [{ names: [keepAwakeLabel], content: <KeepAwakeSetting shot={shot} /> }] : []),
        { names: ['Builder runs at once on this computer', 'Take tasks from other computers', 'Pressure and load'], content: <ComputerLoadSettings /> },
      ],
      models: [...(typeof window.perkos.runtimes?.trustedRoutes === 'function' ? [{
        names: ['Trusted routes', ...Object.values(ROUTE_CLASS_LABELS)],
        content: <TrustedRoutesSetting />,
      }] : []), {
        names: [
          'On this computer', 'Your subscriptions', 'Free online',
          ...runtimes.flatMap(runtime => [runtime.label, ...(runtime.builtin?.models.map(model => model.label) ?? [])]),
          ...connections.map(connection => connection.label),
        ],
        content: <div className="models-layout">
          <div>
            <RuntimeSection id="local" title="On this computer" lead="Runs locally without an account."
              runtimes={runtimes.filter(runtime => runtime.local)} />
          </div>
          <div>
            <RuntimeSection id="subscriptions" cliComparison={cliComparison}
              title="Your subscriptions" lead="Use your plan through the vendor’s app."
              runtimes={runtimes.filter(runtime => runtime.subscription === true)} />
            <FreeProviders connections={connections} />
          </div>
        </div>,
      }, ...(!onDevice && window.perkos.media !== undefined ? [{
        names: ['Task media', 'Image generation', 'Video render', 'Captions'],
        content: <MediaControls />,
      }] : [])],
      voice: [
        { names: ['Voice model'], content: <SpeechSetting /> },
        { names: ['Microphone', 'Test the microphone'], content: <MicrophoneTest shot={voiceShot} /> },
        { names: ['Hear the voice', 'English voice', 'Spanish voice'], content: <VoiceSample shot={voiceShot} /> },
      ],
      devices: [{ names: ['Remote access', 'Who can reach it', 'Pair a device', 'Connect local agents', 'Copy invitation prompt', 'MCP client', 'Agent permission', 'Project or board', 'May create and edit agents', 'May delete projects', 'May work on tasks', 'Unpair'], content: <DevicesSection /> }],
      themes: [{ names: ['Use project themes', 'Match the system', 'Dark theme', 'Light theme', 'Import theme', 'Export', 'Duplicate', 'Rename', 'Delete', ...Object.values(window.perkosTheme?.themes ?? {}).map(theme => theme.label)], content: null }],
      account: [{ names: ['Your name', 'Checks at once on this computer', 'PerkOS account', 'Sign in to PerkOS', 'Sign out', 'Manage sessions and computers', 'Run setup again'], content: <ProfileForm profile={profile} onProfile={onProfile} onRunSetup={onRunSetup} /> }],
    }} />
}

const ROUTE_HELP: Record<RouteClass, string> = {
  local: 'Built-in models and Ollama running on this computer.',
  'own-vendor': 'Vendor apps signed in to your subscription.',
  'paid-api': 'Providers you connect with an API key, and PerkOS LLM.',
  free: 'Online providers that run without your own API key.',
}

function TrustedRoutesSetting() {
  const onDevice = useOnDevice()
  const [routes, setRoutes] = useState<RouteClass[]>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void window.perkos.runtimes.trustedRoutes().then(setRoutes, () => setError('Could not read trusted routes.'))
  }, [])
  const change = async (route: RouteClass, trusted: boolean): Promise<void> => {
    setError('')
    setSaving(true)
    try {
      setRoutes(await window.perkos.runtimes.setTrustedRoute(route, trusted))
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setSaving(false)
    }
  }
  return <section className="settings-card" aria-labelledby="trusted-routes-title">
    <header><h3 id="trusted-routes-title">Trusted routes</h3></header>
    {onDevice && <p className="hint">Change trusted routes at this computer’s window.</p>}
    {ROUTE_CLASSES.map(route => <SettingRow key={route} label={ROUTE_CLASS_LABELS[route]} help={ROUTE_HELP[route]}>
      <SettingSwitch label={ROUTE_CLASS_LABELS[route]} checked={routes === undefined ? undefined : isTrustedRoute(route, routes)} disabled={onDevice || saving}
        onChange={trusted => void change(route, trusted)} />
    </SettingRow>)}
    {error && <p className="hint" role="alert">{error}</p>}
  </section>
}

function KeepAwakeSetting({ shot }: { shot?: boolean }) {
  const [enabled, setEnabled] = useState<boolean | undefined>(shot ? true : undefined)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const showError = (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure))
  useEffect(() => { void window.runtimePower?.keepAwake().then(setEnabled, showError) }, [])
  const save = async (value: boolean): Promise<void> => {
    const power = window.runtimePower
    if (!power) return
    setSaving(true)
    setError('')
    try {
      setEnabled(await power.keepAwake(value))
    } catch (failure) {
      showError(failure)
    } finally {
      setSaving(false)
    }
  }
  return <div>
    <SettingRow label={keepAwakeLabel}
      help="Prevent sleep during builds, reviews, merge checks and merges, or while this computer routes or merges a project with open tasks. The screen can still sleep.">
      <SettingSwitch label={keepAwakeLabel} checked={enabled} disabled={saving} onChange={value => void save(value)} />
    </SettingRow>
    {error && <p className="error-line" role="alert">{error}</p>}
  </div>
}

/**
 * What this computer is called. Linked computers, paired phones and the PerkOS account see it, so it is changed at
 * the computer itself: a paired phone or browser only reads it.
 */
function ComputerNameForm() {
  const onDevice = useOnDevice()
  // What the computer is called now. It follows a rename made anywhere, also while this page is open on a phone.
  const called = useComputer().name
  // What the person typed over it, until it is saved.
  const [typed, setTyped] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const name = typed ?? called ?? ''
  const save = (): void => {
    setError(undefined)
    setSaved(false)
    window.perkos.nodes.rename(name).then(
      () => { setTyped(undefined); setSaved(true) },
      (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)),
    )
  }
  const label = "This computer's name"
  if (onDevice) return <SettingRow label={label} help="Linked computers and paired devices see this name.">{called}</SettingRow>

  return <form aria-labelledby="computer-name-title" onSubmit={event => { event.preventDefault(); save() }}>
    <SettingRow label={<label id="computer-name-title" htmlFor="computer-name">{label}</label>}
      help="Leave it empty to use the name the system gives this computer.">
      <div className="computer-name-control">
        <input id="computer-name" value={name} maxLength={COMPUTER_NAME_MOST} autoComplete="off"
          onChange={event => { setTyped(event.target.value); setSaved(false) }} />
        <button type="submit" className="primary" disabled={called === undefined || typed === undefined || cleanComputerName(typed) === cleanComputerName(called)}>Save</button>
      </div>
    </SettingRow>
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    {saved && <p className="hint" role="status">Saved.</p>}
  </form>
}

const CHECK_SLOT_CHOICES: CheckSlotSetting[] = ['auto', 1, 2, 3, 4]

/** How many tasks' checks this computer runs at once. Changed at the computer; a paired phone only reads it. */
function CheckSlotsSetting() {
  const onDevice = useOnDevice()
  const [slots, setSlots] = useState<CheckSlots>()
  const [error, setError] = useState<string | undefined>()
  // A window from before this setting, or a test without it, shows nothing.
  useEffect(() => { void window.perkos.checks?.slots?.()?.then(setSlots, () => {}) }, [])
  if (slots === undefined) return null
  const choose = (value: string): void => {
    setError(undefined)
    const setting: CheckSlotSetting = value === 'auto' ? 'auto' : Number(value) as CheckSlotSetting
    window.perkos.checks.setSlots(setting).then(setSlots, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
  }
  return (
    <div className="profile-form">
      <SettingRow label="Checks at once on this computer" help={<>
        {slots.setting === 'auto' ? `Auto runs ${slots.slots} now on ${slots.cores} cores, one less while the computer is busy. ` : ''}
        Merge checks of approved work go first. Each check&apos;s tests use up to {slots.workers} {slots.workers === 1 ? 'worker' : 'workers'}.
      </>}>
        <SettingSelect label="Checks at once on this computer" value={String(slots.setting)} disabled={onDevice} onChange={choose}
          options={CHECK_SLOT_CHOICES.map(choice => ({ value: String(choice), label: choice === 'auto' ? 'Auto' : String(choice) }))} />
      </SettingRow>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    </div>
  )
}

function ProfileForm({ profile, onProfile, onRunSetup }: { profile: Profile; onProfile: (profile: Profile) => void; onRunSetup: () => void }) {
  const [name, setName] = useState(profile.name)
  const [error, setError] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const save = (): void => {
    setError(undefined)
    setSaved(false)
    window.perkos.profile.update({ name }).then(
      next => {
        onProfile(next)
        setSaved(true)
      },
      (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)),
    )
  }
  return (
    <section className="settings-section" aria-labelledby="profile-title">
      <div className="conn-section-head">
        <h3 id="profile-title">You</h3>
        <p>Your name shows in this app, and Sparky is told it so that he can call you by it.</p>
      </div>
      <form className="profile-form" onSubmit={event => { event.preventDefault(); save() }}>
        <div className="field">
          <label htmlFor="profile-name">Your name</label>
          <input id="profile-name" value={name} maxLength={60} onChange={event => { setName(event.target.value); setSaved(false) }} />
        </div>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="profile-actions">
          <button type="submit" className="primary" disabled={name.trim() === '' || name.trim() === profile.name}>Save</button>
          {saved && <span className="hint" role="status">Saved.</span>}
        </div>
      </form>
      <CheckSlotsSetting />
      <AccountSection />
      <div className="conn-section-head profile-setup">
        <h3>Setup</h3>
        <p>Walk through choosing Sparky&apos;s model again.</p>
      </div>
      <button type="button" className="ghost" onClick={onRunSetup}>Run setup again</button>
    </section>
  )
}
