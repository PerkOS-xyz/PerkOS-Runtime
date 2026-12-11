import type { RuntimeStatus } from '../../shared/contract'

export function RuntimeModelOptions({ runtime, runtimeId, value }: { runtime?: RuntimeStatus; runtimeId: string; value: string }) {
  const unlisted = runtimeId === 'codex' && value !== '' && !runtime?.models.includes(value)
  return (
    <>
      <option value="">Default{runtime?.defaultModel ? ` (${runtime.defaultModel})` : ''}</option>
      {runtime?.models.map(model => (
        <option key={model} value={model}>{runtime.aliasModels?.[model] ? `${model} (${runtime.aliasModels[model]})` : runtime.modelCatalog?.find(entry => entry.slug === model)?.displayName ?? model}</option>
      ))}
      {unlisted && <option value={value}>{value} (not in this CLI's list)</option>}
    </>
  )
}

/** One built-in model is selected per computer. The agent uses that computer's default. */
export function BuiltinModelReadiness({ runtime, computer }: { runtime?: RuntimeStatus; computer?: string }) {
  const where = computer ?? 'this computer'
  const view = runtime?.builtin
  if (view === undefined) {
    return <span className="hint" role="status">Local model details are unavailable on {where}.</span>
  }

  const selected = view.models.find(model => model.id === runtime?.defaultModel)
  if (selected === undefined || !selected.fitsMemory || !selected.onDisk) {
    const why = view.computer.blocked ?? (selected !== undefined && !selected.fitsMemory
      ? `${selected.label} exceeds the model memory budget on ${where}.`
      : 'No local model is ready to use.')
    return <span className="hint" role="status">{why} Check Settings → Models on {where}, or select another runtime.</span>
  }

  const plan = view.execution
  const number = (value: number) => value.toLocaleString()
  const gb = (value: number) => `${value.toFixed(1)} GB`
  const free = view.computer.freeMemory
  const memory = free !== undefined && Math.abs(Date.now() - free.at) <= 30_000
    ? `${gb(free.gb)} free at ${new Date(free.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}`
    : 'Current free memory unknown'
  return (
    <span className="hint" role="status">
      {`${selected.label}${selected.quantization === undefined ? '' : ` · ${selected.quantization}`} on ${where}.`}
      {plan !== undefined && ` ${number(plan.context)} tokens per request, up to ${plan.slots} ${plan.slots === 1 ? 'request' : 'concurrent requests'}${plan.pending ? ' after the next model start' : ''}.`}
      {selected.loaded !== undefined && (plan === undefined || plan.pending) && ` Currently loaded with ${number(selected.loaded.context)} tokens per request.`}
      {` Estimated memory ${gb(selected.needMemoryGb)} of ${gb(view.computer.budgetGb)} budget. ${memory}.`}
    </span>
  )
}
