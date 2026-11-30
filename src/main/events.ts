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
export const WINDOW_ONLY_EVENTS: ReadonlySet<CoreEvent['type']> = new Set<CoreEvent['type']>(['terminal/data', 'terminal/exit', 'link/requests', 'link/open'])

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
  return { ...event, remote: { ...remote, devices: remote.devices.map(({ permission: _permission, ...device }) => device) } }
}

/**
 * Send every core event to one client.
 * @param ctx - the core context.
 * @param send - delivers an event to the client.
 * @returns a disposer that stops sending.
 */
export function forwardEvents(ctx: Context, send: (event: CoreEvent, snapshot?: CoreEvent) => void): () => void {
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
    ctx.on('nodes/changed', nodes => send({ type: 'nodes', nodes })),
    // The window gets only the change: nothing there reads another computer's board from this envelope, and the
    // whole board NodeLink rebuilt was megabytes on every change. Devices still get that board (remote.ts publish).
    ctx.on('nodes/event', (nodeId, event, snapshot) => send({ type: 'node/event', nodeId, event }, snapshot === undefined ? undefined : { type: 'node/event', nodeId, event: snapshot })),
    ctx.on('nodes/reset', (nodeId, sharingChanged) => send({ type: 'node/reset', nodeId, ...(sharingChanged ? { sharingChanged } : {}) })),
    ctx.on('knowledge/changed', scopeId => send({ type: 'knowledge', scopeId })),
    ctx.on('oplog/changed', scope => send({ type: 'oplog', scope })),
    ctx.on('plans/changed', (projectId, plan) => send({ type: 'plan', projectId, ...(plan === undefined ? {} : { plan }) })),
    ctx.on('brakes/changed', brakes => send({ type: 'brakes', brakes })),
    ctx.on('coordination/changed', (projectId, lead, messages) => send({ type: 'coordination', projectId, ...(lead === undefined ? {} : { lead }), messages })),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}
