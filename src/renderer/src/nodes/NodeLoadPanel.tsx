import { useSyncExternalStore } from 'react'
import { NODE_LOAD_HISTORY_MS, type NodeLoadSample } from '../../../shared/contract'
import { builderAllowance } from '../builder-allowance'
import type { NodeLoads, NodeLoadStore } from './useNodeLoad'

const percent = (value: number) => `${Number(value.toFixed(1))}%`
const memoryBusy = (free: number) => 100 - free

function Gauge({ label, value, max, detail }: { label: string; value: number; max: number; detail: string }) {
  const fill = Math.min(100, Math.max(0, value / max * 100))
  const state = fill < 60 ? 'room' : fill <= 85 ? 'busy' : 'full'
  return <div className="node-load-gauge" data-state={state} role="meter" aria-label={label}
    aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(max, Math.max(0, value))} aria-valuetext={detail}>
    <svg viewBox="0 0 100 55" aria-hidden="true">
      <path className="node-load-track" d="M 7 49 A 43 43 0 0 1 93 49" />
      <path className="node-load-fill" d="M 7 49 A 43 43 0 0 1 93 49" pathLength={100}
        strokeDasharray={`${fill} 100`} />
    </svg>
    <strong>{detail}</strong>
    <span>{label}</span>
  </div>
}

function Counter({ label, count, limit, detail }: { label: string; count: number; limit?: number | undefined; detail?: string }) {
  return <div><dt>{label}</dt><dd>{limit === undefined ? count : `${count} / ${limit}`}{detail && <small> · {detail}</small>}</dd></div>
}

export function NodeLoadPanel({ store, id, offline, fixture }: {
  store: NodeLoadStore
  id: string | undefined
  offline: boolean | undefined
  fixture: NodeLoads | undefined
}) {
  const live = useSyncExternalStore(store.subscribe, () => store.get(id))
  const load = fixture === undefined ? live : id === undefined ? fixture.local : fixture.linked[id]
  if (fixture === undefined && live === undefined) return null
  if (offline || !load?.latest) return <section className="node-load" aria-label="Computer load">No data</section>

  const sample = load.latest
  const memory = memoryBusy(sample.memoryFreePercent)
  const perCore = sample.loadAverage[0] / Math.max(1, sample.cores)
  const start = sample.at - NODE_LOAD_HISTORY_MS
  const points = (value: (item: NodeLoadSample) => number) => load.series.map(item => {
    const x = (item.at - start) / NODE_LOAD_HISTORY_MS * 239 + 0.5
    const y = (100 - value(item)) / 100 * 46 + 1
    return `${x.toFixed(2)},${y.toFixed(2)}`
  }).join(' ')

  return <section className="node-load" aria-label="Computer load">
    <div className="node-load-gauges">
      <Gauge label="CPU" value={sample.cpuBusy} max={100} detail={percent(sample.cpuBusy)} />
      <Gauge label="Memory" value={memory} max={100} detail={percent(memory)} />
      <Gauge label="Load per core" value={perCore} max={1} detail={perCore.toFixed(2)} />
    </div>
    <dl className="node-load-work">
      {sample.tempC !== undefined && <div>
        <dt>CPU package</dt>
        <dd>{Number(sample.tempC.toFixed(1))} °C{sample.tempCriticalC === undefined ? '' : ` / ${Number(sample.tempCriticalC.toFixed(1))} °C critical`}</dd>
      </div>}
      <Counter label="Builders" count={sample.work.agents} limit={sample.limits?.builders}
        detail={builderAllowance(sample.limits?.builders, sample.limits?.builderSetting)} />
      <Counter label="Checks" count={sample.work.checks} limit={sample.limits?.checks} />
      <Counter label="Reviews" count={sample.work.reviews} />
      <Counter label="Merges" count={sample.work.merges} />
      <Counter label="Queued" count={sample.work.queued} />
    </dl>
    <figure className="node-load-history">
      <svg viewBox="0 0 240 48" preserveAspectRatio="none" role="img" aria-label="CPU and memory usage over the last 10 minutes">
        <path className="node-load-grid" d="M0 1H240 M0 24H240 M0 47H240" fill="none" vectorEffect="non-scaling-stroke" />
        <polyline className="node-load-cpu" points={points(item => item.cpuBusy)} fill="none" vectorEffect="non-scaling-stroke" />
        <polyline className="node-load-memory" points={points(item => memoryBusy(item.memoryFreePercent))} fill="none" vectorEffect="non-scaling-stroke" />
      </svg>
      <figcaption><span>Last 10 min</span><span className="node-load-cpu">CPU</span><span className="node-load-memory">Memory</span></figcaption>
    </figure>
  </section>
}
