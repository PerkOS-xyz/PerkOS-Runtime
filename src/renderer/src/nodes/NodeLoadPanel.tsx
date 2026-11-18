import { NODE_LOAD_HISTORY_MS, type NodeLoad, type NodeLoadSample } from '../../../shared/contract'

const percent = (value: number) => `${Number(value.toFixed(1))}%`
const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`
const memoryBusy = (free: number) => 100 - free

function LoadBar({ label, value, detail, kind }: { label: string; value: number; detail: string; kind: string }) {
  return <div className="node-load-metric" data-kind={kind}>
    <div><strong>{label}</strong><span>{detail}</span></div>
    <meter min={0} max={100} value={value} aria-label={label} className="node-load-bar" />
  </div>
}

export function NodeLoadPanel({ load, offline = false }: { load?: NodeLoad | undefined; offline?: boolean }) {
  const sample = load?.latest
  if (!sample) return <section className="node-load" aria-label="Computer load" data-offline={offline}>
    {offline ? 'Offline · No load sample received' : 'Waiting for a load sample…'}
  </section>

  const memory = memoryBusy(sample.memoryFreePercent)
  const peak = Math.max(sample.cpuBusy, memory)
  const level = peak < 60 ? 'Room for work' : peak <= 85 ? 'Busy' : 'Full'
  const history = load.series
  const start = sample.at - NODE_LOAD_HISTORY_MS
  const points = (value: (item: NodeLoadSample) => number) => history.map(item => {
    const x = (item.at - start) / NODE_LOAD_HISTORY_MS * 239 + 0.5
    const y = (100 - value(item)) / 100 * 46 + 1
    return `${x.toFixed(2)},${y.toFixed(2)}`
  }).join(' ')

  return <section className="node-load" aria-label="Computer load" data-offline={offline} data-level={level}>
    <div className="node-load-main">
      <div className="node-load-status">
        <strong>{level}</strong>
        {offline && <span>Offline · Last sample <time dateTime={new Date(sample.at).toISOString()}>{new Date(sample.at).toLocaleString()}</time></span>}
        <span>{(sample.loadAverage[0] / sample.cores).toFixed(2)} load per core · {sample.cores} cores</span>
      </div>
      <div className="node-load-meters">
        <LoadBar label="CPU" value={sample.cpuBusy} detail={percent(sample.cpuBusy)} kind="cpu" />
        <LoadBar label="Memory" value={memory} detail={`${percent(memory)} · ${gib(sample.memoryUsedBytes)} used`} kind="memory" />
      </div>
      <div className="node-load-work">
        <span>{sample.work.agents} agents</span>
        <span>{sample.work.checks} checks</span>
        <span>{sample.work.reviews} reviews</span>
        <span>{sample.work.merges} merges</span>
        <span>{sample.work.queued} queued</span>
      </div>
    </div>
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
