import { useEffect, useState } from 'react'
import { useOnDevice } from '../remote/device'

export function RouterTakesSetting() {
  const onDevice = useOnDevice()
  const [takes, setTakes] = useState<boolean>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (onDevice) return
    void window.perkos.router.takes().then(setTakes, failure => setError(String(failure)))
  }, [onDevice])
  if (onDevice) return null

  const save = async (value: boolean): Promise<void> => {
    setError('')
    setSaving(true)
    try {
      setTakes(await window.perkos.router.setTakes(value))
    } catch (failure) {
      setError(String(failure))
    } finally {
      setSaving(false)
    }
  }

  return <section className="profile-actions">
    <label>
      <input type="checkbox" role="switch" checked={takes ?? false} disabled={takes === undefined || saving} onChange={event => void save(event.target.checked)} />
      {' '}Take tasks from other computers
    </label>
    {error && <p role="alert">{error}</p>}
  </section>
}
