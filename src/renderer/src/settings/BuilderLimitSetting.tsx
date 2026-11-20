import { useEffect, useState } from 'react'
import type { BuilderLimit } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'

export function BuilderLimitSetting() {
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

  return <section className="profile-actions">
    <label>
      Builder runs at once on this computer{' '}
      <select value={limit ?? ''} disabled={limit === undefined || saving} onChange={event => void save(event.target.value)}>
        {limit === undefined && <option value="">—</option>}
        <option value="auto">Auto</option>
        {Array.from({ length: 8 }, (_, index) => index + 1).map(value => <option key={value} value={value}>{value}</option>)}
      </select>
    </label>
    {confirmation && <p role="status">{confirmation}</p>}
    {error && <p role="alert">{error}</p>}
  </section>
}
