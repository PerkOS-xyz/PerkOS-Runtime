import { recoveryHistory, recoveryProblem, signedOutModel } from './sparky-recovery-shot'
import { useState } from 'react'
import { builderIdleNotice, explainBuilderIdle } from '../../shared/builder-idle'
import { SparkyUpdate } from './nodes/LocalUpdate'
import { waitingBuildLine } from '../../shared/build-version'
import { sparkyStatus, statusText } from '../../shared/sparky-status'
import { needsYou } from '../../shared/needs-you'
import { connectionRetryNotice } from '../../shared/runtime-exits'
import { BLOCKED_PROOF_NOTICE, CHECKS_WITHOUT_CHANGE, FILE_SCOPE_NOTICE, MERGE_CARD_CONFLICT, MERGE_TURN_TIMED_OUT } from '../../shared/review-exits'
import { RailProjects } from './work/RailProjects'
import { AppShell } from './AppShell'
import { ProjectChat } from './work/ProjectChat'
import { SparkyPanel } from './work/SparkyPanel'
import { ProjectBoard } from './work/ProjectBoard'
import { TopBar } from './nav/TopBar'
import type { WorkloadCharts } from '../../shared/sparky-workload'
import { AGENT_WAIT, FULL_BUILDER_WAIT } from '../../shared/activity'
import type { Bot, ChatMessage, CoordinationMessage, Org, PerkosApi, Project, Task, WorkState } from '../../shared/contract'
import type { SpeechApi } from '../../shared/speech'
import { projectChatId } from '../../shared/chats'
import { cycleId } from '../../shared/cycles'
import { readDesk } from '../../shared/desks'
import { FOLDER_WAIT_SUFFIX, type JoinedProject } from '../../shared/projects-across-nodes'
import { PLUGIN_CATALOGUE_SOURCE, type PluginReviews } from '../../shared/plugin-api'
import deskSnapshot from '../../main/plugins/desks/public-snapshot.json'

const org: Org = { id: 'demo', name: 'PerkOS', isDefault: true, createdAt: 0 }
const project: Project = { id: 'demo', orgId: 'demo', name: 'PerkOS Runtime', folder: '/demo/runtime', goal: 'One project, several computers, your agents working together.', autoRun: true, reviewLimit: 2, createdAt: 0, updatedAt: 0 }
const agents: Bot[] = ['Sparky', 'Codex', 'Claude'].map((name, i) => ({ id: `agent-${i}`, name, role: i ? 'builder' : 'assistant', runtime: 'builtin', model: '', instructions: '', createdAt: 0 }))
const crews = [{ nodeId: 'demo', name: 'Mac Studio', short: 'Mac Studio', local: true, offline: false, agents }, { nodeId: 'away', name: 'The team’s linked development workstation', short: 'Development workstation', local: false, offline: true, agents: [{ ...agents[1]!, id: 'away-codex', name: 'Codex with a long agent name' }] }]
const tasks: Task[] = ['Plan the next release', 'Connect the team’s computers', 'Attach screenshots as task proof', 'Keep project knowledge in sync', 'Review the board layout', 'Ship the runtime'].map((name, i) => ({ id: `demo-${i}`, projectId: 'demo', code: `TASK-${65 + i}`, name, prompt: name, status: (['Backlog', 'In progress', 'Review', 'Done'] as const)[i % 4]!, priority: 'Medium', agentId: agents[i % 3]!.id, ownerNode: 'demo', createdAt: 0, updatedAt: 0 }))
const now = Date.now()
const shotOptions = new URLSearchParams(location.search)
const noBuilderShot = shotOptions.has('noBuilder')
if (noBuilderShot) {
  delete tasks[0]!.ownerNode
  delete tasks[0]!.agentId
}
const folderShot = shotOptions.get('folderSetup') === 'true'
const shotFolder = '/home/ana/PerkOS/Projects/perkos/runtime'
if (folderShot) {
  Object.assign(crews[1]!, { name: 'Linux workstation', short: 'Linux workstation', offline: false })
  Object.assign(tasks[0]!, {
    ownerNode: 'away', agentId: 'away-codex', waitNotice: 'Linux workstation has no checked folder for this project.' + FOLDER_WAIT_SUFFIX,
  })
}
const pluginShot = shotOptions.get('plugins')
const pluginSha = 'a'.repeat(64)
const pluginReviews: PluginReviews = {
  node: { id: 'demo', name: 'Mac Studio' },
  seats: [{ seat: 'editor', agentName: 'Editor', capability: 'video.trim',
    reason: pluginShot === 'missing' ? 'Approval and a successful tool check are required.' : 'Approval is required.' },
  { seat: 'recorder', agentName: 'Recorder', capability: 'video.record-window',
    reason: 'No verified release in the desk lock provides this capability.' }],
  plugins: [{
    id: 'ffmpeg', version: '0.2.0', sha256: pluginSha, token: 'capture', status: pluginShot === 'missing' ? 'approved' : 'review',
    license: { name: 'LGPL or GPL depending on the build', policy: 'installed-by-person' },
    capabilities: ['video.trim', 'video.probe'],
    grants: [{ seat: 'builder', agentId: 'agent-1', agentName: 'Codex', runtime: 'codex', capabilities: ['video.trim', 'video.probe'] }],
    settings: { env: {} },
    requirements: [{
      id: 'ffmpeg', label: 'FFmpeg', probe: { executable: 'ffmpeg', args: ['-version'] },
      expected: '>=7.1.0 <9.0.0', guidance: 'Install FFmpeg with Homebrew and make it available on PATH.',
      ...(pluginShot === 'missing' ? { readiness: { requirementId: 'ffmpeg', executionNodeId: 'demo', status: 'missing' } } : {}),
    }],
  }],
}
if (pluginShot) {
  const descriptor = readDesk({ ...deskSnapshot.desks[0], pluginsLock: JSON.stringify({
    source: PLUGIN_CATALOGUE_SOURCE, plugins: { ffmpeg: { version: '0.2.0', sha256: pluginSha } },
  }) })
  project.desk = { id: descriptor.id, version: descriptor.version, name: descriptor.name, descriptor }
}
const composerWidth = shotOptions.get('composerWidth')
const density = shotOptions.get('density')
const activeBoard = shotOptions.get('active') === 'true'
if (shotOptions.has('cycles')) {
  const previous = cycleId(project.id, 1)
  const current = cycleId(project.id, 2)
  const startedAt = now - 7 * 24 * 60 * 60_000
  project.currentCycleId = current
  project.cycles = [
    { id: previous, number: 1, startedAt: 0, closedAt: startedAt },
    { id: current, number: 2, startedAt },
  ]
  for (const task of tasks) task.cycleId = task.status === 'Done' ? previous : current
}
const notificationsShot = shotOptions.has('notifications')
const questionShot = shotOptions.has('question')
const modelShot = shotOptions.get('shot') === 'board' && shotOptions.get('chat') === 'closed' && density !== null
if (modelShot) Object.assign(agents[1]!, { runtime: 'codex', observedRuntime: { model: 'gpt-6.2-sol', modelSource: 'reported' } } satisfies Partial<Bot>)
const waitShot = shotOptions.get('shot') === 'desk-sparky' && density === 'full'
const idleBuildersShot = shotOptions.has('idleBuilders')
const blockedWaitsShot = shotOptions.has('blockedWaits')
const idleShot = idleBuildersShot || !activeBoard && shotOptions.get('shot') === 'board' && shotOptions.get('chat') === 'closed' && !density
const shotCrews = crews.map(crew => ({ ...crew, offline: !density && crew.offline, runtimes: [{ id: 'builtin', state: 'ready' as const }] }))
if (!activeBoard && shotOptions.get('shot') === 'board' && density === 'full' && shotOptions.get('chat') === 'open') {
  Object.assign(tasks[1]!, {
    dispatchState: 'queued', connectionRetry: { drops: 2, at: now + 120_000 },
    waitNotice: connectionRetryNotice(now + 120_000, 2),
  })
}
// Exercise the notice layout with both approval labels and already merged work.
Object.assign(tasks[2]!, { statusAt: now - 3 * 60 * 60_000, result: 'Ready for your review.', worktree: '/demo/task-67' })
if (shotOptions.has('reviewNote')) {
  const task = tasks[2]!
  task.notes = [{ id: 'person-note', text: 'You may also change src/main/core/sparky-desk.ts.', author: 'person:window', at: now, state: 'recorded', kind: 'send-back' }]
  task.reviews = [{ id: 'review-note-round', projectId: project.id, taskId: task.id, round: 1, agentId: agents[1]!.id, agentName: 'Codex', nodeId: 'demo', nodeName: 'Mac Studio', state: 'approved', note: 'Checked the changes within the file scope you allowed.', createdAt: now, source: '' }]
}
if (shotOptions.get('shot') === 'board' && density && shotOptions.get('team') === 'minimized' && !shotOptions.has('maximized')) {
  const command = 'npm run measure-window-cpu'
  Object.assign(tasks[2]!, {
    reviewNotice: BLOCKED_PROOF_NOTICE + command + '. Run it here, approve without it, or change the task.',
    blockedProof: [{ command, reason: 'The desktop launcher aborted.', path: 'person' }],
  } satisfies Partial<Task>)
}
Object.assign(tasks[4]!, { status: 'Review', statusAt: now - 60 * 60_000, result: 'Approved and awaiting merge.', dispatchState: 'awaiting_merge' })
if (!activeBoard && shotOptions.get('shot') === 'board' && density === 'full' && shotOptions.get('chat') === 'closed') {
  const pr = 'https://github.com/perkos/runtime/pull/295'
  Object.assign(tasks[1]!, {
    code: 'TASK-340', pr: 'https://github.com/perkos/runtime/pull/340',
    reviewNotice: 'Needs a manual merge on GitHub: the pull request has conflicts with the default branch',
  } satisfies Partial<Task>)
  Object.assign(tasks[2]!, {
    reviewNotice: 'Stopped after 4 reviewer rounds. The person needs to review this task.',
    notes: [{ id: 'demo-note', text: 'Keep the title', author: 'Person', at: now, state: 'queued' }],
  } satisfies Partial<Task>)
  const passingPr = 'https://github.com/perkos/runtime/pull/538'
  Object.assign(tasks[3]!, { pr: passingPr, mergeChecks: { pr: passingPr, passed: 10 }, updatedAt: now })
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  Object.assign(tasks[4]!, {
    pr, approvalBy: 'person',
    mergeRequest: { id: 'merge-demo', head: 'approved', pr, summary: '', state: 'blocked', reason: CHECKS_WITHOUT_CHANGE + ' Typecheck: missing types' },
  })
}
Object.assign(tasks[5]!, { status: 'Review', result: 'Merged.', reviewNotice: 'Merged by Sparky' })
if (shotOptions.has('mergeTurn')) {
  const holder = tasks[4]!
  holder.mergeTurn = { startedAt: Date.now() - 190_000, expiresAt: Date.now() + 120_000, computer: 'Omarchy' }
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  const waiting = [
    'Waiting for the project merge turn for 1m 15s (held by TASK-403 for 3m 10s).',
    'Running merge checks',
  ]
  for (const [index, reason] of waiting.entries()) {
    const task = tasks[index === 0 ? 2 : 4]!
    const pr = `https://github.com/perkos/runtime/pull/${295 + index}`
    Object.assign(task, { code: index === 0 ? 'TASK-404' : 'TASK-403', pr, dispatchState: 'awaiting_merge', approvalBy: 'person',
      mergeRequest: { id: task.id, pr, head: 'approved', state: 'merging', reason, summary: '' },
    } satisfies Partial<Task>)
  }
}
if (shotOptions.has('mergeTrain')) {
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  project.mergeAfterApproval = true
  for (const [index, task] of [tasks[0]!, tasks[1]!, tasks[2]!, tasks[4]!].entries()) {
    const pr = `https://github.com/perkos/runtime/pull/${400 + index}`
    Object.assign(task, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr,
      result: 'Approved and awaiting merge.',
      mergeTrain: { position: index + 1, size: 4, computer: index < 2 ? 'Mac Studio' : 'Laptop',
        state: index === 1 ? 'passed' : 'checking', expiresAt: now + 300_000 },
      mergeRequest: { id: task.id, head: 'approved', pr, summary: '', state: 'merging', reason: '' },
    } satisfies Partial<Task>)
  }
}
if (shotOptions.has('mergeOverrun')) {
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  const task = tasks[4]!
  const pr = 'https://github.com/perkos/runtime/pull/416'
  Object.assign(task, { code: 'TASK-416', pr, dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'approved',
    mergeRequest: { id: task.id, pr, head: 'approved', state: 'blocked', summary: '',
      reason: 'Merge checks take longer than the project allows on Mac mini. The last try ran for 15m 0s. Raise the check time in Project settings or move the task to another computer.',
    },
  } satisfies Partial<Task>)
}
if (shotOptions.has('mergeConflict')) {
  const task = tasks[4]!
  const pr = 'https://github.com/perkos/runtime/pull/367'
  Object.assign(task, { pr, dispatchState: 'awaiting_merge', approvalBy: 'person', reviewNotice: 'Person decided.',
    mergeRequest: { id: task.id, pr, head: 'approved', state: 'blocked', reason: MERGE_CARD_CONFLICT, summary: '' },
  } satisfies Partial<Task>)
}
if (shotOptions.has('mergeSensitive')) {
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  const task = tasks[4]!
  const pr = 'https://github.com/perkos/runtime/pull/416'
  Object.assign(task, { name: 'Update the release workflow', pr, dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'approved',
    mergeRequest: { id: task.id, pr, head: 'approved', state: 'blocked', summary: '',
      reason: 'Needs a manual merge on GitHub: changes .github/workflows/release.yml (a sensitive path)',
    },
  } satisfies Partial<Task>)
}
if (shotOptions.has('mergeSendBack')) {
  project.merger = { nodeId: 'demo', agentId: agents[0]!.id, name: agents[0]!.name }
  const task = tasks[1]!
  const pr = 'https://github.com/perkos/runtime/pull/422'
  Object.assign(task, {
    code: 'TASK-422', name: 'Send approved work back to its builder', pr, reviewNotice: undefined, updatedAt: now,
    mergeRequest: { id: task.id, pr, head: 'approved', state: 'retry', summary: '', reason: MERGE_TURN_TIMED_OUT },
  } satisfies Partial<Task>)
}
tasks[3]!.statusAt = now
// Dense proof fixture: 45 tasks, including a queue, dependencies and recent completions.
if (density && !waitShot) {
  tasks[0]!.parents = [tasks[1]!.id]
  tasks[1]!.dispatchState = 'working'
  if (shotOptions.get('shot') === 'board' && density === 'full' && shotOptions.get('team') === 'minimized') {
    Object.assign(shotCrews[0]!, { updateForcedUntil: Date.now() + 7 * 60_000 })
    tasks[1]!.dispatchState = 'after_update'
  }
  tasks.push(...Array.from({ length: 39 }, (_, i): Task => ({
    ...tasks[0]!, id: `dense-${i}`, code: `TASK-${100 + i}`, name: `Board task ${i + 1}: keep the queue visible`,
    parents: [], status: i < 20 ? 'Done' : i < 30 ? 'Backlog' : 'In progress',
    dispatchState: i >= 30 ? 'queued' : undefined, updatedAt: i + 1,
    ...(modelShot && i >= 30 && i < 35 ? { agentId: agents[1]!.id } : {}),
    ...(i >= 35 ? { ownerNode: 'away' } : {}),
    ...(i < 20 && !(i === 1 && tasks[3]!.mergeChecks) ? { pr: `https://github.com/perkos/runtime/pull/${288 + i}` } : {}),
    ...(i <= 1 && tasks[3]!.mergeChecks ? { proof: [{ label: 'Tests', status: 'failed', at: now - 60_000 }] } : {}),
  })))
}
const reviewTasks: Task[] = Array.from({ length: 24 }, (_, i) => ({ ...tasks[0]!, id: `review-${i}`, name: `Check project layout ${i + 1}`, reviewAttempt: `attempt-${i}`, reviews: [{ id: `attempt-${i}`, projectId: project.id, taskId: `review-${i}`, round: 2, agentId: agents[1]!.id, agentName: 'Codex', nodeId: 'demo', nodeName: 'Mac Studio', state: 'reviewing', note: '', createdAt: 0, source: '' }] }))
const work: WorkState[] = []
if (activeBoard) {
  tasks[4]!.result = 'Merge checks are running.'
  tasks[4]!.mergeRequest = { id: 'demo-merge', head: 'demo-branch', pr: 'https://github.com/perkos/runtime/pull/75', summary: 'Review the board layout', state: 'merging', reason: '' }
  const working: Task[] = [tasks[1]!, ...tasks.slice(0, 3).map((task, i): Task => ({
    ...task, id: `working-${i}`, code: `TASK-${71 + i}`, status: 'In progress', statusAt: now,
    parents: [], result: undefined, worktree: undefined,
  }))]
  for (const task of working) {
    task.dispatchState = 'working'
    work.push({ taskId: task.id, projectId: project.id, agentId: task.agentId!, state: 'working', text: '', activityAt: now, activity: 'Checking the changes' })
  }
  tasks.push(...working.slice(1), ...reviewTasks.slice(0, 2).map((task, i): Task => ({
    ...task, code: `TASK-${74 + i}`, status: 'Review', statusAt: now, parents: [],
  })))
}
const messages: CoordinationMessage[] = (activeBoard ? [2, 5] : [2, 4, 5]).map(i => ({
  id: 'notice-' + i, taskId: tasks[i]!.id, to: 'person' as const, kind: 'question' as const,
  from: 'demo', fromName: 'Sparky', text: 'Ready for your decision', ts: now - 4 * 60 * 60_000,
}))
if (questionShot) messages.push({
  id: 'computer-health', to: 'person', kind: 'question', from: 'linked-builder', fromName: 'Sparky', ts: now,
  text: 'The linked Mac Studio has fallen behind on Runtime updates and cannot resume its queued work until it reconnects. Its last update was interrupted while the computer was offline.',
  detail: [
    'The computer last checked in before its scheduled Runtime update. Several tasks are waiting for it to reconnect and report a healthy runtime.',
    'Once it reconnects, the project can check the installed version again. You can keep this computer on the latest Runtime so it can take future work without waiting for a manual update.',
    'Last installation attempt: the update download finished, but the runtime restarted before it could report the installed build. The next check-in will report whether installation completed.',
    'The project can still use its other connected computers. Work already running on the Mac Studio will be reconciled after it comes back online.',
    'If the computer is asleep, wake it and check its network connection. Return to the project after the next health check to see whether the update is still waiting.',
    'The current queue includes work that needs this computer’s configured build tools. Those tasks will be available again when the computer reports ready.',
    'Check-in history',
    '08:12 — Runtime update requested.',
    '08:15 — Download completed.',
    '08:17 — Computer became unreachable.',
    '08:30 — Health check still waiting for a connection.',
    '09:00 — No version report received.',
    '09:30 — Tasks remain queued for this computer.',
    '10:00 — Latest health check still waiting.',
  ].join('\n\n'),
  action: { kind: 'keep-latest', label: 'Keep this computer on the latest Runtime', nodeId: 'linked-builder' },
})
if (notificationsShot) {
  Object.assign(tasks[4]!, { result: 'Ready for your decision.', dispatchState: undefined })
  Object.assign(tasks[5]!, { result: 'Ready for your decision.', reviewNotice: undefined })
  Object.assign(messages[0]!, {
    text: 'Stopped after 3 reviewer rounds',
    detail: 'The reviewer asked for a capture of the full project board.',
  })
  for (let i = 0; i < 34; i++) {
    const id = `notice-task-${i}`
    tasks.push({ ...tasks[0]!, id, code: `TASK-${101 + i}`, name: `Release follow-up ${i + 1}` })
    messages.push({ ...messages[1]!, id: `question-${i}`, taskId: id,
      text: 'Is this follow-up required for the release?',
    })
  }
  messages.push({
    ...messages[1]!, id: 'rule-proposal', taskId: tasks[0]!.id,
    text: 'Sparky suggests a project rule for this task.',
    action: { kind: 'accept-rule', label: 'Accept', rule: 'Record the test result with the task.' },
  })
  messages.push({ ...messages[0]!, id: 'handled', ok: true, answer: 'Sparky retried the release checks.' })
}
if (idleShot) {
  const parent = idleBuildersShot && !blockedWaitsShot ? tasks[2]! : tasks[4]!
  tasks[0]!.parents = [parent.id]
  Object.assign(tasks[1]!, { status: 'Backlog', parents: [parent.id] })
  Object.assign(tasks[5]!, { dispatchState: 'awaiting_merge', reviewNotice: undefined })
}
if (blockedWaitsShot) {
  Object.assign(tasks[4]!, { code: 'TASK-797', name: 'Update the build scope', status: 'Backlog',
    dispatchState: 'held', error: FILE_SCOPE_NOTICE + 'The builder needs more files.' })
  Object.assign(tasks[2]!, { status: 'Backlog', parents: [tasks[0]!.id] })
  Object.assign(tasks[5]!, { status: 'Backlog', dispatchState: undefined, parents: [tasks[2]!.id] })
}
if (idleBuildersShot) {
  project.merger = { nodeId: 'merge', agentId: agents[0]!.id, name: agents[0]!.name }
  if (!blockedWaitsShot) tasks.push({ ...tasks[0]!, id: 'idle-builder-wait', code: 'TASK-71', name: 'Check the release notes', parents: [],
    waitNotice: 'Waits: every builder slot is taken (2 of 2 working)' })
}
const attention = needsYou(project, tasks, messages)
const idle = idleShot ? explainBuilderIdle([{ project, tasks, messages }], [
  { id: 'demo', online: true, used: 0, allowed: 3, queued: 0 },
], 'demo') : undefined
if (waitShot) {
  const running = tasks[1]!
  running.dispatchState = 'working'
  const sameAgent: Task = { ...running, id: 'agent-wait', code: 'TASK-71', name: 'Verify device connections', dispatchState: 'queued' }
  const full: Task = { ...sameAgent, id: 'slot-wait', code: 'TASK-72', name: 'Check the release notes', agentId: agents[2]!.id }
  tasks.push(sameAgent, full)
  for (const [task, activity] of [
    [sameAgent, `${AGENT_WAIT}${running.name} (running for 4 min)`],
    [full, `${FULL_BUILDER_WAIT} (2 of 2 slots in use) · ${running.name}, Review the update flow`],
  ] as const) {
    work.push({ taskId: task.id, projectId: project.id, agentId: task.agentId!, state: 'queued', text: '', activity })
  }
}
const waitStatus = waitShot ? sparkyStatus({ project, tasks, messages: [], work, here: crews[0]!.name, now, agentName: id => agents.find(agent => agent.id === id)?.name }) : undefined
const noop = () => {}
const workloadCharts: WorkloadCharts = [
  { kind: 'bar', title: 'Load per core by computer (%)', labels: ['Mac Studio', 'Build workstation'],
    series: [{ label: '1 minute', values: [82, 33] }, { label: '5 minutes', values: [71, 42] }, { label: '15 minutes', values: [50, 30] }] },
  { kind: 'bar', title: 'CPU busy by computer (%)', labels: ['Mac Studio', 'Build workstation'],
    series: [{ label: 'CPU busy', values: [76, 24] }] },
  { kind: 'stacked bar', title: 'Tasks by column per computer', labels: ['Mac Studio', 'Build workstation'],
    series: [{ label: 'Backlog', values: [2, 0] }, { label: 'In progress', values: [1, 1] }, { label: 'Review', values: [2, 0] }, { label: 'Done', values: [3, 4] }] },
  { kind: 'table', title: 'Agents and their current tasks', labels: ['Computer', 'Agent', 'Activity', 'Task code', 'Task name', 'Column'],
    series: [{ label: 'Codex', values: ['Mac Studio', 'Codex', 'building', 'TASK-65', tasks[0]!.name, 'In progress'] },
      { label: 'Claude', values: ['Build workstation', 'Claude', 'idle', null, null, null] }] },
  { kind: 'pie', title: 'Open tasks by computer', slices: [{ label: 'Mac Studio', value: 5, percent: 83 }, { label: 'Build workstation', value: 1, percent: 17 }] },
  { kind: 'pie', title: 'Agent status across computers', slices: [{ label: 'Busy', value: 1, percent: 50 }, { label: 'Idle', value: 1, percent: 50 }] },
]
const workloadMessage: ChatMessage = {
  id: 'workload-demo', role: 'assistant', content: 'Mac Studio is carrying most of the open work.', at: now,
  card: { kind: 'workload', charts: workloadCharts },
}
const stopMessage: ChatMessage = {
  id: 'task-stop-demo', role: 'assistant', source: 'Sparky', at: now - 3 * 60 * 60_000,
  content: 'TASK-284 reached the reviewer round limit. Bash was denied for the 20-run loop.',
  card: {
    kind: 'proposal', available: true, buttonOnly: true,
    intro: 'TASK-284 reached the reviewer round limit. Bash was denied for the 20-run loop, leaving the checks incomplete. The reviewer asked to check the other tasks’ diffs first.',
    rows: [{ label: 'Create Investigate what stopped TASK-284', details: ['Compare the other tasks’ diffs and report what still needs work.'] }],
  },
}
const shot = new URLSearchParams(location.search).get('shot')
const statusShot = shot === 'desk-sparky'
const localUpdate = waitingBuildLine({
  version: '1.4.80', updatingTo: 'abcdef0', updatePendingSince: now - 12 * 60_000, updateWaitReason: 'settling',
}, 82, now)
const updateStatus = {
  ...sparkyStatus({ project, tasks, messages, work: [], agentName: id => agents.find(agent => agent.id === id)?.name, here: 'Mac Studio', now }),
  ...(localUpdate === undefined ? {} : { localUpdate }),
}
const statusMessage: ChatMessage = {
  id: 'status-demo', role: 'assistant', at: now, content: statusText(updateStatus),
  card: { kind: 'status', status: updateStatus },
}
const workloadShot = shot === 'sparky-workload' || shot === 'sparky-workload-light'
const stopShot = shot === 'sparky-task-stop'
const mergeStallShot = shot === 'project-merge-stall'
const mergeStall = mergeStallShot ? {
  at: now, since: now - 41 * 60_000,
  text: '6 approved tasks have been waiting for the merge turn since 2026-11-21 02:07 UTC. Last merge at 2026-11-21 02:00 UTC. TASK-343 holds the merge turn.',
} : undefined
const recoveryShot = shot === 'project-sparky-recovery'
const updateShot = shot === 'sparky-update-wait'
const searchShot = shot === 'sparky-search'
const pinnedShot = shot === 'sparky-pinned-proposal'
const chatToneShot = shot === 'sparky-chat-dark' || shot === 'sparky-chat-light'
const sparkyShot = mergeStallShot || workloadShot || stopShot || searchShot || pinnedShot || chatToneShot || recoveryShot || updateShot
const cleanupShot = shot === 'project-cleanup-chat' || shot === 'project-cleanup-bell'
if (cleanupShot) {
  project.cleanupFinishedTasks = false
  project.cleanupOffer = { id: 'cleanup-demo', bytes: 29_400_000_000, computers: ['Mac mini', 'Mac Studio'] }
  messages.length = 0
  for (const task of tasks) Object.assign(task, { status: 'Done', dispatchState: undefined, reviewNotice: undefined })
}
const projectChatShot = shot === 'desk-project-chat' || cleanupShot
const editorShot = shot === 'editor' && new URLSearchParams(location.search).get('chat') === 'open'
const knowledgeShot = shot === 'knowledge'
const deskShot = activeBoard || notificationsShot || editorShot || knowledgeShot || sparkyShot || projectChatShot || statusShot
// The isolated screenshot page has no connection to real data or agents.
if (shot === 'board' || noBuilderShot || deskShot) {
  if (chatToneShot) document.documentElement.dataset.theme = shot === 'sparky-chat-light' ? 'ember-day' : 'perkos'
  if (shot === 'sparky-workload-light') document.documentElement.dataset.theme = 'ember-day'
  const narrow = window.matchMedia('(max-width: 1279px)').matches
  const shotWidth = pinnedShot ? (narrow ? 320 : 480) : shot === 'sparky-workload-light' ? 320 : 360
  if (deskShot) localStorage.setItem('perkos.desk.demo', JSON.stringify({
    files: !sparkyShot && !narrow,
    center: editorShot ? 'editor' : 'board', ...(editorShot ? { picked: 'README.md' } : {}),
    sparky: !activeBoard || shotOptions.get('chat') !== 'closed', conversation: projectChatShot ? 'chat' : 'sparky', width: composerWidth === null ? shotWidth : Number(composerWidth),
  }))
  if (composerWidth !== null) {
    window.runtimeSpeech = { note: async () => {} } as unknown as SpeechApi
    localStorage.removeItem('perkos.sparky-draft.project:' + project.id)
    localStorage.removeItem('perkos.sparky-draft.team:' + projectChatId(project.id))
  }
  window.runtimeLifecycle = { onQuit: () => noop, answer: noop }
  window.perkos = {
    ...(idle === undefined ? {} : { home: { workload: async () => ({ ...idle, ...(idleBuildersShot ? {
      idleNotice: builderIdleNotice(idle, [project], [{ id: 'merge', name: 'PerkOS' }]),
    } : {}) }) } }),
    folders: { info: async () => ({ home: '/demo', picker: false }) },
    brakes: { get: async () => ({ stopped: false }) },
    desks: { pluginReviews: async () => pluginReviews },
    nodes: {
      self: async () => ({ id: 'demo', name: 'Mac Studio' }),
      ...(folderShot ? { call: async (_node: string, method: string) => method === 'projects.folderJob' ? {
        id: 'checkout', destination: shotFolder, state: 'cloning', phase: 'Receiving objects', percent: 42,
      } : undefined } : {}),
    },
    stats: { get: async (range: { from: number; to: number }) => ({
      ...range, nodeId: 'demo', projects: [project], agents: [], reviews: [], tasks: [],
      steps: Array.from({ length: 5 }, (_, i) => [
        { step: 'task.run_finished', taskId: `history-${i}`, projectId: project.id, at: now - 60 * 60_000, ms: 8 * 60_000 },
        { step: 'task.finished', taskId: `history-${i}`, projectId: project.id, at: now - 60 * 60_000 },
        { step: 'task.done', taskId: `history-${i}`, projectId: project.id, at: now - 6 * 60_000 },
      ]).flat(),
    }) },
    tasks: { buildWaits: async () => density ? {
      [tasks[0]!.id]: {
        ownerNode: crews[0]!.nodeId, notice: 'Mac Studio has no build slots available because it is short of memory.',
        move: { ownerNode: crews[1]!.nodeId, ownerName: crews[1]!.short, agentId: 'away-codex', agentName: 'Codex' },
      },
    } : {} },
    coordination: { get: async () => ({ messages }) },
    knowledge: {
      scopes: async () => [{ id: 'project:demo', kind: 'project', label: project.name }],
      privacy: async () => ({ scopes: {}, notes: { 'note-0': 'private', 'note-1': 'trusted' } }),
      overview: async () => project.goal,
      notes: async () => [
        { title: 'Release readiness', category: 'Goal', excerpt: 'Review the runtime changes before release.' },
        { title: 'Screenshot proof', category: 'Decisions', excerpt: 'Capture each project tab with chat open.' },
        { title: 'Local model checks', category: 'Learned', excerpt: 'Test small tasks on the built-in model.' },
      ].map((note, i) => ({ ...note, id: `note-${i}`, scopeId: 'project:demo', path: `note-${i}.md`, updatedAt: now })),
    },
    projects: {
      file: async (_id: string, path: string) => ({ path, text: [
        '# PerkOS Runtime', '', project.goal, '', '## Release checklist', '',
        ...Array.from({ length: 120 }, (_, i) => `- [ ] Runtime check ${i + 1}`),
      ].join('\n') }),
      folder: async () => [
        { name: 'src', path: 'src', kind: 'folder', size: 0 },
        { name: 'tests', path: 'tests', kind: 'folder', size: 0 },
        { name: 'README.md', path: 'README.md', kind: 'file', size: 614 },
      ],
      git: { status: async () => ({ repo: false, files: [] }) },
      sparky: {
        history: async (): Promise<ChatMessage[]> => {
          if (recoveryShot) return recoveryHistory.map(message => message.sparkyFailure === undefined ? message : {
            ...message,
            sparkyFailure: { ...message.sparkyFailure, alternative: { runtime: 'builtin', label: 'Qwen 4B' } },
          })
          if (chatToneShot) return [
            { role: 'user', content: 'What should we check before the release?', at: now - 60_000 },
            { role: 'assistant', content: 'The demo is ready. Please check the runtime notes and the board layout before we ship.', at: now },
          ]
          if (stopShot) return [stopMessage]
          if (pinnedShot) return [{
            id: 'proposal-demo', role: 'assistant', at: now - 120_000, content: 'Review the release checks.',
            card: { kind: 'proposal', available: true, intro: 'I can create a task to review the release checks.',
              rows: [{ label: 'Create Review the release checks', details: ['Compare the runtime checks across both computers.'] }] },
          }, ...[
            'Device pairing checks passed.',
            'The release notes are ready for review.',
            'The checkout tests finished on both computers.',
            'The runtime checks finished on Mac Studio.',
            'The update flow changes merged.',
          ].map((line, i): ChatMessage => ({
            id: 'news-' + i, role: 'assistant', at: now - (5 - i) * 10_000, content: line,
            card: { kind: 'news', items: [{ what: 'sparky', name: 'Sparky', line }] },
          }))]
          if (workloadShot) return [workloadMessage]
          if (searchShot) return [
            { role: 'user', content: 'What is left on TASK-384?', at: now - 4 * 60_000 },
            { role: 'assistant', content: 'TASK-384 is ready for review. The builder added the empty state and checked the layout on a phone.', at: now - 3 * 60_000 },
            { role: 'user', content: 'Thanks. Anything else waiting on me?', at: now - 2 * 60_000 },
            { role: 'assistant', content: 'The release notes are ready for your approval.', at: now - 60_000 },
          ]
          if (waitStatus) return [{
            id: 'builder-wait-demo', role: 'assistant', content: statusText(waitStatus), at: now, card: { kind: 'status', status: waitStatus },
          }]
          return statusShot ? [statusMessage] : []
        },
        workload: async () => workloadCharts,
      },
    },
    onEvent: () => () => {},
  } as unknown as PerkosApi
}
export function ShotBoard() {
  const [knowledge, setKnowledge] = useState(knowledgeShot)
  const [notificationsHost, setNotificationsHost] = useState<HTMLDivElement | null>(null)
  const params = new URLSearchParams(location.search)
  const maximized = params.get('maximized') === 'true'
  const density = params.get('density')
  if (density) localStorage.setItem('perkos.projectBoard.compact.demo', String(density === 'compact'))
  const team = new URLSearchParams(location.search).get('team')
  if (team === 'open') localStorage.setItem('perkos.projectComputers.open.demo', JSON.stringify(crews.map(crew => crew.nodeId)))
  else localStorage.removeItem('perkos.projectComputers.open.demo')
  const joined: JoinedProject = { projectId: project.id, orgId: org.id, name: project.name, working: true, waiting: attention.length, waitingSince: attention[0]?.since, updatedAt: 0, threads: [], nodes: [{ nodeId: undefined, short: crews[0]!.short, name: crews[0]!.name, state: 'working' as const, offline: false, orgId: org.id }] }

  if (folderShot) joined.nodes.push({
    nodeId: 'away', short: 'Linux workstation', name: 'Linux workstation', state: 'idle', offline: false,
    orgId: org.id, folderProvisioning: true,
  })

  return <AppShell boardMaximized={maximized} railExpanded={team === 'open' || team === 'closed'} onRailExpanded={noop} railMinimized={team === 'minimized'} projects={<RailProjects projects={[joined]} nodes={[]} openProjectId={project.id} tasks={tasks} crews={crews} onAllProjects={noop} onBoard={noop} onOpenLocal={noop} onOpenRemote={noop} {...(deskShot ? { onSparky: noop } : {})} onAdopt={async () => {}} />} tab="projects" onNavigate={noop} activeOrg={org} agentCount={agents.length} projectCount={1} nodeCount={0} onlineNodeCount={0} shotReady>
      <TopBar place="project" notificationsRef={setNotificationsHost} orgs={[org]} activeOrg={org} projects={[project]} project={project} agents={agents} agent={undefined} sparky={agents[0]} summary={undefined} onBusiness={noop} onNewBusiness={noop} onRenameBusiness={noop} onProjects={noop} onProject={noop} onNewProject={noop} onAgents={noop} onAgent={noop} onNewAgent={noop} onSparky={noop} />
      <ProjectBoard notificationsHost={notificationsHost} localId={pluginShot ? 'demo' : undefined} mergeStall={mergeStall} {...(stopShot || (mergeStallShot && notificationsShot) || shot === 'project-cleanup-bell' ? { open: { version: 1, notifications: true, taskIds: [] } } : {})}
        {...(params.has('agentNote') || params.has('reviewNote') ? { open: { version: 1, taskIds: ['demo-2'] } } : {})}
        {...(questionShot ? { open: { version: 1, taskIds: [], questionId: 'computer-health' } } : {})}
        {...(deskShot ? { knowledge, onToggleKnowledge: () => setKnowledge(open => !open), desk: {
        sparky: <SparkyPanel project={project} mergeStall={mergeStall} sparky={recoveryShot ? { ...agents[0]!, runtime: signedOutModel.id } : agents[0]} runtime={recoveryShot ? signedOutModel : undefined}
          updateNotice={updateShot && <SparkyUpdate computer={{ version: '1.4.80', latestBuild: 82, keepLatest: true, updatingTo: 'abcdef0', updateWaitReason: 'sparky' }} />}
          modelProblem={recoveryShot ? recoveryProblem : undefined} sparkyRecovery={{ openModels: noop, retry: noop }} tasks={tasks} computers={2} live={undefined}
          notice={undefined} onNotice={noop} onRead={noop} />,
      } } : {})} project={project} tasks={tasks} agents={agents} crews={shotCrews} work={work} onEdit={noop} maximized={maximized} onMaximized={noop} chatHidden={new URLSearchParams(location.search).get('chat') === 'closed'} chat={<ProjectChat project={project} sparky={agents[0]} team={agents.slice(1)} tasks={projectChatShot ? tasks : reviewTasks} work={[]} speaker={projectChatShot ? undefined : agents[1]!.id} answering={() => false} history={projectChatShot ? [
        { role: 'user', content: 'What should we finish before the release?', at: 0 },
        { role: 'assistant', content: 'Codex is connecting the team’s computers. Claude has the screenshot proof ready for review.', at: 1 },
      ] : Array.from({ length: 12 }, (_, i) => ({ id: `message-${i}`, role: 'user', content: `Layout check ${i + 1}: the composer stays visible while reviews and messages scroll.`, at: 0 }))} live={undefined} notice={undefined} onSpeaker={noop} onSend={noop} onCleared={noop} />} />
  </AppShell>
}
