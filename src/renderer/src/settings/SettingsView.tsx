import { SpeechSetting, hasVoice } from './SpeechSetting'
import { ComputerUpdateSetting, useComputer } from '../nodes/useComputer'
import { useEffect, useState } from 'react'
import { DEFAULT_NOTICE_PREFS, NOTICE_KINDS, type NoticePrefs } from '../../../shared/notice-prefs'
import { Activity, ChartColumn, Cpu, List, Mic, Palette, Settings, Smartphone, UserRound } from 'lucide-react'
import type { Bot, CheckSlotSetting, CheckSlots, ConnectionView, Profile, RuntimeStatus } from '../../../shared/contract'
import { COMPUTER_NAME_MOST, cleanComputerName } from '../../../shared/computer-name'
import { useOnDevice } from '../remote/device'
import { AccountSection } from './AccountSection'
import { DevicesSection } from './DevicesSection'
import { HealthSection } from './HealthSection'
import { LogsSection } from './LogsSection'
import { FreeProviders } from './FreeProviders'
import { RuntimeSection, type CliComparison } from './RuntimeSection'
import { ThemesSection } from './ThemesSection'
import { UsageSection } from './UsageSection'
import { MicrophoneTest, VoiceSample } from './VoiceTests'
import { BuilderLimitSetting } from './BuilderLimitSetting'
import { RouterTakesSetting } from './RouterTakesSetting'

export type SettingsTab = 'models' | 'voice' | 'usage' | 'health' | 'logs' | 'devices' | 'profile' | 'themes'

const TABS: ReadonlyArray<{ id: SettingsTab; label: string; Icon: typeof Cpu }> = [
  { id: 'models', label: 'Models', Icon: Cpu },
  { id: 'voice', label: 'Voice', Icon: Mic },
  { id: 'usage', label: 'Usage', Icon: ChartColumn },
  { id: 'health', label: 'Health', Icon: Activity },
  { id: 'logs', label: 'Logs', Icon: List },
  { id: 'devices', label: 'Devices', Icon: Smartphone },
  { id: 'themes', label: 'Themes', Icon: Palette },
  { id: 'profile', label: 'Profile', Icon: UserRound },
]

export function SettingsTabs({ tab, onTab }: { tab: SettingsTab; onTab: (tab: SettingsTab) => void }) {
  return (
    <nav className="settings-tabs" aria-label="Settings">
      {TABS.filter(({ id }) => id !== 'voice' || hasVoice()).map(({ id, label, Icon }) => (
        <button key={id} type="button" className="settings-tab" aria-current={tab === id} onClick={() => onTab(id)}>
          <Icon aria-hidden="true" />{label}
        </button>
      ))}
    </nav>
  )
}

/** Settings: the models agents think with (on this computer and free online), the voice, and the person's profile. */
export function SettingsView({ tab, onTab, runtimes, cliComparison, connections, bots, profile, onProfile, onRunSetup }: {
  tab: SettingsTab
  bots: Bot[]
  onTab: (tab: SettingsTab) => void
  runtimes: RuntimeStatus[]
  cliComparison?: CliComparison
  connections: ConnectionView[]
  profile: Profile
  onProfile: (profile: Profile) => void
  onRunSetup: () => void
}) {
  const [noticeStatus, setNoticeStatus] = useState('')
  const [dailyHour, setDailyHour] = useState<number | null>()
  const [savingDailyHour, setSavingDailyHour] = useState(false)
  useEffect(() => {
    void Promise.resolve().then(() => window.perkos.reports.dailyHour()).then(setDailyHour, () => undefined)
  }, [])
  const saveDailyHour = async (hour: number | null): Promise<void> => {
    setSavingDailyHour(true)
    setNoticeStatus('')
    try {
      setDailyHour(await window.perkos.reports.setDailyHour(hour))
    } catch (error) {
      setNoticeStatus(error instanceof Error ? error.message : String(error))
    } finally {
      setSavingDailyHour(false)
    }
  }
  const [sendingNotice, setSendingNotice] = useState(false)
  const [noticePrefs, setNoticePrefs] = useState<NoticePrefs>(DEFAULT_NOTICE_PREFS)
  useEffect(() => { void Promise.resolve().then(() => window.perkos.notices.prefs()).then(setNoticePrefs, () => undefined) }, [])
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
  const ready = runtimes.filter(runtime => runtime.state === 'ready').length
  useEffect(() => {
    if (tab === 'models') void window.perkos.runtimes.refresh().catch(console.error)
  }, [tab])
  return (
    <main className="stage settings">
      <header className="stage-head">
        <span className="head-tile"><Settings aria-hidden="true" /></span>
        <div>
          <h1>Settings</h1>
          <div className="source">{ready === 0 ? 'No model can answer yet' : `${ready} ${ready === 1 ? 'model source' : 'model sources'} ready`} · everything stays on this computer</div>
        </div>
      </header>
      <div className="profile-actions" style={{ padding: '0 32px' }}>
        <span className="hint">Check desktop notification delivery.</span>
        <button type="button" className="ghost" disabled={sendingNotice} onClick={() => void testNotice()}>Send test notice</button>
        <label className="hint">
          Daily summary
          <select
            value={dailyHour === undefined ? '' : dailyHour ?? 'off'}
            disabled={dailyHour === undefined || savingDailyHour}
            onChange={event => void saveDailyHour(event.target.value === 'off' ? null : Number(event.target.value))}
          >
            {dailyHour === undefined && <option value="">Unavailable</option>}
            <option value="off">Off</option>
            {Array.from({ length: 17 }, (_, index) => index + 6).map(hour => (
              <option key={hour} value={hour}>{String(hour).padStart(2, '0')}:00</option>
            ))}
          </select>
        </label>
        {noticeStatus !== '' && <span className="hint" role="status">{noticeStatus}</span>}
      </div>
      <div className="profile-actions" style={{ padding: '0 32px' }} role="group" aria-label="Notice kinds">
        <span className="hint">Tell me about</span>
        {NOTICE_KINDS.map(({ id, label }) => (
          <label key={id} className="hint">
            <input type="checkbox" checked={noticePrefs[id]} onChange={event => { const on = event.target.checked; setNoticePrefs(previous => ({ ...previous, [id]: on })); void window.perkos.notices.setPrefs({ [id]: on }).then(setNoticePrefs, () => setNoticePrefs(previous => ({ ...previous, [id]: !on }))) }} /> {label}
          </label>
        ))}
      </div>
      <ComputerUpdateSetting />
      <SettingsTabs tab={tab} onTab={onTab} />
      <div className="settings-body">
        {tab === 'models'
          ? (
            <>
              <RuntimeSection id="local" title="On this computer" lead="Answers never leave this computer, and nothing here needs an account." runtimes={runtimes.filter(runtime => runtime.local)} />
              <BuilderLimitSetting />
              <RouterTakesSetting />
              <RuntimeSection
                id="subscriptions"
                cliComparison={cliComparison}
                title="Your subscriptions"
                lead="Use the plans you already pay for, through each vendor's own app signed in by you. This app never sees your login."
                runtimes={runtimes.filter(runtime => runtime.subscription === true)}
              />
              <FreeProviders connections={connections} />
            </>
          )
          : tab === 'voice' ? <><SpeechSetting /><MicrophoneTest /><VoiceSample /></> : tab === 'usage' ? <UsageSection bots={bots} /> : tab === 'health' ? <HealthSection /> : tab === 'logs' ? <LogsSection /> : tab === 'devices' ? <DevicesSection /> : tab === 'themes' ? <ThemesSection /> : <ProfileForm profile={profile} onProfile={onProfile} onRunSetup={onRunSetup} />}
      </div>
    </main>
  )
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
  return (
    <>
      <div className="conn-section-head profile-setup">
        <h3 id="computer-name-title">This computer</h3>
        <p>Its name tells your computers apart. Linked computers and paired phones see it, and your PerkOS account takes it the next time you sign in.</p>
      </div>
      {onDevice
        ? <p className="hint">{called ?? ''}</p>
        : (
          <form className="profile-form" aria-labelledby="computer-name-title" onSubmit={event => { event.preventDefault(); save() }}>
            <div className="field">
              <label htmlFor="computer-name">This computer&apos;s name</label>
              <input id="computer-name" value={name} maxLength={COMPUTER_NAME_MOST} autoComplete="off" onChange={event => { setTyped(event.target.value); setSaved(false) }} />
              <span className="field-hint">Leave it empty to use the name the system gives this computer.</span>
            </div>
            {error !== undefined && <p className="error-line" role="alert">{error}</p>}
            <div className="profile-actions">
              <button type="submit" className="primary" disabled={called === undefined || typed === undefined || cleanComputerName(typed) === cleanComputerName(called)}>Save</button>
              {saved && <span className="hint" role="status">Saved.</span>}
            </div>
          </form>
        )}
    </>
  )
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
      <div className="field">
        <label htmlFor="check-slots">Checks at once on this computer</label>
        <select id="check-slots" value={String(slots.setting)} disabled={onDevice} onChange={event => choose(event.target.value)}>
          {CHECK_SLOT_CHOICES.map(choice => <option key={choice} value={String(choice)}>{choice === 'auto' ? 'Auto' : choice}</option>)}
        </select>
        <span className="field-hint">
          {slots.setting === 'auto' ? `Auto runs ${slots.slots} now on ${slots.cores} cores, one less while the computer is busy. ` : ''}
          Merge checks of approved work go first. Each check&apos;s tests use up to {slots.workers} {slots.workers === 1 ? 'worker' : 'workers'}.
        </span>
      </div>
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
      <ComputerNameForm />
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
