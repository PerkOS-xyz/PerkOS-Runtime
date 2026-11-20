import { type CSSProperties, useEffect, useState } from 'react'
import type { HomeWorkload } from '../../../shared/contract'
import { HomeCard } from './HomeCard'

function percent(value: number | null | undefined): string {
  return value == null ? 'Unavailable' : `${value}%`
}

export function useHomeWorkload(projectId: string | undefined) {
  const [workload, setWorkload] = useState<HomeWorkload>()
  const [request, setRequest] = useState(0)
  const [status, setStatus] = useState<'reading' | 'ready' | 'failed'>('reading')
  useEffect(() => {
    if (projectId === undefined) return
    let active = true
    window.perkos.home.workload(projectId).then(result => {
      if (!active) return
      setWorkload(result)
      setStatus('ready')
    }, () => {
      if (active) setStatus('failed')
    })
    return () => { active = false }
  }, [projectId, request])

  return {
    workload, status,
    refresh: () => { setStatus('reading'); setRequest(next => next + 1) },
  }
}

export function ComputerLoadCard({ workload, status, refresh }: ReturnType<typeof useHomeWorkload>) {
  const series = workload?.load.series[0]
  const scale = (series?.values ?? []).reduce<number>((max, value) => Math.max(max, value ?? 0), 100)
  const preview = (
    <div className="home-load-preview" aria-busy={status === 'reading'}>
      {status === 'failed' && <p role="status">Could not refresh computer load.</p>}
      {workload === undefined ? status === 'reading' && <p>Reading computer load…</p> : <>
        <p>{series?.label} average</p>
        <ul className="home-load" aria-label="Load per core by computer">
          {workload.computers.map((computer, index) => {
            const value = series?.values[index]
            return <li key={computer.id}>
              <span>{workload.load.labels[index]}</span><b>{percent(value)}</b>
              {value != null && <i aria-hidden="true" style={{ '--load': `${value / scale * 100}%` } as CSSProperties} />}
            </li>
          })}
        </ul>
      </>}
    </div>
  )

  return <HomeCard kind="load" count={workload?.computers.length ?? 0} preview={preview} action={{
    label: 'Refresh load', disabled: status === 'reading', run: refresh,
  }}>
    {workload === undefined && <p>{status === 'failed' ? 'Computer load is unavailable.' : 'Reading computer load…'}</p>}
    {workload?.computers.map((computer, index) => {
      const tasks = workload.tasks.find(item => item.computerId === computer.id)?.byColumn
      return <section className="home-load-detail" key={computer.id}>
        <h3>{computer.name}</h3>
        <p>{workload.load.series.map(period => `${period.label}: ${percent(period.values[index])}`).join(' · ')}</p>
        {computer.reason && <p>{computer.reason}</p>}
        <p>Builder slots: {computer.builderSlots.used ?? 'Unavailable'} / {computer.builderSlots.allowed ?? 'Unavailable'}</p>
        {tasks && <p>{Object.entries(tasks).map(([column, count]) => `${column}: ${count}`).join(' · ')}</p>}
        {computer.agents.length > 0 && <ul>
          {computer.agents.map(agent => <li key={agent.id}>
            <strong>{agent.name}</strong> · {agent.activity ?? 'Activity unavailable'}
            {agent.task && <> · {[agent.task.code, agent.task.name].filter(Boolean).join(' ')}</>}
          </li>)}
        </ul>}
      </section>
    })}
  </HomeCard>
}
