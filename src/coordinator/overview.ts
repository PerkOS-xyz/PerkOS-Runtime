import { buildNumber } from '../shared/build-version'
import type { HomeSummary, Project } from '../shared/contract'
import type { SparkyStatus } from '../shared/sparky-status'
import type { Coordinator } from './client'
import { readComputers } from './workload'

export interface CoordinatorBuild {
  version: string | undefined
  toolNames: readonly string[]
  readAppToolNames(version: string): Promise<readonly string[] | undefined>
}

async function visibleBoardProgress(client: Pick<Coordinator, 'call'>, unavailable: readonly { id: string; name: string }[]) {
  if (unavailable.length === 0) return []
  try {
    const { projects } = await client.call<Pick<HomeSummary, 'projects'>>('home.summary')
    const byId = new Map(projects.map(project => [project.projectId, project]))
    return unavailable.flatMap(({ id, name }) => {
      const progress = byId.get(id)
      return progress === undefined ? [] : [{
        project: { id, name }, open: progress.total - progress.done, review: progress.review, done: progress.done,
      }]
    })
  } catch {
    // Older or disconnected apps may have no readable board summary.
    return []
  }
}

async function updateNotice(build: CoordinatorBuild | undefined, appVersion: string | undefined): Promise<string | undefined> {
  if (build === undefined || appVersion === undefined) return
  const started = buildNumber(build.version)
  const current = buildNumber(appVersion)
  if (started === undefined || current === undefined || current <= started) return

  const appTools = await build.readAppToolNames(appVersion)
  const missing = appTools?.filter(name => !build.toolNames.includes(name))
  return [
    `The PerkOS app (v${appVersion}) is newer than this coordinator (v${build.version}).`,
    missing === undefined ? 'Could not read the app’s current tool list.' : missing.length ? `This coordinator lacks ${missing.join(', ')}.` : '',
    'Restart the PerkOS coordinator connection to load the current tools.',
  ].filter(Boolean).join('\n')
}

export async function overview(client: Pick<Coordinator, 'call'>, build?: CoordinatorBuild) {
  const [{ nodes, readings }, projectResults] = await Promise.all([
    readComputers(client, false),
    client.call<Array<Pick<Project, 'id' | 'name'>>>('projects.list').then(projects =>
      Promise.all(projects.map(async ({ id, name }) => {
        const project = { id, name }
        try {
          return { project, status: await client.call<SparkyStatus>('projects.sparky.overview', [id]) }
        } catch (error) {
          return { project, reason: error instanceof Error ? error.message : 'The project status could not be read.' }
        }
      }))),
  ])
  const statuses = projectResults.flatMap(({ project, status }) => status === undefined ? [] : [{ project, status }])
  const unavailableProjects = projectResults.flatMap(({ project, reason }) => reason === undefined ? [] : [{ ...project, reason }])
  const [notice, boardProgress] = await Promise.all([updateNotice(build, nodes[0]?.version), visibleBoardProgress(client, unavailableProjects)])
  const computers = readings.map(({ id, name, online, lastSeenAt, loadPerCorePercent, builderSlots, reason, errors }) => ({
    id, name, online, lastSeenAt, loadPerCorePercent, builderSlots, reason, errors,
  }))
  const items = statuses.flatMap(({ project, status }) => status.groups.flatMap(group =>
    group.items.map(item => ({ project, ...item }))))
  const needsPerson = items.flatMap(({ personAction, activity, ...item }) => personAction === undefined ? [] : [{ ...item, action: personAction }])
  const stuck = items.flatMap(({ causeCode, personAction, activity, ...item }) => causeCode === undefined ? [] : [{ ...item, causeCode }])
  const running = [
    ...statuses.flatMap(({ project, status }) => status.running.map(item => ({
      project, ...item, ...(item.state === 'idle' ? {} : { phase: item.phase ?? 'build' }),
    }))),
    ...items.flatMap(({ project, taskId, code, name, activity }) => activity === undefined ? [] : [{ project, taskId, code, name, ...activity }]),
  ]
  const lastMerges = statuses.flatMap(({ project, status }) => status.merged.map(item => ({ project, ...item })))
    .sort((a, b) => b.at - a.at).slice(0, 10)
  const offline = computers.filter(computer => !computer.online)
  const working = running.filter(run => run.state === 'working').length
  const queued = running.filter(run => run.state === 'queued').length
  const idle = running.filter(run => run.state === 'idle').length
  const fixing = stuck.filter(item => item.repairing).length
  const decisions = needsPerson.slice(0, 3).map(item => `${item.code ?? item.name} (${item.action.replace(/\.$/, '')})`).join(', ')
  const locations = [...new Set(running.filter(run => run.state === 'working').map(run => run.computer))]
  const where = locations.length === 0 ? '' : ` on ${locations.slice(0, 3).join(', ')}${locations.length > 3 ? ' and other computers' : ''}`
  const live = unavailableProjects.length === 0 || statuses.length > 0 ? [
    needsPerson.length === 0 ? 'Nothing reported needs your decision.' : `${needsPerson.length} items need you, including ${decisions}${needsPerson.length > 3 ? ' and more listed below' : ''}.`,
    `${working} tasks are running${where} and ${queued} are queued.`,
    idle === 0 ? '' : idle === 1 ? '1 task is idle in In progress.' : `${idle} tasks are idle in In progress.`,
    `${stuck.length} items are stuck. The app is handling ${fixing} of them on its own.`,
    lastMerges.length === 0 ? 'There are no merges to report.' : `The latest merge was ${lastMerges[0]!.code ?? lastMerges[0]!.name}.`,
  ] : []
  const closed = boardProgress.reduce((total, project) => total + project.done, 0)
  const open = boardProgress.reduce((total, project) => total + project.open, 0)
  const inReview = boardProgress.reduce((total, project) => total + project.review, 0)
  const summary = [
    unavailableProjects.length === 0 ? '' : `Live status is unavailable for ${unavailableProjects.length} of ${projectResults.length} visible projects.`,
    boardProgress.length === 0 ? '' : `Visible board progress for ${boardProgress.length} of those projects shows ${open} open tasks, including ${inReview} in Review, and ${closed} Done.`,
    unavailableProjects.length > 0 && statuses.length > 0 ? `Live details cover ${statuses.length} of ${projectResults.length} visible projects.` : '',
    ...live,
    offline.length === 0 ? (computers.length === 0 ? 'There are no computers to report.' : 'All computers are online.') : `Offline computers include ${offline.slice(0, 3).map(({ name }) => name).join(', ')}${offline.length > 3 ? ` and ${offline.length - 3} more` : ''}.`,
  ].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
  return { summary: notice === undefined ? summary : `${notice}\n\n${summary}`, needsPerson, running, stuck, computers, lastMerges, unavailableProjects,
    ...(boardProgress.length === 0 ? {} : { boardProgress }),
    failures: statuses.map(({ project, status }) => ({ project, summary: status.failures })),
  }
}
