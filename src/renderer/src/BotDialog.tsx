import { readTheme } from './theme'
import { CheckAccess } from './agents/CheckAccess'
import { BuiltinModelReadiness, RuntimeModelOptions } from './RuntimeModelOptions'
import { agentModel, modelEffort, modelEffortLevels, usesAutomaticCodexEffort } from '../../shared/model'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { ImagePlus } from 'lucide-react'
import { type AgentAvatar, AVATAR_ARCHETYPES, defaultAvatar, isAgentAvatar, SPARKY_AVATAR } from '../../shared/avatars'
import type { Bot, BotDraft, Project, RuntimeStatus } from '../../shared/contract'
import { ACCESS_LABEL, runtimeAccess } from '../../shared/setup'
import { reviewerModelWarning } from '../../shared/review'
import { AgentOrb, avatarImage } from './avatars/AgentOrb'
import sparkyHead from './avatars/sparky-head.webp'
import { agentVisual, ROLE_CHOICES } from './avatars/agentVisuals'

const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp']

/**
 * Turn a picked image into the small square JPEG an avatar keeps, as PerkOS App does.
 * @param file - the image the person picked.
 * @returns a data URL of at most 96 by 96 pixels.
 */
async function readPhoto(file: File): Promise<string> {
  if (!PHOTO_TYPES.includes(file.type) || file.size > 5 * 1024 * 1024) throw new Error('Pick a PNG, JPEG or WebP image under 5 MB.')
  const bitmap = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 96
    const context = canvas.getContext('2d', { alpha: false })
    if (context === null) throw new Error('This image cannot be read here.')
    const edge = Math.min(bitmap.width, bitmap.height)
    context.fillStyle = readTheme()('--bg-raised')
    context.fillRect(0, 0, 96, 96)
    context.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2, edge, edge, 0, 0, 96, 96)
    const jpeg = canvas.toDataURL('image/jpeg', 0.76)
    if (!isAgentAvatar(jpeg)) throw new Error('That photo is too detailed to keep. Try a simpler one.')
    return jpeg
  } finally {
    bitmap.close()
  }
}

/** Daily token limits to choose from; zero means none. */
const DAILY_LIMITS: ReadonlyArray<readonly [number, string]> = [
  [0, 'No limit'],
  [50_000, '50K tokens a day'],
  [200_000, '200K tokens a day'],
  [500_000, '500K tokens a day'],
  [1_000_000, '1M tokens a day'],
  [2_000_000, '2M tokens a day'],
]

/** Create or edit an agent: name, role, avatar, where it runs, model, daily limit and instructions. */
export function BotDialog({ bot, runtimes: localRuntimes, computer, onClose, onSaved }: {
  bot?: Bot
  computer?: { id: string; name: string } | undefined
  runtimes: RuntimeStatus[]
  onClose: () => void
  onSaved: (bot: Bot) => void
}) {
  const [remoteRuntimes, setRemoteRuntimes] = useState<{ nodeId: string; items: RuntimeStatus[] }>()
  const runtimes = computer === undefined ? localRuntimes : remoteRuntimes?.nodeId === computer.id ? remoteRuntimes.items : []
  const [draft, setDraft] = useState<BotDraft>(() => bot ?? {
    name: '',
    role: 'researcher',
    runtime: runtimes.find(item => item.state === 'ready')?.id ?? runtimes[0]?.id ?? 'builtin',
    model: '',
    instructions: '',
  })
  const [error, setError] = useState<string | undefined>()
  const [saving, setSaving] = useState(false)
  const computerId = computer?.id
  const editing = bot !== undefined
  const [projects, setProjects] = useState<Project[]>()
  const [projectAccessError, setProjectAccessError] = useState(false)
  const runtime = runtimes.find(item => item.id === draft.runtime)
  const accessLevels = runtimeAccess(draft.runtime, runtime?.accessLevels)
  const supportsFullAccess = draft.runtime !== '' && accessLevels.includes('full')
  const restrictedAccess = accessLevels.length < Object.keys(ACCESS_LABEL).length
  useEffect(() => {
    if (!editing || !restrictedAccess) return
    let active = true
    setProjects(undefined)
    setProjectAccessError(false)
    void (computerId === undefined ? window.perkos.projects.list() : window.perkos.nodes.call<Project[]>(computerId, 'projects.list')).then(items => {
      if (active) setProjects(items)
    }, () => {
      if (active) setProjectAccessError(true)
    })
    return () => { active = false }
  }, [computerId, editing, restrictedAccess])
  useEffect(() => {
    if (computerId === undefined) {
      void window.perkos.runtimes.refresh().catch(console.error)
      return
    }
    let active = true
    let loaded = false
    const update = (items: RuntimeStatus[]): void => {
      if (!active) return
      setRemoteRuntimes({ nodeId: computerId, items })
      if (!loaded && !editing) setDraft(current => ({ ...current, runtime: items.find(item => item.state === 'ready')?.id ?? items[0]?.id ?? '' }))
      loaded = true
    }
    const unsubscribe = window.perkos.onEvent(event => {
      if (event.type === 'node/event' && event.nodeId === computerId && event.event.type === 'runtimes') update(event.event.runtimes)
    })
    void window.perkos.nodes.call(computerId, 'runtimes.refresh').then(() => window.perkos.nodes.call<RuntimeStatus[]>(computerId, 'runtimes.list')).then(items => {
      if (active && !loaded) update(items)
    }, (failure: unknown) => {
      if (active && !loaded) setError(failure instanceof Error ? failure.message : String(failure))
    })
    return () => { active = false; unsubscribe() }
  }, [computerId, editing])
  // Until the person picks a face, a new agent wears its role's; an existing agent keeps its own.
  const [picked, setPicked] = useState<AgentAvatar | undefined>(bot?.avatar)
  const upload = useRef<HTMLInputElement>(null)
  const blockedProjects = projects?.filter(project => (draft.orgId === undefined || project.orgId === draft.orgId)
    && !accessLevels.includes(project.access ?? 'ask'))
  const effortLevels = modelEffortLevels(runtime, draft.model)
  const isCodexBuilder = usesAutomaticCodexEffort({ ...draft, codexAutoEffort: true })
  const offersAutomaticEffort = isCodexBuilder && effortLevels?.includes('high')
  const automaticEffort = offersAutomaticEffort && usesAutomaticCodexEffort(draft)
  const cannotReview = reviewerModelWarning(draft.role, draft.runtime, runtime?.label ?? draft.runtime)
  const set = (patch: Partial<BotDraft>): void => setDraft(current => ({ ...current, ...patch }))
  const avatar = picked ?? defaultAvatar(draft.role, draft.name)

  const save = (): void => {
    setError(undefined)
    const fields = { ...draft, avatar }
    setSaving(true)
    const send = async (): Promise<Bot> => {
      if (computer === undefined) return bot === undefined ? window.perkos.bots.create(fields) : window.perkos.bots.update(bot.id, fields)
      if (bot === undefined) return window.perkos.nodes.call<Bot>(computer.id, 'bots.create', [fields])
      const patch: Partial<BotDraft> = {
        ...(draft.name !== bot.name ? { name: draft.name } : {}),
        ...(draft.role !== bot.role ? { role: draft.role } : {}),
        ...(draft.runtime !== bot.runtime ? { runtime: draft.runtime } : {}),
        ...(draft.model !== bot.model ? { model: draft.model } : {}),
        ...(draft.effort !== bot.effort ? { effort: draft.effort ?? '' } : {}),
        ...(draft.codexAutoEffort !== bot.codexAutoEffort ? { codexAutoEffort: draft.codexAutoEffort } : {}),
        ...(draft.instructions !== bot.instructions ? { instructions: draft.instructions } : {}),
        ...((draft.dailyTokens ?? 0) !== (bot.dailyTokens ?? 0) ? { dailyTokens: draft.dailyTokens ?? 0 } : {}),
        ...(picked !== bot.avatar ? { avatar } : {}),
      }
      return window.perkos.nodes.call<Bot>(computer.id, 'bots.update', [bot.id, patch])
    }
    void send().then(onSaved, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason))).finally(() => setSaving(false))
  }

  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="bot-dialog-title">
        <h2 id="bot-dialog-title"><AgentOrb name={draft.name.trim() === '' ? 'New agent' : draft.name} role={draft.role} avatar={avatar} size={64} />{bot === undefined ? 'New agent' : `Edit ${bot.name}`}{computer !== undefined && ` on ${computer.name}`}</h2>
        {bot?.profileVersion !== undefined && <p className="hint">Saved profile v{bot.profileVersion}</p>}
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="field">
          <label htmlFor="bot-name">Name</label>
          <input id="bot-name" autoFocus value={draft.name} maxLength={60} placeholder="Researcher, Writer, Ops…" onChange={event => set({ name: event.target.value })} />
        </div>
        <div className="field">
          <label>Role</label>
          <div className="roles">
            {ROLE_CHOICES.map(choice => {
              const { hue, Icon } = agentVisual({ presetId: choice.id })
              return (
                <button key={choice.id} type="button" className="role" aria-pressed={draft.role === choice.id} onClick={() => set({ role: choice.id })}>
                  <Icon className="preset-icon" style={{ width: 15, height: 15, '--preset-hue': hue } as CSSProperties} aria-hidden="true" />
                  {choice.label}
                </button>
              )
            })}
          </div>
          <input aria-label="Or describe the role" placeholder="Or describe the role, for example Copywriter" maxLength={40}
            value={ROLE_CHOICES.some(choice => choice.id === draft.role) ? '' : draft.role}
            onChange={event => set({ role: event.target.value })} />
        </div>
        <div className="field">
          <label id="bot-avatar-label">Avatar</label>
          <div className="faces" role="group" aria-labelledby="bot-avatar-label">
            {bot?.avatar === SPARKY_AVATAR && (
              <button type="button" className="face" aria-pressed={avatar === SPARKY_AVATAR} aria-label="Sparky" title="Sparky" onClick={() => setPicked(SPARKY_AVATAR)}>
                <img src={sparkyHead} alt="" />
              </button>
            )}
            {typeof avatar === 'string' && avatar !== SPARKY_AVATAR && (
              <button type="button" className="face" aria-pressed="true" aria-label="Your photo" title="Your photo">
                <img src={avatar} alt="" className="face-photo" />
              </button>
            )}
            {AVATAR_ARCHETYPES.map(item => (
              <button key={item.id} type="button" className="face" aria-pressed={avatar === item.id} aria-label={item.label} title={item.label} onClick={() => setPicked(item.id)}>
                <img src={avatarImage(item.id)} alt="" loading="lazy" />
              </button>
            ))}
            <button type="button" className="face face-upload" aria-label="Upload a photo" title="Upload a photo" onClick={() => upload.current?.click()}>
              <ImagePlus aria-hidden="true" />
            </button>
          </div>
          <input
            ref={upload}
            type="file"
            hidden
            accept={PHOTO_TYPES.join(',')}
            onChange={event => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file === undefined) return
              setError(undefined)
              readPhoto(file).then(setPicked, (failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
            }}
          />
          <span className="hint">
            {picked === undefined ? 'Follows the role until you pick one.' : <button type="button" className="link-button" onClick={() => setPicked(undefined)}>Use the role's avatar</button>}
          </span>
        </div>
        <div className="field">
          <label htmlFor="bot-runtime">Runs on</label>
          <select id="bot-runtime" aria-describedby={supportsFullAccess ? 'bot-full-access-hint' : undefined} value={draft.runtime} onChange={event => set({ runtime: event.target.value, model: '' })}>
            {runtimes.map(item => <option key={item.id} value={item.id}>{item.label} · {item.where}</option>)}
          </select>
          {runtime !== undefined && runtime.state !== 'ready' && <span className="hint">{runtime.detail}</span>}
          {draft.runtime !== '' && <span className="hint">{accessLevels.length === 0 ? 'This runtime cannot build tasks.' : `Builds with ${accessLevels.map(level => ACCESS_LABEL[level]).join(' or ')}.`}</span>}
          {supportsFullAccess && <span id="bot-full-access-hint" className="hint">With Full access this agent can read any file of this user on this computer, your notes included.</span>}
          {restrictedAccess && projectAccessError && <span className="hint" role="status">Could not check project access on this computer.</span>}
          {restrictedAccess && blockedProjects !== undefined && blockedProjects.length > 0 && (
            <span className="hint">Cannot build in {blockedProjects.map(project => `${project.name} (${ACCESS_LABEL[project.access ?? 'ask']})`).join(', ')}.</span>
          )}
          {cannotReview !== undefined && <span className="field-hint field-warn" role="status">{cannotReview}</span>}
        </div>
        <div className="field">
          <label htmlFor="bot-model">Model</label>
          {bot && <small>Last run: {agentModel(bot)}</small>}
          <select id="bot-model" value={draft.model} onChange={event => set({ model: event.target.value })}>
            <RuntimeModelOptions runtime={runtime} runtimeId={draft.runtime} value={draft.model} />
          </select>
          {draft.runtime === 'builtin' && <BuiltinModelReadiness runtime={runtime} computer={computer?.name} />}
        </div>
        {!!effortLevels?.length && <div className="field">
          <label htmlFor="bot-effort">Reasoning effort</label>
          <select id="bot-effort" value={automaticEffort ? 'automatic' : modelEffort(runtime, draft.model, draft.effort) ?? ''} onChange={event => {
            const value = event.target.value
            set(value === 'automatic' ? { effort: 'high', codexAutoEffort: true }
              : { effort: value, ...(isCodexBuilder ? { codexAutoEffort: false } : {}) })
          }}>
            <option value="">Default</option>
            {offersAutomaticEffort && <option value="automatic">Automatic (medium or high)</option>}
            {effortLevels.map(level => <option key={level} value={level}>{level}</option>)}
          </select>
          {automaticEffort && <span className="field-hint">Uses medium when available for small, low-priority documentation tasks. Uses high for other builds.</span>}
        </div>}
        <div className="field">
          <label htmlFor="bot-limit">Daily limit</label>
          <select id="bot-limit" value={String(draft.dailyTokens ?? 0)} onChange={event => set({ dailyTokens: Number(event.target.value) })}>
            {DAILY_LIMITS.map(([value, label]) => <option key={value} value={String(value)}>{label}</option>)}
            {draft.dailyTokens !== undefined && draft.dailyTokens > 0 && !DAILY_LIMITS.some(([value]) => value === draft.dailyTokens) && (
              <option value={String(draft.dailyTokens)}>{draft.dailyTokens.toLocaleString('en-US')} tokens a day</option>
            )}
          </select>
          <span className="field-hint">The agent stops for the day when it reaches it, and you hear about it at 80%.</span>
        </div>
        <div className="field">
          <label htmlFor="bot-instructions">Instructions</label>
          <textarea id="bot-instructions" value={draft.instructions} placeholder="What this agent does and how it should answer." onChange={event => set({ instructions: event.target.value })} />
        </div>
        {bot && <CheckAccess bot={bot} computerId={computerId} disabled={saving || draft.runtime !== bot.runtime || draft.model !== bot.model || draft.effort !== bot.effort} />}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" onClick={save} disabled={saving || draft.name.trim() === '' || (computer !== undefined && runtimes.length === 0)}>{bot === undefined ? 'Create agent' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}
