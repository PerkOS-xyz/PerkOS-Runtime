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
