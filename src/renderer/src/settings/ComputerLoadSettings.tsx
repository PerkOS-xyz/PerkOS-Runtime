import { useSyncExternalStore } from 'react'
import { builderHoldLine } from '../nodes/builderHoldLine'
import { useNodeLoad } from '../nodes/useNodeLoad'
import { BuilderLimitSetting } from './BuilderLimitSetting'
import { RouterTakesSetting } from './RouterTakesSetting'

function percent(value: number | undefined, label: string): string {
  return value === undefined ? 'Unavailable' : `${Math.round(value)}% ${label}`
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
