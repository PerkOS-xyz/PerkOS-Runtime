import { useState } from 'react'
import type { Bot, BotDraft, RuntimeStatus } from '../../shared/contract'
import { Orb } from './Orb'

const HUES = [24, 8, 340, 280, 205, 165, 95, 45]

/** Create or edit a bot: name, colour, where it runs, model and instructions. */
export function BotDialog({ bot, runtimes, onClose, onSaved }: {
  bot?: Bot
  runtimes: RuntimeStatus[]
  onClose: () => void
  onSaved: (bot: Bot) => void
}) {
  const [draft, setDraft] = useState<BotDraft>(() => bot ?? {
    name: '',
    hue: HUES[Math.floor(Math.random() * HUES.length)] ?? 24,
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
    <div className="scrim" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby="bot-dialog-title">
        <h2 id="bot-dialog-title"><Orb hue={draft.hue} size={30} />{bot === undefined ? 'New bot' : `Edit ${bot.name}`}</h2>
        {error !== undefined && <p className="error-line" role="alert">{error}</p>}
        <div className="field">
          <label htmlFor="bot-name">Name</label>
          <input id="bot-name" autoFocus value={draft.name} maxLength={60} placeholder="Researcher, Writer, Ops…" onChange={event => set({ name: event.target.value })} />
        </div>
        <div className="field">
          <label>Colour</label>
          <div className="swatches">
            {HUES.map(hue => (
              <button key={hue} type="button" className="swatch orb" style={{ ['--h' as string]: hue }} aria-label={`Colour ${hue}`} aria-pressed={draft.hue === hue} onClick={() => set({ hue })} />
            ))}
          </div>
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
          <textarea id="bot-instructions" value={draft.instructions} placeholder="What this bot does and how it should answer." onChange={event => set({ instructions: event.target.value })} />
        </div>
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="button" className="primary" onClick={save} disabled={draft.name.trim() === ''}>{bot === undefined ? 'Create bot' : 'Save'}</button>
        </div>
      </div>
    </div>
  )
}
