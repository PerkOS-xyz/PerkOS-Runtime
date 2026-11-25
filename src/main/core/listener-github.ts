import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { TextDecoder } from 'node:util'
import type { ListenerCloudEnvelope, ListenerSource } from '../../shared/contract'
import { normalizeListenerEvent } from '../../shared/listeners'
import { folderRepository, gitFresh, githubRepo } from './git'

export type GitHubListenerSource = Extract<ListenerSource, { kind: 'github' }>

const actions = {
  issues: new Set(['opened', 'edited', 'closed', 'reopened', 'assigned', 'unassigned', 'labeled', 'unlabeled']),
  pull_request: new Set(['opened', 'edited', 'closed', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft',
    'assigned', 'unassigned', 'labeled', 'unlabeled', 'review_requested', 'review_request_removed']),
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined
}

export function githubNumericId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function githubOriginMatches(folder: string | undefined, repository: string): boolean {
  return folder !== undefined && folderRepository(folder)?.origin ===
    createHash('sha256').update('github.com/' + repository).digest('hex')
}

export async function githubListenerRepository(folder: string | undefined): Promise<string> {
  const origin = folder && await gitFresh(folder, ['config', '--local', '--includes', '--null', '--get-all', 'remote.origin.url'], 5_000)
  const repository = origin && origin.code === 0 ? githubRepo(origin.stdout.split('\0', 1)[0]!)?.toLowerCase() : undefined
  if (!repository || !githubOriginMatches(folder, repository)) throw new Error('Choose a project folder with a GitHub origin.')
  return repository
}

function githubEvent(event: unknown, payload: unknown) {
  if (event !== 'issues' && event !== 'pull_request') return
  const action = field(payload, 'action')
  const item = field(payload, event === 'issues' ? 'issue' : 'pull_request')
  const number = field(item, 'number')
  if (typeof action !== 'string' || !actions[event].has(action) || !githubNumericId(number) ||
    (event === 'pull_request' && field(payload, 'number') !== number)) return
  return normalizeListenerEvent('github', { event, action, number: String(number) })
}

export function githubSample(sample: unknown) {
  return githubEvent(field(sample, 'event'), field(sample, 'payload')) ?? normalizeListenerEvent('github', {})
}

export function verifyGitHubDelivery(source: GitHubListenerSource, delivery: ListenerCloudEnvelope['github'], secret: string) {
  if (!delivery || typeof delivery.body !== 'string' || delivery.body.length > 350_000 ||
    typeof delivery.signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(delivery.signature) ||
    typeof delivery.deliveryId !== 'string' || !/^[\w-]{1,256}$/.test(delivery.deliveryId) || !secret) return
  // Base64 transfers the original bytes without depending on JSON re-encoding.
  const body = Buffer.from(delivery.body, 'base64')
  if (body.length > 256 * 1024 || body.toString('base64') !== delivery.body) return
  const expected = createHmac('sha256', secret).update(body).digest()
  if (!timingSafeEqual(expected, Buffer.from(delivery.signature.slice(7), 'hex'))) return
  try {
    const payload: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
    const repository = field(payload, 'repository')
    const name = field(repository, 'full_name')
    if (field(repository, 'id') !== source.repositoryId ||
      typeof name !== 'string' || name.toLowerCase() !== source.repository) return
    return githubEvent(delivery.event, payload)
  } catch {
    return undefined
  }
}
