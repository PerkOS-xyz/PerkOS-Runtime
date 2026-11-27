import { recoveryHistory, recoveryProblem, signedOutModel } from './sparky-recovery-shot'
import type { Bot, ChatMessage, HomeSummary, HomeWorkload, KnowledgeNoteView, PerkosApi, ProjectProgress, RuntimeStatus } from '../../shared/contract'
import type { StatFacts } from '../../shared/stats'
import type { SpeechApi } from '../../shared/speech'
import { AppShell } from './AppShell'
import { HomeView } from './home/HomeView'
import { MergeUpdateWait } from './nodes/LocalUpdate'
import { SPARKY_AVATAR } from '../../shared/avatars'
import { builderIdleLine, builderIdleNotice } from '../../shared/builder-idle'

const hour = 3_600_000
const project: ProjectProgress = {
  projectId: 'runtime', orgId: 'perkos', name: 'Runtime changes', total: 36, done: 21, doneToday: 21,
  review: 3, working: 5, agentIds: [], at: 0,
  building: sampleTasks('Improve runtime behavior', 5).map((task, index) => ({
    ...task, code: `TASK-${index + 8}`, ownerNode: index < 3 ? 'here' : 'mini', agentName: index < 3 ? 'Ada' : 'Scout',
  })),
  home: {
    repository: true, components: ['flow', 'problems', 'load', 'open-tasks-by-computer', 'pull-requests', 'merges'],
    flow: {
      Backlog: sampleTasks('Plan runtime follow-up', 7),
      'In progress': sampleTasks('Improve runtime behavior', 5),
      Review: sampleTasks('Check a runtime change', 3),
      Done: sampleTasks('Finish a runtime fix', 21),
    },
    problems: { failed: 0, sentBack: 0, mergeBlocked: 0 }, pullRequests: 3, merges: 18, mergedToday: 4,
  },
}
function sampleTasks(name: string, count: number) {
  return Array.from({ length: count }, (_, index) => ({ id: String(index), name: `${name} ${index + 1}` }))
}
const research: ProjectProgress = { projectId: 'research', orgId: 'perkos', name: 'Customer research', total: 8, done: 5, doneToday: 0, review: 0, working: 2, agentIds: [], at: 0 }
const sparky: Bot = { id: 'sparky', name: 'Sparky', role: 'coordinator', avatar: SPARKY_AVATAR, runtime: 'local', model: '', instructions: '', createdAt: 0 }
const noop = () => {}
const computers = [{ id: 'here', name: 'PerkOS' }, { id: 'mini', name: 'Mac mini' }, { id: 'studio', name: 'Mac Studio' }]
const loads = [82, 39, null]
const workload: HomeWorkload = {
  load: {
    title: 'Load per core by computer (%)', kind: 'bar', labels: computers.map(computer => computer.name),
    series: [
      { label: '1 minute', values: loads },
      { label: '5 minutes', values: [66, 43, null] },
      { label: '15 minutes', values: [58, 35, null] },
    ],
  },
  computers: computers.map((computer, index) => ({
    ...computer, online: index < 2, lastSeenAt: null, version: null, cores: index < 2 ? 8 : null,
    loadAverage: null, loadPerCorePercent: [loads[index] ?? null], cpuBusyPercent: null, memoryFreePercent: null, swapUsedPercent: null,
    builderSlots: { used: index === 0 ? 0 : index === 1 ? 1 : null, allowed: index === 0 ? 0 : index === 1 ? 3 : null, setting: index === 0 ? 'auto' : index === 1 ? 3 : null }, agents: [],
    ...(index === 0 && { builderHold: { kind: 'pressure' as const, memoryFreePercent: 7, swapUsedPercent: 89 } }),
    ...(index === 1 && { idleReason: builderIdleLine(2) }),
    ...(index === 2 && { reason: 'This computer is offline.' }),
  })),
  tasks: [],
  openTasks: {
    title: 'Open tasks by computer', kind: 'pie',
    slices: computers.map((computer, index) => ({
      label: computer.name, value: [7, 5, 3][index]!, percent: [47, 33, 20][index]!,
    })),
  },
  openTaskGroups: computers.map((computer, index) => {
    const status = (['Backlog', 'In progress', 'Review'] as const)[index]!
    return { computerId: computer.id, name: computer.name, tasks: project.home!.flow![status].map(task => ({ ...task, status })) }
  }),
}
const waiting: HomeSummary['review'] = [
  { questionId: 'research-question', name: 'Coordinator question', projectId: research.projectId, orgId: research.orgId, reason: 'Open question', ownerNode: 'here', since: Date.now() - 27 * hour, action: 'open' },
  { taskId: 'task-22', code: 'TASK-22', name: 'Check the paired phone layout', projectId: project.projectId, orgId: project.orgId, reason: 'Ready for your review', ownerNode: 'mini', since: Date.now() - 2 * hour, action: 'open' },
  { taskId: 'task-23', code: 'TASK-23', name: 'Ship the activity report', projectId: project.projectId, orgId: project.orgId, reason: 'Ready to merge', ownerNode: 'studio', since: Date.now() - hour, action: 'open-pull-request', pr: 'https://github.com/example/runtime/pull/23' },
  { taskId: 'task-24', name: 'Check the activity report', projectId: project.projectId, orgId: project.orgId, reason: 'Ready for your review', ownerNode: 'here', since: Date.now() - hour / 2, action: 'open' },
]
const facts = ({ from, to }: { from: number; to: number }): StatFacts => ({
  nodeId: 'here', nodeName: 'PerkOS', from, to,
  projects: [{ id: project.projectId, name: project.name }], agents: [], steps: [], reviews: [], tasks: [],
  done: Array.from({ length: 21 }, (_, index) => ({
    taskId: String(index), projectId: project.projectId, name: 'Finish a runtime task',
    at: to - 1000 * index, ownerNode: computers[index < 9 ? 0 : index < 15 ? 1 : 2]!.id,
  })),
  held: [{ projectId: project.projectId, ms: 35 * 60_000, limit: 5 }],
})

const noteSamples = [
  ['Decisions', 'Keep context within the model window'],
  ['Decisions', 'Review changes in small pull requests'],
  ['Learned', 'Check the agent’s working folder'],
  ['Learned', 'Verify local model task completion'],
  ['Stack', 'Use the built-in local model'],
  ['Goal', 'Finish small tasks reliably'],
]
const notes: KnowledgeNoteView[] = noteSamples.map(([category = '', title = ''], index) => ({
  id: String(index), scopeId: 'project:runtime', category, title, path: `runtime/${index}.md`, updatedAt: 0, excerpt: title,
}))

const shotOptions = new URLSearchParams(location.search)
const shot = shotOptions.get('shot')
const rulesToReview = shot === 'home-rules' ? [
  { id: 'files', projectId: project.projectId, rule: 'Keep changes within the allowed files.', since: Date.now() - hour, tasks: ['TASK-636', 'TASK-651', 'TASK-658'] },
  { id: 'checks', projectId: project.projectId, rule: 'Record the checks that passed.', since: Date.now() - hour, tasks: ['TASK-666'] },
] : undefined
if (shotOptions.has('idleBuilders')) {
  workload.idleNotice = builderIdleNotice({
    idleReason: 'Nothing is ready to build.',
    waitingGroups: [{ kind: 'parent', count: 2, taskIds: ['child1', 'child2'] }, { kind: 'person', count: 1, taskIds: ['review'] }],
  }, [{ id: 'runtime', name: 'Runtime changes', merger: { nodeId: 'here', agentId: sparky.id, name: sparky.name } }], computers)
}
const recovery = shot === 'home-sparky-recovery'
const timeout = shot === 'home-sparky-timeout'

if (shot === 'home' || rulesToReview || recovery || timeout) {
  // The screenshot window has no preload bridge. Show the desktop voice control in its idle state.
  window.runtimeSpeech = { note: async () => {} } as unknown as SpeechApi
  window.perkos = {
    knowledge: {
      scopes: async () => [{ id: 'project:runtime', kind: 'project', label: project.name, projectId: project.projectId, orgId: project.orgId }],
      notes: async (id: string) => id === 'project:runtime' ? notes : [],
      overview: async () => '',
    },
    onEvent: () => noop,
    home: { workload: async () => workload },
    desks: { list: async () => [] },
    recap: { seen: async () => Date.now() - 6 * hour, markSeen: async () => Date.now() },
    stats: { get: async (range: { from: number; to: number }) => facts(range) },
    nodes: {
      self: async () => computers[0],
      list: async () => computers.slice(1).map(computer => ({ ...computer, state: 'offline' })),
      call: async () => { throw new Error('Computer is offline') },
    },
  } as unknown as PerkosApi
}

const online: RuntimeStatus = {
  id: 'online', label: 'Online', where: 'Online', local: false, state: 'ready', detail: '',
  models: ['GPT-5.4'], defaultModel: 'GPT-5.4', actions: [],
}

export function ShotHome() {
  const params = new URLSearchParams(location.search)
  const composer = params.has('composerWidth')
  const missingProject = params.has('missingProject')
  const speaker = recovery ? { ...sparky, runtime: signedOutModel.id } : sparky
  const timeoutHistory: ChatMessage[] = [
    { id: 'request-timeout-demo', role: 'user', at: Date.now() - 120_000, content: 'Check the checkout task and suggest a follow-up.' },
    { role: 'assistant', replyTo: 'request-timeout-demo', at: Date.now(),
      content: 'I ran out of time while answering.\n\nTasks I checked included:\n- TASK-1 Checkout page (Review)\n\nWhat I found so far:\nCheckout failed its review checks.\n\nActions I was preparing:\n- Create a checkout regression task\n\nWhat’s left: finish the answer and check any proposed actions.',
      sparkyFailure: { kind: 'timeout', action: 'retry', sentence: 'I ran out of time while answering.', runtime: sparky.runtime, model: '' } },
  ]
  const history: ChatMessage[] = timeout ? timeoutHistory : recovery ? recoveryHistory : params.get('chat') === 'open' ? [
    ...(!composer ? [{
      role: 'assistant' as const, content: 'Customer research finished its part of "Review customer feedback".',
      at: Date.now() - 120_000, source: 'PerkOS Runtime', sparkyProjectName: research.name,
    }] : []),
    { role: 'user', content: missingProject
      ? 'Check local model context limits in Runtime changes and plan feedback interviews in Customer research.'
      : 'Add a task to check local model context limits in Runtime changes.', at: Date.now() - 60_000 },
    composer
      ? { role: 'assistant', content: 'I can help check the local model limits.', at: Date.now() }
      : { id: 'home-proposal', role: 'assistant', source: 'Sparky', content: '', at: Date.now(), card: {
        kind: 'proposal', available: true, intro: '',
        rows: [{ label: 'Create Check local model context limits in Runtime changes', details: ['Done when: A local turn stays inside the model’s context window.'] }],
        ...(missingProject && {
          intro: 'Customer research: its Sparky PM did not write its part (no proposal in the reply).',
          missingProjects: [{ projectId: research.projectId, name: research.name }],
        }),
      } },
  ] : []
  return (
    <AppShell railExpanded={false} onRailExpanded={noop} tab="home" onNavigate={noop} activeOrg={undefined} agentCount={4} projectCount={3} nodeCount={3} onlineNodeCount={1} shotReady>
      <HomeView
        profile={{ name: 'Ana', introduced: true }} sparky={composer ? { ...sparky, runtime: online.id, model: online.defaultModel } : speaker} firstDay={false}
        summary={{ projects: [project, research, { ...research, projectId: 'empty', name: 'New project', total: 0, done: 0, working: 0 }], review: waiting, rulesToReview, chats: [], agents: [], graph: { nodes: [], links: [] } }}
        bots={[speaker]} orgs={[]} runtimes={recovery ? [signedOutModel] : composer ? [online] : []} history={history}
        modelProblem={recovery ? recoveryProblem : undefined} sparkyRecovery={{ openModels: noop, ...(timeout ? { retry: noop } : {}) }} live={undefined} notice={undefined}
        mergeUpdateNotice={shotOptions.has('mergeUpdateWait') && <MergeUpdateWait computer={{ mergeUpdateWaitSince: Date.now() - 5 * 60_000 }} name="Mac Studio" />}
        onOpenChat={noop} onOpenProject={noop} onOpenNeedsYou={noop} onOpenProjectKnowledge={noop} onOpenNodes={noop}
        {...(composer ? { onModel: noop } : {})}
        onPickNode={noop} onSend={noop} onNewProject={noop} onNewAgent={noop} onStartDesk={noop}
      />
    </AppShell>
  )
}
