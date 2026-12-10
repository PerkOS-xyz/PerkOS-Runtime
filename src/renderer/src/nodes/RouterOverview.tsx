import { useEffect, useState } from 'react'
import type { HomeWorkload } from '../../../shared/contract'
import { BUILD_AGENT_EXCLUDED, PLAIN_FOLDER_ELSEWHERE, whyNotComputer, type DestinationReason, type RouterOverview } from '../../../shared/routing'
import { builderAllowance } from '../builder-allowance'
import { builderHoldLine } from '../../../shared/builderHoldLine'

type ActiveOverview = RouterOverview & { computer: NonNullable<RouterOverview['computer']> }

export function useRouterOverview(): ActiveOverview | undefined {
  const [overview, setOverview] = useState<ActiveOverview>()
  useEffect(() => {
    let active = true
    let newestRead = 0
    const read = async (): Promise<void> => {
      const request = ++newestRead
      try {
        const value = await window.perkos.router?.overview?.()
        if (active && request === newestRead) setOverview(value?.computer === undefined ? undefined : { ...value, computer: value.computer })
      } catch {
        // Older paired computers may not have this read.
        if (active && request === newestRead) setOverview(undefined)
      }
    }
    void read()
    const timer = setInterval(() => void read(), 15_000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  return overview
}

function takesLine(code: DestinationReason | null | undefined, project?: string): string {
  if (code == null) return 'Takes moved tasks'
  if (code === 'no free slot' || code === 'no free builder') return 'Takes moved tasks, none free now'
  const reasons = {
    'not answering': 'not answering',
    'old status': 'not answering',
    'other version': 'another version of the app',
    stopped: 'everything is stopped',
    updating: 'it is updating',
    'takes none': 'switched off on that computer',
    'Left out in Project settings': 'Left out in Project settings',
    [BUILD_AGENT_EXCLUDED]: BUILD_AGENT_EXCLUDED,
    excluded: `excluded from ${project}`,
    'merger never builds': `it merges ${project} and never builds`,
    'no folder': `${project} has no folder there`,
    [PLAIN_FOLDER_ELSEWHERE]: PLAIN_FOLDER_ELSEWHERE,
    'held there': `${project} holds new tasks there`,
    'no builder': project === undefined ? 'no builder there' : `no builder for ${project} there`,
    'no ready model': 'no builder has a ready model',
    'project permissions': 'no builder has the required project access',
    'on trial': 'on trial, one moved task at a time until one is Done',
  }
  return `Takes no moved task: ${reasons[code]}`
}

export function ComputerRouting({ overview, id, computer }: {
  overview?: RouterOverview | undefined; id: string; computer?: HomeWorkload['computers'][number] | undefined
}) {
  const status = overview !== undefined && Object.hasOwn(overview.statuses, id) ? overview.statuses[id] : undefined
  const projects = overview?.projects.filter(project => Object.hasOwn(project.whyNot, id)) ?? []
  const idleReason = computer?.idleReason
  const allowance = builderAllowance(status?.limit, status?.builderSetting)
  if (status === undefined && projects.length === 0 && idleReason === undefined) return null
  const hold = status === undefined ? undefined : builderHoldLine(status.hold, status.limit)
  const load = status?.builderLoad
  return <div style={{ flex: '1 0 100%' }}>
    {allowance !== undefined && <div className="hint">{allowance}</div>}
    <section className="computer-routing" aria-label="Moved tasks">
      {status === undefined
        ? <div>{idleReason === undefined || computer === undefined ? 'Builder slots and free agents unavailable'
          : `${computer.builderSlots.used} of ${computer.builderSlots.allowed} builders working`}</div>
        : <div>{status.working} of {status.limit} builders working, {status.builders.filter(builder => builder.free).length} agents free</div>}
      {hold !== undefined && <div>{hold}</div>}
      {load !== undefined && status?.hold?.kind !== 'load' && <div>Builder load · {Math.round(load.load / Math.max(1, load.cores) * 100)}% per core (smoothed 1-minute load)</div>}
      {idleReason !== undefined && <div>{idleReason}</div>}
      {projects.length === 0 && status !== undefined && <div>{takesLine(whyNotComputer(status, Date.now()))}</div>}
      {projects.map(project => <div key={project.id}>
        {projects.length > 1 && <strong>{project.name} · </strong>}
        {takesLine(project.whyNot[id], project.name)}
        {project.skippedBuilders?.[id]?.map((name, index) => <div key={index}>{name} · {BUILD_AGENT_EXCLUDED}</div>)}
      </div>)}
    </section>
  </div>
}

export function RouterSummary({ overview }: { overview: ActiveOverview }) {
  const { computer, projects, lastLook, decisionsLastHour, statuses } = overview
  const name = (id: string): string => statuses[id]?.name ?? id
  const seconds = lastLook === undefined ? 0 : Math.max(0, Math.floor((Date.now() - lastLook.at) / 1000))
  return <section className="router-summary" aria-label="Router">
    {projects.length === 0 && <h2>No project has a router.</h2>}
    {projects.map(project => <div key={project.id}>
      <h2>Router: this computer, for {project.name}</h2>
      <div>{computer.name}</div>
      <div>{project.moves ? 'moves tasks' : 'only writes what it would move'}</div>
      {project.reviewHold.held.length > 0 && project.reviewHold.open.length > 0 && <p className="router-hold">
        {project.reviewHold.held.map(name).join(', ')} {project.reviewHold.held.length === 1 ? 'holds' : 'hold'} new tasks for Review and {project.reviewHold.open.map(name).join(', ')} {project.reviewHold.open.length === 1 ? 'does' : 'do'} not. Their boards differ until the next sync.
      </p>}
    </div>)}
    {projects.length > 0 && <div>
      {lastLook === undefined ? 'No look yet' : `${seconds} s ago, took ${lastLook.durationMs} ms · ${lastLook.ready} tasks ready`} · {decisionsLastHour} decisions in the last hour
    </div>}
  </section>
}
