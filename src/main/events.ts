/**
 * Core events as the `CoreEvent`s every client receives.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from './milestones'
import type { CoreEvent } from '../shared/contract'
import type {} from './core/account'
import type {} from './core/knowledge'
import type {} from './core/health'
import type {} from './core/nodes'
import type {} from './core/oplog'
import type {} from './core/coordinator'
import type {} from './core/plan'
import type {} from './remote'

/**
 * Events that never leave this computer's own window. A terminal is the person's own shell, with nothing between
 * it and the computer, and only the window may open one: what it prints stays there too, and goes to no paired
 * phone or browser and to no linked computer.
 */
export const WINDOW_ONLY_EVENTS: ReadonlySet<CoreEvent['type']> = new Set<CoreEvent['type']>(['terminal/data', 'terminal/exit', 'link/requests', 'link/open', 'knowledge/personal'])

/**
 * Events a paired phone or browser may have and a linked computer never does, whatever it shares: this computer's
 * privacy labels name the notes of projects kept off linked computers too, and each computer keeps its own.
 */
export const NOT_TO_LINKED_COMPUTERS: ReadonlySet<CoreEvent['type']> = new Set<CoreEvent['type']>(['knowledge/privacy'])

/**
 * An event as a paired device or a linked computer may have it. The code that pairs a new device is shown to the
 * person at the computer and to nobody else: a device that read it could pair again as something it was not let
 * in as.
 * @returns the event to send, or nothing when it stays with this computer's own window.
 */
export function forOthers(event: CoreEvent): CoreEvent | undefined {
  if (WINDOW_ONLY_EVENTS.has(event.type)) return undefined
  if (event.type === 'link/joined' && event.recipients === undefined) return undefined
  if (event.type !== 'remote') return event
  const { pairing: _code, ...remote } = event.remote
  return { ...event, remote: { ...remote, devices: remote.devices.map(({ permission: _permission, renewal: _renewal, ...device }) => device) } }
}

const WINDOW_EVENT_INTERVAL_MS = 1_000

/**
 * Forward core events to one client.
 * @param ctx - the core context.
 * @param send - delivers an event to the client.
 * @param options - gather the window's state notices by computer, scope and project.
 * @returns a disposer that stops sending.
 */
export function forwardEvents(ctx: Context, send: (event: CoreEvent, snapshot?: CoreEvent) => void,
  { gatherForWindow = false }: { gatherForWindow?: boolean } = {}): () => void {
  let pending = new Map<string | undefined, Map<string, CoreEvent>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const forward = (event: CoreEvent, snapshot?: CoreEvent): void => {
    if (gatherForWindow) {
      if (event.type === 'node/reset') pending.delete(event.nodeId)
      if (event.type === 'nodes') {
        const allowed = new Set(event.nodes.filter(node => node.permissionEnded === undefined).map(node => node.id))
        for (const nodeId of pending.keys()) if (nodeId !== undefined && !allowed.has(nodeId)) pending.delete(nodeId)
      }
      const notice = event.type === 'node/event' ? event.event : event
      if (notice.type === 'oplog' || notice.type === 'plan' || notice.type === 'coordination') {
        const nodeId = event.type === 'node/event' ? event.nodeId : undefined
        const notices = pending.get(nodeId) ?? new Map<string, CoreEvent>()
        notices.set(notice.type + ':' + (notice.type === 'oplog' ? notice.scope : notice.projectId), event)
        pending.set(nodeId, notices)
        timer ??= setTimeout(() => {
          timer = undefined
          const batch = pending
          pending = new Map()
          for (const notices of batch.values()) for (const notice of notices.values()) send(notice)
        }, WINDOW_EVENT_INTERVAL_MS).unref()
        return
      }
    }
    send(event, snapshot)
  }
  const disposers = [
    ctx.on('health/disk', alerts => send({ type: 'health/disk', alerts })),
    ctx.on('task/milestone', event => send(event)),
    ctx.on('bots/changed', bots => send({ type: 'bots', bots })),
    ctx.on('account/changed', account => send({ type: 'account', ...(account === undefined ? {} : { account }) })),
    ctx.on('account/waiting', signingIn => send({ type: 'account/waiting', signingIn })),
    ctx.on('runtimes/changed', runtimes => send({ type: 'runtimes', runtimes })),
    ctx.on('connections/changed', connections => send({ type: 'connections', connections })),
    ctx.on('orgs/changed', (orgs, activeOrgId) => send({ type: 'orgs', orgs, activeOrgId })),
    ctx.on('projects/changed', projects => send({ type: 'projects', projects })),
    ctx.on('tasks/published', (delta, snapshot) => send(delta, snapshot)),
    ctx.on('work/activity', (taskId, text, ageMs) => send({ type: 'activity', taskId, ...(text === undefined ? {} : { text }), ageMs })),
    ctx.on('work/changed', (work, assignmentsChanged) => send({ type: 'work', work, assignmentsChanged })),
    ctx.on('checks/changed', checks => send({ type: 'checks', checks })),
    ctx.on('turn/event', event => send(event)),
    ctx.on('link/requests', count => send({ type: 'link/requests', count })),
    ctx.on('link/joined', send),
    ctx.on('remote/changed', remote => send({ type: 'remote', remote })),
    ctx.on('terminal/data', (terminalId, data) => send({ type: 'terminal/data', terminalId, data })),
    ctx.on('terminal/exit', (terminalId, code) => send({ type: 'terminal/exit', terminalId, code })),
    ctx.on('nodes/version', computer => send({ type: 'computer', computer })),
    ctx.on('nodes/renamed', name => send({ type: 'computer-name', name })),
    ctx.on('nodes/changed', nodes => forward({ type: 'nodes', nodes })),
    // Linked board deltas go straight to the window. Devices can use the corresponding full board.
    ctx.on('nodes/event', (nodeId, event, snapshot) => forward({ type: 'node/event', nodeId, event }, snapshot === undefined ? undefined : { type: 'node/event', nodeId, event: snapshot })),
    ctx.on('nodes/reset', (nodeId, sharingChanged) => forward({ type: 'node/reset', nodeId, ...(sharingChanged ? { sharingChanged } : {}) })),
    ctx.on('knowledge/changed', scopeId => send({ type: 'knowledge', scopeId })),
    ctx.on('knowledge/personal', event => send(event)),
    ctx.on('knowledge/privacy', privacy => send({ type: 'knowledge/privacy', privacy })),
    ctx.on('oplog/changed', scope => forward({ type: 'oplog', scope })),
    ctx.on('plans/changed', (projectId, plan) => forward({ type: 'plan', projectId, ...(plan === undefined ? {} : { plan }) })),
    ctx.on('brakes/changed', brakes => send({ type: 'brakes', brakes })),
    ctx.on('coordination/changed', (projectId, lead, messages) => forward({ type: 'coordination', projectId, ...(lead === undefined ? {} : { lead }), messages })),
  ]
  return () => {
    clearTimeout(timer)
    pending.clear()
    for (const dispose of disposers) dispose()
  }
}
