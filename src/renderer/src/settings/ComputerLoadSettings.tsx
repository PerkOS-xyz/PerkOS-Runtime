import { useEffect, useState, useSyncExternalStore } from 'react'
import type { WorkFolderStatus } from '../../../shared/contract'
import { builderHoldLine } from '../../../shared/builderHoldLine'
import { useNodeLoad } from '../nodes/useNodeLoad'
import { useOnDevice } from '../remote/device'
import { BuilderLimitSetting } from './BuilderLimitSetting'
import { RouterTakesSetting } from './RouterTakesSetting'
import { SettingRow, SettingSelect } from './SettingControls'

function percent(value: number | undefined, label: string): string {
  return value === undefined ? 'Unavailable' : `${Math.round(value)}% ${label}`
}

const workFolderAtWindow = "The work folder can be changed only at this computer's own window."

function workFolderError(failure: unknown, fallback: string): string {
  const message = failure instanceof Error ? failure.message : String(failure ?? '')
  return message.includes('on the computer itself, not from a browser or a phone.') ? workFolderAtWindow : message || fallback
}

function WorkFolderSetting() {
  const onDevice = useOnDevice()
  const [storage, setStorage] = useState<WorkFolderStatus>()
  const [disk, setDisk] = useState('')
  const [saving, setSaving] = useState(false)
  const [readError, setReadError] = useState('')
  const [chooseError, setChooseError] = useState('')
  useEffect(() => {
    if (onDevice) return
    let active = true
    const refresh = async () => {
      try {
        const value = await window.perkos.nodes.workFolder()
        if (active) {
          setStorage(value)
          setReadError('')
        }
      } catch (failure) {
        if (active) setReadError(workFolderError(failure, 'Could not read the work folder.'))
      }
    }
    void refresh()
    const timer = setInterval(refresh, 10_000)
    return () => { active = false; clearInterval(timer) }
  }, [onDevice])
  if (onDevice || chooseError === workFolderAtWindow || readError) {
    return <section><p className="hint" role={onDevice ? undefined : 'alert'}>
      {onDevice || chooseError === workFolderAtWindow ? workFolderAtWindow : readError}
    </p></section>
  }

  const options = [
    { value: '', label: 'Browse folders' },
    ...(storage?.disks.map(each => ({ value: each.path, label: `${each.name} · ${(each.freeBytes / 1e9).toFixed(1)} GB free` })) ?? []),
  ]
  const selected = options.some(each => each.value === disk) ? disk : ''
  const choose = async (location: string | null) => {
    setSaving(true)
    setChooseError('')
    try { setStorage(await window.perkos.nodes.chooseWorkFolder(location)) }
    catch (failure) { setChooseError(workFolderError(failure, 'Could not change the work folder.')) }
    finally { setSaving(false) }
  }
  return <section>
    <SettingRow label="Work folder" help={<>
      <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{storage?.path ?? 'Reading the work folder…'}</span>
      <span>Change the folder for new tasks while this computer is idle.</span>
    </>}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <SettingSelect label="Work folder disk" options={options} value={selected} disabled={!storage || saving} onChange={setDisk} />
        <button type="button" disabled={!storage || saving} onClick={() => { if (storage) void choose(selected || storage.path) }}>Choose folder</button>
        {storage && (storage.path !== storage.defaultPath || !storage.available) &&
          <button type="button" className="ghost" disabled={saving} onClick={() => void choose(null)}>Use default</button>}
      </div>
    </SettingRow>
    {storage?.available === false && <p role="status">Work folder unavailable. Reconnect its disk or choose an available folder.</p>}
    {chooseError && <p role="alert">{chooseError}</p>}
  </section>
}

export function ComputerLoadSettings() {
  const store = useNodeLoad(true)
  const load = useSyncExternalStore(store.subscribe, store.get)
  const sample = load?.latest
  const reason = load?.memoryPressure && sample && sample.limits?.builders === 0
    ? builderHoldLine({ kind: 'pressure', memoryFreePercent: sample.memoryFreePercent,
      ...(sample.swapUsedPercent === undefined ? {} : { swapUsedPercent: sample.swapUsedPercent }) }, 0)
    : undefined

  return <div className="computer-load-settings">
    <BuilderLimitSetting pressureReason={reason} />
    <RouterTakesSetting />
    <WorkFolderSetting />
    <section className="computer-load-card" aria-labelledby="computer-load-title" data-measured={sample ? true : undefined}>
      <h3 id="computer-load-title">Pressure and load</h3>
      <dl>
        <div><dt>Memory</dt><dd>{percent(sample?.memoryFreePercent, 'free')}</dd></div>
        <div><dt>Swap</dt><dd>{percent(sample?.swapUsedPercent, 'used')}</dd></div>
        <div><dt>Processor</dt><dd>{percent(sample?.cpuBusy, 'busy')}</dd></div>
        <div><dt>Active builder runs</dt><dd>{sample?.work.agents ?? 'Unavailable'}</dd></div>
        <div><dt>Free disk</dt><dd>{sample?.diskFreeBytes === undefined ? 'Unavailable' : `${(sample.diskFreeBytes / 1024 ** 3).toFixed(1)} GiB`}</dd></div>
      </dl>
    </section>
  </div>
}
