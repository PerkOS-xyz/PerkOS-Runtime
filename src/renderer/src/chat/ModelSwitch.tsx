import { Cloud, Cpu } from 'lucide-react'
import type { Bot, RuntimeStatus } from '../../../shared/contract'
import { modelGroups, modelName, modelPlace, modelValue, readModelValue } from '../../../shared/model-choice'
import { answers } from '../../../shared/setup'
import { useOnDevice } from '../remote/device'

/**
 * What an agent thinks with, shown in the box the person writes in: on this computer or online, and which model.
 * At the computer it is a list to switch from; on a paired phone or browser it only says what is in use.
 */
export function ModelSwitch({ bot, runtimes, disabled = false, onChange }: {
  bot: Bot
  runtimes: readonly RuntimeStatus[]
  disabled?: boolean
  /** Switch to another runtime and model. Left out where the model cannot be changed. */
  onChange?: (runtime: string, model: string) => void
}) {
  const onDevice = useOnDevice()
  const runtime = runtimes.find(each => each.id === bot.runtime)
  const place = modelPlace(answers(runtime) ? runtime : undefined)
  const current = modelValue(bot.runtime, bot.model)
  const Mark = runtime?.local === true ? Cpu : Cloud
  const fixed = onDevice || onChange === undefined
  return (
    <label className="model-switch" data-place={place} title={runtime === undefined || !answers(runtime) ? `${bot.name} has nothing to think with here` : `${bot.name} thinks with ${modelName(runtime, bot.runtime, bot.model)}. ${runtime.where}.`}>
      <Mark size={13} aria-hidden="true" />
      <span className="model-switch-place">{place}</span>
      {fixed
        ? <span className="model-switch-name">{modelName(runtime, bot.runtime, bot.model)}</span>
        : (
          <select aria-label={`The model ${bot.name} thinks with`} value={current} disabled={disabled} onChange={event => { const picked = readModelValue(event.target.value); onChange(picked.runtime, picked.model) }}>
            {modelGroups(runtimes, bot).map(group => (
              <optgroup key={group.label} label={group.label}>
                {group.options.map(option => <option key={option.value} value={option.value} disabled={!option.ready && option.value !== current}>{option.label}</option>)}
              </optgroup>
            ))}
          </select>
        )}
    </label>
  )
}
