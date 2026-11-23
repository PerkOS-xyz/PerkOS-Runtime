import type { Bot, ChatMessage, RuntimeStatus } from './contract'
import { runtimeNeedsUpdate, runtimeSignedOut } from './runtime-failure'
import { answers, canAnswer } from './setup'

export interface SparkyProblem {
  kind: 'signed-out' | 'missing' | 'too-old' | 'resting' | 'no-model' | 'timeout' | 'status-only' | 'failed'
  sentence: string
  action: 'settings' | 'retry'
  progress?: number
}

export interface SparkyModelChoice {
  runtime: string
  model?: string
}

export interface SparkyCheckpoint {
  tasks: string[]
  draft: string
}

export interface SparkyFailure extends SparkyProblem {
  runtime: string
  model: string
  checkpoint?: SparkyCheckpoint
  checkedUnavailable?: true
  alternative?: SparkyModelChoice & { label: string }
}

export const builtInStatusReply = 'PROJECT_STATUS'

export function sparkyProblem(status: RuntimeStatus | undefined, failure = ''): SparkyProblem {
  const label = status?.label ?? 'my assistant'
  const hasAction = (id: string) => status?.actions.some(action => action.id === id) === true
  if (failure === builtInStatusReply || failure.startsWith(builtInStatusReply + '\n')) {
    return { kind: 'status-only', sentence: 'I could only show the project status. I did not handle your request.', action: 'retry' }
  }
  if (/timed out|timeout|deadline/i.test(failure)) return { kind: 'timeout', sentence: 'I ran out of time while answering.', action: 'retry' }
  if (status?.cli?.installed === false || /is not installed/i.test(failure)) return { kind: 'missing', sentence: `I need ${label} installed on this computer to answer.`, action: 'settings' }
  if (runtimeNeedsUpdate(failure) || (!answers(status) && (hasAction('update') || runtimeNeedsUpdate(status?.detail ?? '')))) {
    return { kind: 'too-old', sentence: `I need a newer version of ${label} to answer.`, action: 'settings' }
  }
  if (hasAction('login') || status?.cli?.signedIn === false || runtimeSignedOut(failure)) {
    return { kind: 'signed-out', sentence: `I am signed out of ${label} on this computer.`, action: 'settings' }
  }
  if ((status?.state === 'busy' && (status.subscription === true || status.cooling?.length))
    || /usage limit|rate limit|is busy right now|all.*(?:resting|cooling)/i.test(failure)) {
    return { kind: 'resting', sentence: `I am waiting for ${label} to be ready again.`, action: 'settings' }
  }
  const download = status?.builtin?.models.find(model => model.download?.state === 'running')
  if (!answers(status) && download !== undefined) {
    const percent = download.onDisk ? NaN : Math.floor((download.haveGb / download.sizeGb) * 100)
    return {
      kind: 'no-model', sentence: `I am getting ${download.label} ready so I can answer.`, action: 'settings',
      ...(Number.isFinite(percent) ? { progress: Math.max(0, Math.min(99, percent)) } : {}),
    }
  }
  if (!answers(status) && (status !== undefined || failure === '' || /runtime is not available/i.test(failure))) {
    return { kind: 'no-model', sentence: 'I have no model to think with yet.', action: 'settings' }
  }
  return { kind: 'failed', sentence: 'My model could not finish an answer.', action: 'retry' }
}

export function sparkyAvailability(bot: Bot, runtimes: readonly RuntimeStatus[]): SparkyProblem | undefined {
  if (runtimes.length === 0 || canAnswer(bot, runtimes)) return undefined
  return sparkyProblem(runtimes.find(runtime => runtime.id === bot.runtime))
}

/** The latest failure for each request which has yet to receive an answer. */
export function waitingForSparky(history: readonly ChatMessage[]): Map<string, ChatMessage> {
  const waiting = new Map<string, ChatMessage>()
  for (const message of history) {
    if (message.replyTo === undefined) continue
    if (message.sparkyFailure === undefined) waiting.delete(message.replyTo)
    else waiting.set(message.replyTo, message)
  }
  return waiting
}
