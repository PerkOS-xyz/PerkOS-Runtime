import { useEffect, useState } from 'react'
import type { BuilderLimit } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'

export function BuilderLimitSetting() {
  const onDevice = useOnDevice()
  const [limit, setLimit] = useState<BuilderLimit>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (onDevice) return
    void window.perkos.nodes.builderLimit().then(setLimit, failure => setError(String(failure)))
  }, [onDevice])
  if (onDevice) return null

  const save = async (value: string): Promise<void> => {
    setError('')
    setSaving(true)
    try {
      setLimit(await window.perkos.nodes.setBuilderLimit(value === 'auto' ? 'auto' : Number(value)))
    } catch (failure) {
      setError(String(failure))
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
    {error && <p role="alert">{error}</p>}
  </section>
}
