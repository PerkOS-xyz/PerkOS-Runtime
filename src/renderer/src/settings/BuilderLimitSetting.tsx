import { SettingRow, SettingSelect } from './SettingControls'
import { useEffect, useState } from 'react'
import { MAX_BUILDER_LIMIT, type BuilderLimit } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'

export const builderLimitOptions = [
  { value: 'auto', label: 'Auto' },
  ...Array.from({ length: MAX_BUILDER_LIMIT }, (_, index) => {
    const value = String(index + 1)
    return { value, label: value }
  }),
]

export function BuilderLimitSetting({ pressureReason }: { pressureReason?: string | undefined }) {
  const onDevice = useOnDevice()
  const [limit, setLimit] = useState<BuilderLimit>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState('')
  useEffect(() => {
    if (onDevice) return
    void window.perkos.nodes.builderLimit().then(setLimit, failure => setError(String(failure)))
  }, [onDevice])
  if (onDevice) return null

  const save = async (value: string): Promise<void> => {
    setError('')
    setConfirmation('')
    setSaving(true)
    try {
      const saved = await window.perkos.nodes.setBuilderLimit(value === 'auto' ? 'auto' : Number(value))
      setLimit(saved)
      setConfirmation(saved === 'auto'
        ? 'Saved. This computer now sets its builder limit automatically.'
        : `Saved. This computer now runs up to ${saved} ${saved === 1 ? 'builder' : 'builders'} at once.`)
    } catch (failure) {
      setError(`Could not save the builder limit. ${failure}`)
    } finally {
      setSaving(false)
    }
  }

  return <section>
    <SettingRow label="Builder runs at once on this computer" help={<>
      Limit how many builder runs can work at the same time.
      {pressureReason && <span className="computer-pressure-notice" role="status">New builder runs are held at zero. {pressureReason}.</span>}
    </>}>
      <SettingSelect label="Builder runs at once on this computer" value={String(limit ?? '')}
        disabled={limit === undefined || saving} onChange={value => void save(value)}
        options={builderLimitOptions} />
    </SettingRow>
    {confirmation && <p role="status">{confirmation}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
