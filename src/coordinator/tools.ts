import { setTimeout as delay } from 'node:timers/promises'
import { PERSON_APPROVED, PERSON_STOPPED, personApprovalLine } from '../shared/review-exits'
import type { Bot, Task, Project, CoordinationMessage, RuntimeStatus, ComputerVersion, KnowledgeNote, KnowledgeNoteView, QueuedLinkedCall, RoutineDraft } from '../shared/contract'
import { learningEffect } from '../shared/learning-effect'
import { buildStatus, formatBuildVersion, latestKnownBuild } from '../shared/build-version'
import { DIGEST_MAX_RANGE_MS } from '../shared/reports'
import { FOLDER_DELIVERY_FILES } from '../shared/folder-delivery'
import { Coordinator } from './client'
import { normalizeNodeLoadCpu, type LogPage, type LogQuery } from '../shared/logs'
import { selfRepairScore } from '../shared/self-repair'
import type { StatFacts } from '../shared/stats'
import { workload } from './workload'
import { performanceReport } from './performance'
import { overview, type CoordinatorBuild } from './overview'
import { parseSetting, personOnlySettings, settingFields, windowConfirmedSettings } from '../shared/sparky-settings'
import { proofImagesOf, recordedShot } from '../shared/proof'
import { linkedTimeout } from '../shared/linked-timeout'
import { supportGuide, supportTools, supportWorkerTools } from '../shared/support'
import { supportClient } from '../shared/support-client'
import type { TaskStartResult } from '../main/api'

const string = { type: 'string' }
const strings = { type: 'array', items: string }
const agentFields = { name: string, role: string, runtime: string, model: string, daily_limit: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, instructions: string }
const taskFields = { name: string, prompt: string, acceptance: string, agent: string, computer: string, pin: { type: 'boolean' }, priority: { type: 'string', enum: ['High', 'Medium', 'Low'] }, waits: strings, outsideWaits: strings, files: strings }
const taskFilesDescription = ' Use files to replace the allowed files with project-relative paths. An empty list clears them. If you omit files when creating a task or changing its text, the allowed files come from paths named in its name, prompt and acceptance criteria. Put paths with spaces in backticks.'
const outsideWaitsDescription = ' outsideWaits makes the task wait for tasks of other projects, written as <project id>/<task code>.'
function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } }
}
export const tools = [
  ...supportTools,
  ...supportWorkerTools,
  tool('support_create_task', 'Create and link one approved support task in its configured Runtime project. Safe to retry with the same handoff ID. Requires a support worker key and a paired coordinator.', { id: string }, ['id']),
  tool('overview', 'Start here. Read current decisions, running and stuck work, computer health and recent merges across visible projects. Use workload for charts.'),
  tool('workload', 'Read every computer’s load, builder slots and their Auto or manual setting, agent activity, and task counts with chart data. When builders are idle for lack of ready work, idleReason and waitingGroups explain why. Use a project ID to scope task counts, or omit it for all visible projects.', { project: string }),
  tool('performance', 'Summarize CPU, load, memory, agent activity, event loop lag, operation timings, and work counts from every computer’s own journal. Use ISO times. The end defaults to now and the start defaults to 15 minutes before the end.', { from: string, to: string }),
  tool('logs_query', 'Only reads journal lines from one computer or all linked computers.', { computer: string, from: string, to: string, level: { type: 'string', enum: ['debug', 'info', 'warn', 'error'] }, event: string, task: string, project: string, limit: { type: 'integer', minimum: 1, maximum: 2000 } }),
  tool('self_repair', 'Read the self-repair score of a project, per day: repaired alone, handed to the person, moved by hand, the share, stuck times and the reasons handed most often. Adds every linked computer that answers and names those that do not. Days defaults to 7, today included.', { project: string, days: { type: 'integer', minimum: 1, maximum: 31 } }, ['project']),
  tool('pair', 'Pair using the one-time invitation key from Settings → Devices, or a six-digit device code.', { code: string, name: string }, ['code']),
  tool('work_next', 'Wait for your next task. Requires May work on tasks. Waits 60 seconds by default, up to 600 seconds. Follow the instructions you receive and work only inside the folder you are given. Never commit, push or open a pull request. The app does that. When finished, call work_hand_in with one or two sentences on what changed, then call work_next again. On a project-scoped Task worker session, include_handoffs also checks for handoff requests. A desk-handoff result asks for work_handoff_respond and leaves its task held. Its optional reviewCheck contains the saved check summary.', {
    wait_seconds: { type: 'integer', minimum: 1, maximum: 600, default: 60 }, include_handoffs: { type: 'boolean' },
  }),
  tool('work_handoff_respond', 'Acknowledge or decline an exact Desk handoff returned by work_next. Use its taskId, runId, requestId and followUpTaskId. Repeat the same decision to recover its receipt.', {
    task: string, run_id: string, request_id: string, follow_up_task: string, decision: { ...string, enum: ['acknowledged', 'declined'] },
  }, ['task', 'run_id', 'request_id', 'follow_up_task', 'decision']),
  tool('work_hand_in', 'Hand in your finished task with one or two sentences on what changed. When work_next returns an assignmentId, pass it as assignment_id to submit only that assignment. Repeat the same ID and summary to check its receipt. A recorded receipt confirms it reached Review. Call work_next again for the next task.', { summary: string, assignment_id: string }, ['summary']),
  tool('work_release', 'Give back the task if you cannot finish it. Say why, then call work_next for the next task.', { reason: string }, ['reason']),
  tool('list_projects', 'List project IDs and names.'),
  tool('routine_list', 'List the scheduled routines for a project.', { project: string }, ['project']),
  tool('routine_save', 'Save a routine using hours or a daily HH:MM time. Supply a routine ID to edit it. Use files for project-relative delivery paths and an empty list to clear them.', {
    project: string, routine: string, name: string, prompt: string, acceptance: string, agent: string, computer: string,
    files: { ...strings, maxItems: FOLDER_DELIVERY_FILES, uniqueItems: true },
    hours: { type: 'integer', minimum: 1, maximum: 168 }, daily: { ...string, pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' },
    enabled: { type: 'boolean' },
  }, ['project', 'name', 'prompt', 'agent', 'computer']),
  tool('routine_remove', 'Remove a routine from a project by ID.', { project: string, routine: string }, ['project', 'routine']),
  tool('project_remove', 'Permanently delete a project along with its tasks and chat. Provide the project ID and its exact name. The person must have turned on May delete projects for this device in Settings, Devices.', { project: string, name: string }, ['project', 'name']),
  tool('project_settings', 'Read a project’s current cycle number and settings that can be changed with project_set_setting.', { project: string }, ['project']),
  tool('cycle_close', 'Close the current cycle and carry unfinished tasks forward. Use the current cycle number from project_settings.', { project: string, cycle: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, ['project', 'cycle']),
  tool('link_computers', 'Link two computers you own that are already linked to this one. Both get the same access as One of my computers, with no code. Needs May link computers and choose the router for this device in Settings, Devices. A guest computer is refused. Each computer shows a notice and keeps a journal entry. Either computer can unlink later.', { computer: string, other: string }, ['computer', 'other']),
  tool('project_set_setting', 'Change one project setting. Changes to ' + [...windowConfirmedSettings].join(', ') + ' create a proposal that waits for the person to confirm in the PerkOS Runtime window. Review is person or reviewer. Router is here, nobody, or {"nodeId": computer ID} for a linked computer (needs May link computers and choose the router for this device in Settings, Devices). Merger is null for the person or an object with nodeId and agentId. Limits take whole numbers. Switches take booleans. excludedBuildAgents and excludedReviewAgents take a list of computerId:agentId strings. Use an empty list to clear it. ' + personOnlySettings, {
    project: string,
    field: { ...string, description: 'Supported settings: ' + settingFields.join(', ') },
    value: { type: ['string', 'integer', 'boolean', 'object', 'null', 'array'], items: string },
  }, ['project', 'field', 'value']),
  tool('board', 'Read a compact project board. Use IDs for project, agent and computer; tasks accept IDs or codes.', { project: string }, ['project']),
  tool('learning', 'Compare completed tasks and send-backs in the seven days before and after each project rule or lesson.', { project: string }, ['project']),
  tool('knowledge_search', 'Search Open knowledge notes in a project by title or text.', { project: string, query: string }, ['project', 'query']),
  tool('list_agents', 'List agents on a computer (omit for this computer) and app versions and update status for all linked computers.', { computer: string }),
  tool('computer_update', 'Ask one linked computer to install its pending update now. Use the computer ID from list_agents. Requires May update computers for this device in Settings, Devices. A busy computer reports what it is waiting for without scheduling a restart.', { computer: string }, ['computer']),
  tool('task_create', 'Create a task. Leave out agent and computer to let the router decide. An agent or a computer given here is a suggestion the router may change; add pin: true to keep it. Waits are task IDs or codes in this project. Reuse the same request_id and fields to retry this creation.' + outsideWaitsDescription + taskFilesDescription, { project: string, ...taskFields, request_id: { ...string, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' } }, ['project', 'name', 'prompt']),
  tool('task_update', 'Update task fields. Project identifies its board.' + outsideWaitsDescription + taskFilesDescription, { project: string, task: string, ...taskFields }, ['project', 'task']),
  tool('task_start', 'Start a task and report its resulting state or the reason it cannot start.', { project: string, task: string }, ['project', 'task']),
  tool('task_stop', 'Stop a task.', { project: string, task: string }, ['project', 'task']),
  tool('task_note', 'Send a note to a working agent or queue it for its next run.', { project: string, task: string, note: string }, ['project', 'task', 'note']),
  tool('task_send_back', 'Return work with a note for the agent. A linked computer may queue the change. Pass its returned request_id to retry the same change safely.', { project: string, task: string, note: string, request_id: string }, ['project', 'task', 'note']),
  tool('task_result', 'Read the agent result, the reviewer notes and the changes of a task.', { project: string, task: string }, ['project', 'task']),
  tool('task_captures', 'List the proof captures shown on the task card, newest attempt first. Use the task ID or code.', { project: string, task: string }, ['project', 'task']),
  tool('task_capture', 'Read a proof capture as a PNG image. Use the image ID from task_captures.', { project: string, task: string, image: string }, ['project', 'task', 'image']),
  tool('sparky_questions', 'Read unanswered questions for the person, excluding rule proposals by default. Pass rules: true to read only open rule proposals.', { project: string, rules: { type: 'boolean' } }, ['project']),
  tool('sparky_answer', 'Act on a proposed Sparky question using coordination.act; cannot approve work.', { project: string, message: string }, ['project', 'message']),
  tool('sparky_chat', 'Message Sparky Admin or a project’s Sparky. Requires May work on tasks. Waits 120 seconds by default, up to 600 seconds.', { project: string, message: string, wait_seconds: { type: 'integer', minimum: 1, maximum: 600, default: 120 } }, ['message']),
  tool('sparky_confirm', 'Choose Do it or Cancel on a Sparky proposal. Requires May work on tasks. Cards with approval, merge or deletion actions, or changes to protected review and merge settings, stay with the person at the window.', { project: string, proposal: string, choice: { ...string, enum: ['do', 'cancel'] } }, ['proposal', 'choice']),
  tool('list_runtimes', 'List the runtimes of a computer (omit for this computer), with their models and default model.', { computer: string }),
  tool('agent_create', 'Create an agent on a computer (omit for this computer). Runtime and model come from list_runtimes; omit model for the default. Needs the person to allow it for this device in Settings, Devices.', { computer: string, ...agentFields }, ['name', 'role', 'runtime']),
  tool('agent_update', 'Change an agent on a computer (omit for this computer): any of name, role, runtime, model, daily_limit, instructions. Needs the person to allow it for this device in Settings, Devices.', { computer: string, agent: string, ...agentFields }, ['agent']),
  tool('digest', 'Summarize merged tasks, running tasks and work that needs the person. Omit project for all projects. Defaults to 24 hours and caps the range at 168 hours.', { project: string, hours: { type: 'integer', minimum: 1, maximum: 168 } }),
  tool('wait_for', 'Wait for queued or new milestones. Omit filters or use any for all. Consumes returned events; reconnects with since. Timeout defaults to 60 seconds, maximum 600 seconds. To be told only results and decisions, wait for merged, done, needs-you, question and digest.', { codes: strings, milestones: strings, timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 } }),
]

export async function callTool(client: Coordinator, name: string, input: Record<string, unknown>, build?: CoordinatorBuild): Promise<unknown> {
  const spec = tools.find(t => t.name === name)
  if (!spec) throw new Error('Unknown tool. Use tools/list to choose a coordinator tool.')
  for (const key of spec.inputSchema.required) {
    const schema = spec.inputSchema.properties[key] as { type: string | string[] }
    if (!Object.hasOwn(input, key) || (schema.type === 'string' && (typeof input[key] !== 'string' || !String(input[key]).trim()))) throw new Error(`Provide ${key}.`)
  }
  for (const [key, value] of Object.entries(input)) {
    const schema = spec.inputSchema.properties[key] as { type: string; enum?: string[]; minimum?: number; maximum?: number } | undefined
    if (!schema) throw new Error(name === 'project_set_setting' ? personOnlySettings : `Remove unknown field ${key}.`)
    if (schema.type === 'boolean' && typeof value !== 'boolean') throw new Error(`Provide a valid ${key}.`)
    const maximum = name === 'digest' && key === 'hours' ? Infinity : schema.maximum ?? 600000
    if (schema.type === 'string' && typeof value !== 'string' || schema.type === 'array' && (!Array.isArray(value) || !value.every(v => typeof v === 'string')) || schema.type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value) || value < (schema.minimum ?? 1) || value > maximum)) throw new Error(`Provide a valid ${key}.`)
    if (schema.enum && !schema.enum.includes(String(value))) throw new Error(`Choose ${key}: ${schema.enum.join(', ')}.`)
  }
  if (name === 'support_help') return supportGuide
  const supportKey = process.env['PERKOS_SUPPORT_KEY']
  if (name === 'support_report') return supportKey
    ? supportClient.submit(supportKey, input) : client.call('support.submitWithSession', [input])
  if (name === 'support_my_reports') return supportKey
    ? supportClient.mine(supportKey) : client.call('support.mineWithSession')
  if (name === 'support_pending_tasks') return supportClient.pending(supportKey)
  const s = (key: string): string => input[key] as string
  if (name === 'support_create_task') return client.call('support.createTask', [s('id'), supportKey])
  if (name === 'link_computers') {
    if (s('computer') === s('other')) throw new Error('Choose two different computers.')
    return client.call('nodes.linkOwned', [s('computer'), s('other')])
  }
  if (name === 'computer_update') return client.call('nodes.updateComputer', [s('computer')])
  if (name === 'routine_list') return client.call('routines.list', [input.project])
  if (name === 'routine_remove') return client.call('routines.remove', [input.project, input.routine])
  if (name === 'routine_save') {
    const daily = typeof input.daily === 'string' ? /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(input.daily) : null
    if (input.hours === undefined ? !daily : input.daily !== undefined) throw new Error('Provide either hours or a daily time in HH:MM.')
    const routine: RoutineDraft = {
      ...(input.routine === undefined ? {} : { id: s('routine') }),
      ...(input.files === undefined ? {} : { files: input.files as string[] }),
      name: s('name'), prompt: s('prompt'), agentId: s('agent'), ownerNode: s('computer'),
      acceptance: input.acceptance as string | undefined, enabled: (input.enabled as boolean | undefined) ?? true,
      every: daily ? { kind: 'daily', hour: Number(daily[1]), minute: Number(daily[2]) } : { kind: 'hours', hours: input.hours as number },
    }
    return client.call('routines.save', [input.project, routine])
  }
  if (name === 'overview') return overview(client, build)
  if (name === 'project_settings') return client.call('projects.getSettings', [input.project])
  if (name === 'cycle_close') return client.call('projects.closeCurrentCycle', [input.project, input.cycle])
  if (name === 'project_set_setting') {
    // A linked computer as router: {"nodeId": "..."}. This computer asks that one to take it; here and nobody stay as they were.
    const chosen = input.value as { nodeId?: unknown } | null
    if (input.field === 'router' && chosen !== null && typeof chosen === 'object' && !Array.isArray(chosen)) {
      if (Object.keys(chosen).length !== 1 || typeof chosen.nodeId !== 'string' || !chosen.nodeId.trim()) throw new Error('Choose the router as here, nobody or {"nodeId": computer ID}.')
      return client.call('projects.routeTo', [input.project, chosen.nodeId])
    }
    const { field, value } = parseSetting(input.field, input.value)
    return client.call('projects.changeSetting', [input.project, { field, value }])
  }
  if (name === 'workload') return workload(client, input.project as string | undefined)
  if (name === 'performance') return performanceReport(client, { from: input.from as string | undefined, to: input.to as string | undefined })
  if (name === 'logs_query') {
    const self = await client.call<{ id: string; name: string }>('nodes.self')
    const nodes = input.computer === 'all' ? [self, ...await client.call<Array<{ id: string; name: string }>>('nodes.list')] : [{ id: input.computer as string ?? self.id, name: input.computer as string ?? self.name }]
    const filter = Object.fromEntries(Object.entries({ from: input.from, to: input.to, level: input.level, eventPrefix: input.event, task: input.task, projectId: input.project, limit: input.limit }).filter(([, value]) => value !== undefined)) as LogQuery
    const results = await Promise.all(nodes.map(async node => {
      try {
        const page = await client.call<LogPage>(node.id === self.id ? 'logs.query' : 'nodes.call', node.id === self.id ? [filter] : [node.id, 'logs.query', [filter]])
        const entries = page.entries.map(entry => {
          const { ts, level, event, taskCode, msg, data } = normalizeNodeLoadCpu(entry)
          return { ts, computer: node.id, level, event, taskCode, msg, data }
        })
        return { computer: node.id, answered: true, truncated: page.truncated, entries }
      } catch (error) { return { computer: node.id, answered: false, error: error instanceof Error ? error.message : String(error), entries: [] } }
    }))
    return { entries: results.flatMap(result => result.entries).sort((a, b) => b.ts.localeCompare(a.ts)), computers: results.map(({ entries: _, ...status }) => status) }
  }
  if (name === 'self_repair') {
    const days = (input.days as number | undefined) ?? 7
    const to = Date.now()
    const start = new Date(to)
    start.setHours(0, 0, 0, 0)
    start.setDate(start.getDate() - (days - 1))
    const range = { from: start.getTime(), to, projectId: s('project') }
    const self = await client.call<{ id: string; name: string }>('nodes.self')
    const nodes = (await client.call<Array<{ id: string; name: string }>>('nodes.list')).filter(node => node.id !== self.id)
    const answers = await Promise.all([self, ...nodes].map(async node => {
      try {
        const facts = await client.call<StatFacts>(node.id === self.id ? 'stats.get' : 'nodes.call', node.id === self.id ? [range] : [node.id, 'stats.get', [range]])
        if (!Array.isArray(facts?.projects)) throw new Error('The computer returned no statistics.')
        return { node, facts }
      } catch (error) {
        return { node, error: error instanceof Error ? error.message : String(error) }
      }
    }))
    const facts = answers.flatMap(each => (each.facts === undefined ? [] : [each.facts]))
    const project = facts.flatMap(each => each.projects).find(each => each.id === range.projectId) ?? { id: range.projectId, name: range.projectId }
    const [score] = selfRepairScore(facts.flatMap(each => each.repairs ?? []), [project], range)
    const empty = { repaired: 0, handed: 0, byHand: 0, share: 0, stuck: null, settledMs: null, topHanded: [] }
    return { project: project.name, from: new Date(range.from).toISOString(), to: new Date(to).toISOString(), total: score?.total ?? empty, days: score?.days ?? [], missing: answers.flatMap(({ node, error }) => error === undefined ? [] : [{ id: node.id, name: node.name, error }]) }
  }
  if (name === 'pair') return client.pair(s('code'), input.name as string | undefined)
  if (name === 'work_handoff_respond') {
    return client.call('work.handoffRespond', [s('task'), s('run_id'), s('request_id'), s('follow_up_task'), s('decision')])
  }
  if (name === 'work_next') {
    if (input.include_handoffs === true) {
      const handoff = await client.call('work.handoffNext')
      if (handoff !== null) return handoff
    }
    const deadline = performance.now() + ((input.wait_seconds as number | undefined) ?? 60) * 1000
    do {
      const order = await client.call('work.next')
      if (order !== null) return order
      const remaining = deadline - performance.now()
      if (remaining <= 2000) {
        if (remaining > 0) await delay(remaining)
        break
      }
      await delay(2000)
    } while (performance.now() < deadline)
    return 'No task is waiting.'
  }
  if (name === 'work_hand_in') {
    if (input.assignment_id !== undefined) return client.call('work.handInExact', [s('assignment_id'), s('summary')])
    await client.call('work.handIn', [s('summary')])
    return 'Task handed in.'
  }
  if (name === 'work_release') {
    await client.call('work.release', [s('reason')])
    return 'Task released.'
  }
  if (name === 'digest') {
    const range = Math.min(DIGEST_MAX_RANGE_MS, ((input.hours as number | undefined) ?? 24) * 3_600_000)
    return client.call('reports.digest', [input.project, Date.now() - range])
  }
  if (name === 'wait_for') return client.wait(input.codes as string[] | undefined, input.milestones as string[] | undefined, input.timeout_ms as number | undefined)
  if (name === 'list_projects') return (await client.call<Project[]>('projects.list')).map(p => ({ id: p.id, name: p.name }))
  if (name === 'project_remove') {
    const project = (await client.call<Project[]>('projects.list')).find(p => p.id === input.project)
    if (!project || project.name !== input.name) throw new Error('The project ID and exact name did not match. Check list_projects.')
    await client.call('projects.remove', [project.id])
    return 'Project deleted.'
  }
  if (name === 'list_agents') {
    type Computer = { id: string; name: string; state?: 'online' | 'offline' } & ComputerVersion
    const self = await client.call<Computer>('nodes.self')
    const remote = input.computer && input.computer !== self.id
    const agents = await client.call<Bot[]>(remote ? 'nodes.call' : 'bots.list', remote ? [input.computer, 'bots.list', []] : [])
    const computers = [self, ...await client.call<Computer[]>('nodes.list')]
    const latest = latestKnownBuild(computers)
    return {
      computer: input.computer ?? self.id,
      agents: agents.map(a => ({ id: a.id, name: a.name, routeClass: a.routeClass ?? null })),
      computers: computers.map(n => {
        const updateTarget = n.updatingTo ?? n.updateTarget
        const wait = n.updateWaitReason
        const updateReason = wait === 'installing' ? wait
          : n.keepLatest === false ? 'switch off'
          : n.updateBlocked ?? (n.updateError ? 'last install failed'
            : wait === 'current work' || wait === 'merge check' || wait === 'merge gap' ? 'busy'
            : wait === 'settling' || wait === 'retry' ? 'waiting for its turn' : wait)
        return {
          id: n.id, name: n.name, state: n.state, version: formatBuildVersion(n.version), buildStatus: buildStatus(n.version, latest),
          keepLatest: n.keepLatest ?? null, updateTarget: updateTarget ?? null, updateBuild: updateTarget !== undefined
            && (n.updateTarget === undefined || n.updateTarget === updateTarget) ? n.latestBuild : undefined,
          updateReason: updateReason ?? null, updateWaitReason: wait, updateError: n.updateError,
        }
      }),
    }
  }
  if (name === 'list_runtimes' || name === 'agent_create' || name === 'agent_update') {
    const self = await client.call<{ id: string; name: string }>('nodes.self')
    const computer = (input.computer as string | undefined) ?? self.id
    // Another computer is reached through this one, which says who asks.
    const on = <T>(method: string, args: unknown[]): Promise<T> => (computer === self.id ? client.call<T>(method, args) : client.call<T>('nodes.call', [computer, method, args]))
    if (name === 'list_runtimes') {
      const runtimes = await on<RuntimeStatus[]>('runtimes.list', [])
      return { computer, runtimes: runtimes.map(r => ({ id: r.id, label: r.label, state: r.state, models: [...new Set([...r.models, ...(r.modelCatalog ?? []).map(m => m.slug)])], default_model: r.defaultModel })) }
    }
    const fields = Object.fromEntries(Object.entries({ name: input.name, role: input.role, runtime: input.runtime, model: input.model, dailyTokens: input.daily_limit, instructions: input.instructions }).filter(([, v]) => v !== undefined))
    const brief = (a: Bot) => ({ id: a.id, name: a.name, role: a.role, runtime: a.runtime, model: a.model || 'default', daily_limit: a.dailyTokens, computer })
    if (name === 'agent_create') return brief(await on<Bot>('bots.create', [fields]))
    if (Object.keys(fields).length === 0) throw new Error('Provide at least one of name, role, runtime, model, daily_limit, instructions.')
    const agents = await on<Bot[]>('bots.list', [])
    const agent = agents.find(a => a.id === input.agent) ?? agents.find(a => a.name === input.agent)
    if (!agent) throw new Error(`Agent ${s('agent')} was not found on that computer. Use list_agents for its ID.`)
    return brief(await on<Bot>('bots.update', [agent.id, fields]))
  }
  if (name === 'sparky_questions') {
    const data = await client.call<{ messages: CoordinationMessage[] }>('coordination.get', [input.project])
    const rulesOnly = input.rules === true
    return data.messages
      .filter(m => m.to === 'person' && m.ok !== true && (m.action?.kind === 'accept-rule') === rulesOnly)
      .map(m => ({ id: m.id, task: m.taskId, text: m.text, action: m.action }))
  }
  if (name === 'sparky_answer') { await client.call('coordination.act', [input.project, input.message]); return 'Answer sent.' }
  if (name === 'sparky_chat') {
    const seconds = (input.wait_seconds as number | undefined) ?? 120
    return client.call('sparky.chat', [input.project, input.message, seconds], seconds * 1000 + 5000)
  }
  if (name === 'sparky_confirm') return client.call('sparky.confirm', [input.project, input.proposal, input.choice])
  if (name === 'knowledge_search') return client.call('knowledge.search', [input.project, input.query])
  const outsideWaits = (input.outsideWaits as string[] | undefined)?.map(wait => {
    const [projectId, task, extra] = wait.split('/')
    if (!projectId?.trim() || !task?.trim() || extra !== undefined) {
      throw new Error('Write a wait for another project as <project id>/<task code>.')
    }
    return { projectId, task }
  })
  if (name === 'task_create') {
    if (input.agent && !input.computer) throw new Error('Give the computer of that agent too.')
    if (!input.agent && !input.computer && input.request_id === undefined) {
      const project = (await client.call<Project[]>('projects.list')).find(p => p.id === input.project)
      if (project === undefined) throw new Error('That project no longer exists.')
      if (project.router?.moves !== true) throw new Error('Choose a computer or an agent. This project has no router that moves tasks.')
    }
  }
  const tasks = await client.call<Task[]>('tasks.list', [input.project])
  if (name === 'learning') {
    const scope = `project:${s('project')}`
    const listed = await client.call<KnowledgeNoteView[]>('knowledge.notes', [scope])
    const notes = await Promise.all(listed.filter(note => note.category === 'Rules' || note.category === 'Lessons')
      .map(note => client.call<KnowledgeNote>('knowledge.read', [scope, note.id])))
    return learningEffect(notes.map(note => ({ text: note.body.replace(/\nSeen in:[^\n]*\s*$/, '').trim(), at: note.updatedAt })), tasks, Date.now())
      .map(effect => ({
        ...effect,
        sentence: effect.enough
          ? `After this note ${effect.after.sentBack} of ${effect.after.finished} tasks were sent back; before it ${effect.before.sentBack} of ${effect.before.finished}.`
          : 'Not enough tasks yet to tell.',
      }))
  }
  const find = (id: string): Task => {
    const task = tasks.find(t => t.id === id) ?? tasks.find(t => t.code === id)
    if (!task) throw new Error(`Task ${id} was not found. Read the board and use its ID or code.`)
    return task
  }
  const compact = (t: Task & { warning?: string }) => ({
    id: t.id, code: t.code, name: t.name, status: t.status,
    agent: t.agentName ?? t.agentId, computer: t.ownerName ?? t.ownerNode,
    waits: t.parents?.map(id => tasks.find(p => p.id === id)?.code ?? id) ?? [],
    ...(t.outsideWaits?.length ? { outsideWaits: t.outsideWaits.map(wait => `${wait.label} (${wait.status})`) } : {}),
    notice: t.status === 'Done' ? undefined : personApprovalLine(t) !== undefined ? PERSON_APPROVED
      : /^(Review stopped|Merge stopped by the person)\./.test(t.reviewNotice ?? '') ? PERSON_STOPPED
      : t.reviewNotice ?? t.error ?? t.waitNotice,
    ...(t.pin ? { pinned: true } : {}),
    ...(t.rebalanceNotice === undefined ? {} : { moved: t.rebalanceNotice }),
    ...(t.warning === undefined ? {} : { warning: t.warning }),
  })
  if (name === 'board') return tasks.map(compact)
  const patch = Object.fromEntries(Object.entries({ name: input.name, prompt: input.prompt, acceptance: input.acceptance, agentId: input.agent, ownerNode: input.computer, pin: input.pin, priority: input.priority, parents: input.waits, outsideWaits, files: input.files }).filter(([, v]) => v !== undefined))
  if (name === 'task_create') {
    const draft = { projectId: input.project, ...patch }
    return compact(await (input.request_id === undefined ? client.call<Task>('tasks.create', [draft])
      : client.call<Task>('tasks.createOnce', [draft, input.request_id])))
  }
  if (name === 'task_update') return compact(await client.call<Task>('tasks.update', [input.task, patch, input.project]))
  const task = find(s('task'))
  if (name === 'task_result') return {
    result: task.result ?? 'No result yet.',
    changes: await client.call('tasks.diff', [task.id]),
    reviews: (task.reviews ?? []).map(review => ({
      round: review.round,
      state: review.state,
      ...(review.agentName === undefined ? {} : { reviewer: review.agentName }),
      ...(review.nodeName === undefined ? {} : { computer: review.nodeName }),
      note: review.note.length > 3_000 ? review.note.slice(0, 3_000) + ' …' : review.note,
      ...(review.finishedAt === undefined ? {} : { finishedAt: new Date(review.finishedAt).toISOString() }),
    })),
    ...(task.reviewNotice === undefined ? {} : { notice: task.reviewNotice }),
  }
  if (name === 'task_captures' || name === 'task_capture') {
    if (task.projectId !== s('project')) throw new Error('That task was not found in this project.')
    const images = proofImagesOf(task.proof)
    if (name === 'task_capture') {
      const hash = s('image').toLowerCase()
      if (!images.some(line => line.image.id === hash)) throw new Error('That image is not proof of this task.')
      return client.call<string>('proof.image', [task.id, hash, task.projectId])
    }
    const captures = images
      .sort((a, b) => (b.capture?.runNumber ?? 0) - (a.capture?.runNumber ?? 0) || b.at - a.at)
      .map(({ image, capture, status, label, at, command }) => ({
        ...image, taskId: task.id, taskCode: capture?.taskCode ?? task.code ?? null, label, status, at,
        attemptId: capture?.attemptId ?? null, runNumber: capture?.runNumber ?? null, computer: capture?.computer ?? null,
        shot: capture?.shot ?? recordedShot(command) ?? null,
      }))
    return captures.length ? { captures } : { captures, note: 'This task has no proof captures.' }
  }
  const method = { task_note: 'tasks.note', task_start: 'tasks.start', task_stop: 'tasks.stop', task_send_back: 'tasks.sendBack' }[name]
  if (!method) throw new Error('Choose a coordinator tool from tools/list.')
  try {
    const args = ['task_note', 'task_send_back'].includes(name) ? [task.id, input.note] : [task.id]
    if (name === 'task_send_back' && input.request_id !== undefined) args.push(input.request_id)
    if (name === 'task_start') {
      const result = await client.call<TaskStartResult | undefined>(method, args)
      if (result?.status === 'queued' || result?.status === 'held' || result?.status === 'refused'
        || result?.status === 'working' || result?.status === 'planning') return result
      throw new Error('The task’s owner did not report a start state. Read the board before retrying.')
    }
    const answer = await client.call<QueuedLinkedCall | undefined>(method, args)
    if (answer?.status === 'queued') return { status: answer.status, request_id: answer.id, message: answer.message }
  } catch (error) {
    if (task.ownerNode && error instanceof Error && error.message === 'PerkOS did not answer in time. The request may still have been applied. Read the board before retrying.') {
      const self = await client.call<{ id: string }>('nodes.self').catch(() => undefined)
      if (self && task.ownerNode !== self.id) throw new Error(linkedTimeout(task.ownerName || task.ownerNode))
    }
    throw error
  }
  if (name === 'task_note') return 'Note saved.'
  return name === 'task_send_back' ? 'Sent back with your note.' : 'Stop requested.'
}
