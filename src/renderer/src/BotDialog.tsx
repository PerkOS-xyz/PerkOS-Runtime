import { useState } from 'react'
import type { Bot, BotDraft, RuntimeStatus } from '../../shared/contract'
import { AgentOrb } from './avatars/AgentOrb'
import { agentVisual, ROLE_CHOICES } from './avatars/agentVisuals'

/** Create or edit an agent: name, role (its avatar), where it runs, model and instructions. */
export function BotDialog({ bot, runtimes, onClose, onSaved }: {
  bot?: Bot
  runtimes: RuntimeStatus[]
  onClose: () => void
  onSaved: (bot: Bot) => void
}) {
  const [draft, setDraft] = useState<BotDraft>(() => bot ?? {
    name: '',
    role: 'researcher',
    runtime: runtimes[0]?.id ?? 'ollama',
    model: '',
    instructions: '',
  })
  const [error, setError] = useState<string | undefined>()
  const runtime = runtimes.find(item => item.id === draft.runtime)
  const set = (patch: Partial<BotDraft>): void => setDraft(current => ({ ...current, ...patch }))

  const save = (): void => {
    setError(undefined)
    const task = bot === undefined ? window.perkos.bots.create(draft) : window.perkos.bots.update(bot.id, draft)
    task.then(onSaved, (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
  }

  return (
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }} onKeyDown={event => { if (event.key === 'Escape') onClose() }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="bot-dialog-title">
        <h2 id="bot-dialog-title"><AgentOrb name={draft.name.trim() === '' ? 'New agent' : draft.name} role={draft.role} size={44} />{bot === undefined ? 'New agent' : `Edit ${bot.name}`}</h2>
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
                  <Icon style={{ width: 15, height: 15, color: `hsl(${hue} 80% 72%)` }} aria-hidden="true" />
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
          <label htmlFor="bot-runtime">Runs on</label>
          <select id="bot-runtime" value={draft.runtime} onChange={event => set({ runtime: event.target.value, model: '' })}>
            {runtimes.map(item => <option key={item.id} value={item.id}>{item.label} · {item.where}</option>)}
          </select>
          {runtime !== undefined && runtime.state !== 'ready' && <span className="hint">{runtime.detail}</span>}
        </div>
        <div className="field">
          <label htmlFor="bot-model">Model</label>
          <select id="bot-model" value={draft.model} onChange={event => set({ model: event.target.value })}>
            <option value="">Default{runtime?.defaultModel ? ` (${runtime.defaultModel})` : ''}</option>
            {runtime?.models.map(model => <option key={model} value={model}>{model}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="bot-instructions">Instructions</label>
          <textarea id="bot-instructions" value={draft.instructions} placeholder="What this agent does and how it should answer." onChange={event => set({ instructions: event.target.value })} />
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" onClick={save} disabled={draft.name.trim() === ''}>{bot === undefined ? 'Create agent' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}
