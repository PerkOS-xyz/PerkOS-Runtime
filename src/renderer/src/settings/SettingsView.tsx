import { SpeechSetting } from './SpeechSetting'
import { ComputerUpdateSetting, computerUpdateNames, useComputer } from '../nodes/useComputer'
import { useEffect, useState } from 'react'
import { DEFAULT_NOTICE_PREFS, NOTICE_KINDS, type NoticeKind, type NoticePrefs } from '../../../shared/notice-prefs'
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

import { SettingRow, SettingSelect, SettingSwitch } from './SettingControls'
import { SettingsShell, type SettingsTab } from './SettingsShell'

export type { SettingsTab } from './SettingsShell'

export function SettingsView({ tab, onTab, runtimes, cliComparison, connections, bots, profile, onProfile, onRunSetup, shot }: {
  shot?: boolean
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
  const [noticePrefs, setNoticePrefs] = useState<NoticePrefs>(DEFAULT_NOTICE_PREFS)
  const [savingNoticePrefs, setSavingNoticePrefs] = useState(false)
  const [noticePrefsLoaded, setNoticePrefsLoaded] = useState(false)
  const [noticePrefsError, setNoticePrefsError] = useState('')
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
  const ready = runtimes.filter(runtime => runtime.state === 'ready').length
  useEffect(() => {
    if (tab === 'models') void window.perkos.runtimes.refresh().catch(console.error)
  }, [tab])
  return <SettingsShell shot={shot} tab={tab} onTab={onTab} summary={ready === 0 ? 'No model can answer yet' : `${ready} ${ready === 1 ? 'model source' : 'model sources'} ready`}
    entries={{
      general: [
        { names: ['Notifications', 'Send test', ...NOTICE_KINDS.map(({ label }) => label)], content:
          <section className="settings-card" aria-labelledby="notifications-title">
            <header><h3 id="notifications-title">Notifications</h3>
              {noticePrefsLoaded && <span className="hint" aria-live="polite">{noticesOn} of {NOTICE_KINDS.length} on</span>}
              <button type="button" className="ghost" disabled={sendingNotice} onClick={() => void testNotice()}>Send test</button>
            </header>
            {NOTICE_KINDS.map(({ id, label }) => <SettingRow key={id} label={label} help="Show a desktop notice for this activity.">
              <SettingSwitch label={label} checked={noticePrefs[id]} disabled={!noticePrefsLoaded || savingNoticePrefs}
                onChange={on => void saveNoticePref(id, on)} />
            </SettingRow>)}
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
        { names: ['Updates', ...computerUpdateNames], content: <ComputerUpdateSetting /> },
      ],
      computer: [
        { names: ['Builder runs at once on this computer'], content: <BuilderLimitSetting /> },
        { names: ['Take tasks from other computers'], content: <RouterTakesSetting /> },
      ],
      models: [
        { names: ['On this computer', ...runtimes.filter(runtime => runtime.local).map(runtime => runtime.label)], content: <RuntimeSection id="local" title="On this computer" lead="Answers never leave this computer, and nothing here needs an account." runtimes={runtimes.filter(runtime => runtime.local)} /> },
        { names: ['Your subscriptions', ...runtimes.filter(runtime => runtime.subscription).map(runtime => runtime.label)], content: <RuntimeSection id="subscriptions" cliComparison={cliComparison}
          title="Your subscriptions" lead="Use the plans you already pay for, through each vendor's own app signed in by you. This app never sees your login."
          runtimes={runtimes.filter(runtime => runtime.subscription === true)} /> },
        { names: ['Free online', ...connections.map(connection => connection.label)], content: <FreeProviders connections={connections} /> },
      ],
      voice: [
        { names: ['Voice model'], content: <SpeechSetting /> },
        { names: ['Test the microphone'], content: <MicrophoneTest /> },
        { names: ['Hear the voice'], content: <VoiceSample /> },
      ],
      devices: [{ names: ['Remote access', 'Who can reach it', 'Pair a device', 'Connect your agent', 'MCP client', 'May create and edit agents', 'Unpair'], content: <DevicesSection /> }],
      themes: [{ names: ['Use project themes', 'Match the system', 'Dark theme', 'Light theme', 'Import theme', 'Export', 'Duplicate', 'Rename', 'Delete', ...Object.values(window.perkosTheme?.themes ?? {}).map(theme => theme.label)], content: <ThemesSection /> }],
      account: [{ names: ['Your name', "This computer's name", 'Checks at once on this computer', 'PerkOS account', 'Sign in to PerkOS', 'Sign out', 'Manage sessions and computers', 'Run setup again'], content: <ProfileForm profile={profile} onProfile={onProfile} onRunSetup={onRunSetup} /> }],
      usage: [{ names: ['Usage'], content: <UsageSection bots={bots} /> }],
      health: [{ names: ['Restart the app when it stops answering or ends by itself'], content: <HealthSection /> }],
      logs: [{ names: ['Computer', 'Time', 'Minimum level', 'Event prefix', 'Task code', 'Project'], content: <LogsSection /> }],
    }} />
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
