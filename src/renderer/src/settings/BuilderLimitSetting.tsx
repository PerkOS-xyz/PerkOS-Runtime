import { SettingRow, SettingSelect } from './SettingControls'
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

  return <section>
    <SettingRow label="Builder runs at once on this computer" help="Limit how many builder runs can work at the same time.">
      <SettingSelect label="Builder runs at once on this computer" value={String(limit ?? '')}
        disabled={limit === undefined || saving} onChange={value => void save(value)}
        options={[{ value: 'auto', label: 'Auto' }, ...Array.from({ length: 8 }, (_, index) => {
          const value = String(index + 1)
          return { value, label: value }
        })]} />
    </SettingRow>
    {error && <p role="alert">{error}</p>}
  </section>
}
