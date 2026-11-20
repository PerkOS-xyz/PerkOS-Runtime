import { useId, useState } from 'react'
import type { WorkloadCharts } from '../../../shared/sparky-workload'

type Chart = WorkloadCharts[number]

const colors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--ok)']
const color = (index: number) => colors[index] ?? 'hsl(' + Math.round(index * 137.508 % 360) + ' 55% 55%)'
const swatch = (index: number) => <i aria-hidden="true" style={{ background: color(index) }} />

function Bars({ chart }: { chart: Extract<Chart, { kind: 'bar' | 'stacked bar' }> }) {
  const stacked = chart.kind === 'stacked bar'
  const unit = stacked ? '' : '%'
  const max = chart.labels.reduce((largest, _, index) => {
    const values = chart.series.map(series => series.values[index] ?? 0)
    return Math.max(largest, stacked ? values.reduce((sum, value) => sum + value, 0) : Math.max(...values))
  }, stacked ? 1 : 100)
  return <>
    {stacked && <ul className="workload-legend">{chart.series.map(({ label }, index) =>
      <li key={label}>{swatch(index)}{label}</li>)}</ul>}
    <ul className="workload-rows">
      {chart.labels.map((label, index) => <li key={index}>
        <strong>{label}</strong>
        {stacked && <div className="workload-track" aria-hidden="true">
          {chart.series.map((series, order) =>
            <i key={series.label} style={{ width: ((series.values[index] ?? 0) / max * 100) + '%', background: color(order) }} />)}
        </div>}
        <ul className={stacked ? 'workload-legend' : 'workload-measures'}>
          {chart.series.map((series, order) => {
            const value = series.values[index]
            return <li key={series.label}>
              {stacked ? <>{swatch(order)}<span className="workload-visually-hidden">{series.label}: </span></> : <span>{series.label}</span>}
              <b>{value == null ? 'Unavailable' : value + unit}</b>
              {!stacked && value != null && <div className="workload-track" aria-hidden="true">
                <i style={{ width: (value / max * 100) + '%', background: color(order) }} />
              </div>}
            </li>
          })}
        </ul>
      </li>)}
    </ul>
  </>
}

function Pie({ slices }: { slices: Extract<Chart, { kind: 'pie' }>['slices'] }) {
  const total = slices.reduce((sum, slice) => sum + slice.value, 0)
  let end = 0
  const stops = slices.flatMap(({ value }, index) => {
    if (value === 0) return []
    const start = end
    end += value
    return color(index) + ' ' + (start / total * 100) + '% ' + (end / total * 100) + '%'
  })
  const style = total === 0 ? undefined : { background: stops.length === 1
    ? color(slices.findIndex(slice => slice.value > 0))
    : 'conic-gradient(' + stops.join(', ') + ')' }
  return <div className="workload-pie">
    <div className="workload-disc" aria-hidden="true" style={style} />
    <ul className="workload-legend">
      {slices.map(({ label, value, percent }, index) =>
        <li key={index}>{swatch(index)}<span>{label}</span><b>{value} ({percent}%)</b></li>)}
    </ul>
  </div>
}

function Agents({ chart }: { chart: Extract<Chart, { kind: 'table' }> }) {
  if (chart.series.length === 0) return <p>No agents reported.</p>
  return <table aria-label={chart.title}>
    <thead><tr><th scope="col">Agent</th><th scope="col">Activity</th><th scope="col">Task</th></tr></thead>
    <tbody>{chart.series.map(({ values: [computer, agent, activity, code, task, column] }, index) =>
      <tr key={index}>
        <th scope="row">{agent}<small>{computer}</small></th>
        <td>{activity ?? 'Unavailable'}</td>
        <td>{[code, task].filter(Boolean).join(' ') || '—'}{column && <small>{column}</small>}</td>
      </tr>)}</tbody>
  </table>
}

export function SparkyWorkloadCard({ projectId, initialCharts, summary }: {
  projectId: string; initialCharts: WorkloadCharts; summary: string
}) {
  const [refreshed, setRefreshed] = useState<WorkloadCharts>()
  const [status, setStatus] = useState<'loading' | 'error' | 'updated'>()
  const heading = useId()
  async function refresh() {
    setStatus('loading')
    try {
      setRefreshed(await window.perkos.projects.sparky.workload(projectId))
      setStatus('updated')
    } catch {
      setStatus('error')
    }
  }
  return <>
    <p className="workload-summary">{summary}</p>
    <section className="sparky-card sparky-workload" aria-labelledby={heading}>
      <div className="sparky-card-head">
        <span id={heading}>Workload</span>
        <button type="button" className="ghost" onClick={() => void refresh()} disabled={status === 'loading'}>Refresh</button>
      </div>
      <div role="status" className={status === 'error' ? 'workload-error' : 'workload-visually-hidden'}>
        {status === 'loading' ? 'Refreshing workload…' : status === 'error' ? 'Could not refresh workload.' : status === 'updated' ? 'Workload refreshed.' : ''}
      </div>
      {(refreshed ?? initialCharts).map(chart => <section key={chart.title} className="workload-chart" aria-label={chart.title}>
        <h3>{chart.title}</h3>
        {chart.kind === 'pie' ? <Pie slices={chart.slices} /> : chart.kind === 'table' ? <Agents chart={chart} /> : <Bars chart={chart} />}
      </section>)}
    </section>
  </>
}
