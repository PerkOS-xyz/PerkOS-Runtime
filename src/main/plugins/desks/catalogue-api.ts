import { DESK_FORMAT, type Desk, readDesk } from '../../../shared/desks'
import { PERKOS_API } from '../../../shared/perkos-addresses'

export const CATALOGUE_INTERVAL = 300_000

export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export const reasonOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

export class DeskRateLimit extends Error {
  constructor(readonly retryAt: number) {
    super('PerkOS returned HTTP 429.')
  }
}

// All tiers go through this request policy. The public catalogue needs only anonymous GETs.
async function get(fetcher: typeof fetch, signal: AbortSignal, tier: 'public', id?: string): Promise<unknown> {
  const path = id === undefined ? '' : '/' + encodeURIComponent(id)
  const response = await fetcher(`${PERKOS_API}/desk-templates${path}`, {
    method: 'GET', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  if (response.status === 429) {
    const value = response.headers.get('Retry-After')
    const now = Date.now()
    const retryAt = value === null ? now + CATALOGUE_INTERVAL
      : /^\d+$/.test(value) ? now + Number(value) * 1_000 : Date.parse(value)
    throw new DeskRateLimit(Number.isFinite(retryAt) ? retryAt : now + CATALOGUE_INTERVAL)
  }
  if (!response.ok) throw new Error(`PerkOS returned HTTP ${response.status} for the ${tier} catalogue.`)
  return response.json()
}

export async function readPublicCatalogue(fetcher: typeof fetch, signal: AbortSignal, reject: (id: string, reason: string) => void): Promise<Desk[]> {
  const catalogue = record(await get(fetcher, signal, 'public'))
  const entries = catalogue?.['desks']
  if (catalogue?.['ok'] !== true || catalogue['format'] !== DESK_FORMAT || !Array.isArray(entries)) throw new Error('PerkOS returned an invalid desk catalogue.')
  const desks: Desk[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    const card = record(entry)
    const id = card?.['id']
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || card?.['tier'] !== 'public' ||
      typeof card['version'] !== 'number' || !Number.isSafeInteger(card['version']) || card['version'] < 1) {
      reject(typeof id === 'string' ? id : '(unknown)', 'Invalid public desk listing.')
      continue
    }
    if (seen.has(id)) {
      reject(id, 'Duplicate desk listing.')
      continue
    }
    seen.add(id)
    let body: Record<string, unknown> | undefined
    try {
      body = record(await get(fetcher, signal, 'public', id))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      reject(id, 'Invalid desk JSON.')
      continue
    }
    try {
      const descriptor = record(body?.['desk'])
      if (body?.['ok'] !== true || !descriptor) throw new Error('Invalid desk response.')
      for (const field of ['repository', 'release']) {
        if (card[field] !== undefined && descriptor[field] !== undefined && card[field] !== descriptor[field]) {
          throw new Error(`Desk ${field} does not match its listing.`)
        }
      }
      const lock = body['pluginsLock']
      const desk = readDesk({ repository: card.repository, release: card.release, ...descriptor,
        ...(lock === undefined ? {} : { pluginsLock: lock }) })
      if (desk.repository !== undefined && typeof desk.release !== 'string') throw new Error('A repository listing must give a release tag hint.')
      if (desk.id !== id || desk.version !== card['version'] || desk.tier !== card['tier']) throw new Error('Desk does not match its listing.')
      desks.push(desk)
    } catch (error) {
      reject(id, reasonOf(error))
    }
  }
  return desks
}
