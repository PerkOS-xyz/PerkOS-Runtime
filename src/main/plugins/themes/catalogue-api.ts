import type { PublishedThemeTemplate } from '../../../shared/contract'
import { PERKOS_API } from '../../../shared/perkos-addresses'
import { MAX_THEME_TEMPLATE_BYTES, readThemeTemplate } from '../../../shared/theme-template-file'
import { reasonOf, record } from '../desks/catalogue-api'

export const CATALOGUE_INTERVAL = 300_000
export const MAX_TEMPLATES = 64
const THEME_ID = /^[a-z][a-z0-9-]{0,39}$/

export class ThemeRetryAfter extends Error {
  constructor(readonly retryAt: number, status: number) {
    super('Theme catalogue returned HTTP ' + status + '.')
  }
}

class MissingRevision extends Error {}
class OversizedBody extends Error {}

export function readPublishedTheme(value: unknown): PublishedThemeTemplate {
  const entry = record(value)
  const id = entry?.['id']
  const version = entry?.['version']
  if (typeof id !== 'string' || !THEME_ID.test(id) ||
    typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
    throw new Error('Invalid published theme ID or revision.')
  }
  return { id, version, theme: readThemeTemplate(entry?.['theme']) }
}

async function get(fetcher: typeof fetch, signal: AbortSignal, detail?: string): Promise<unknown> {
  const response = await fetcher(PERKOS_API + '/theme-templates' + (detail ?? ''), {
    method: 'GET', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  const reader = response.body?.getReader()
  try {
    const retry = response.headers.get('Retry-After')
    if (!response.ok && (retry !== null || response.status === 429)) {
      const now = Date.now()
      const retryAt = retry === null ? NaN : /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)
      throw new ThemeRetryAfter(Number.isFinite(retryAt) ? retryAt : now + CATALOGUE_INTERVAL, response.status)
    }
    if (response.status === 404 && detail !== undefined) throw new MissingRevision('A published theme revision disappeared.')
    if (!response.ok || reader === undefined) throw new Error('Invalid theme catalogue response (HTTP ' + response.status + ').')
    const limit = detail === undefined ? 64 * 1024 : MAX_THEME_TEMPLATE_BYTES + 1024
    if (Number(response.headers.get('Content-Length')) > limit) throw new OversizedBody('Theme catalogue response is too large.')
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let body = ''
    let size = 0
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > limit) throw new OversizedBody('Theme catalogue response is too large.')
      try {
        body += decoder.decode(chunk.value, { stream: true })
      } catch {
        throw new SyntaxError('Theme catalogue response must be UTF-8.')
      }
    }
    try {
      body += decoder.decode()
    } catch {
      throw new SyntaxError('Theme catalogue response must be UTF-8.')
    }
    return JSON.parse(body) as unknown
  } finally {
    // Silent: A cancellation error during cleanup does not affect the catalogue result.
    void reader?.cancel().catch(() => {})
  }
}

type Reject = (id: string, reason: string) => void

async function readListing(fetcher: typeof fetch, signal: AbortSignal, reject: Reject): Promise<PublishedThemeTemplate[]> {
  const listing = record(await get(fetcher, signal))
  const entries = listing?.['themes']
  if (listing?.['ok'] !== true || listing['format'] !== 1 || !Array.isArray(entries) || entries.length > MAX_TEMPLATES) {
    throw new Error('PerkOS returned an invalid or oversized theme listing.')
  }

  const themes: PublishedThemeTemplate[] = []
  const seen = new Set<string>()
  // Sequential requests stop immediately when the server asks us to wait.
  for (const entry of entries) {
    const card = record(entry)
    const id = card?.['id']
    const version = card?.['version']
    const name = card?.['name']
    const scheme = card?.['scheme']
    if (typeof id !== 'string' || !THEME_ID.test(id) || seen.has(id) ||
      typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 ||
      typeof name !== 'string' || !name.trim() || (scheme !== 'light' && scheme !== 'dark')) {
      reject(typeof id === 'string' ? id : '(unknown)', 'Invalid or duplicate theme listing entry.')
      continue
    }
    seen.add(id)
    let detail: Record<string, unknown> | undefined
    try {
      detail = record(await get(fetcher, signal, '/' + encodeURIComponent(id) + '?version=' + version))
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof OversizedBody)) throw error
      reject(id, reasonOf(error))
      continue
    }
    const template = record(detail?.['template'])
    if (detail?.['ok'] === true && template !== undefined &&
      ((typeof template['id'] === 'string' && THEME_ID.test(template['id']) && template['id'] !== id) ||
        (typeof template['version'] === 'number' && Number.isSafeInteger(template['version']) &&
          template['version'] >= 1 && template['version'] !== version))) {
      throw new Error('Published theme ' + id + ' does not match its listing.')
    }
    let published: PublishedThemeTemplate
    try {
      if (detail?.['ok'] !== true) throw new Error('Invalid theme detail response.')
      published = readPublishedTheme(template)
    } catch (error) {
      reject(id, reasonOf(error))
      continue
    }
    if (published.theme.name !== name || published.theme.scheme !== scheme) {
      throw new Error('Published theme ' + id + ' does not match its listing.')
    }
    themes.push(published)
  }
  return themes
}

export async function readPublicCatalogue(fetcher: typeof fetch, signal: AbortSignal, reject: Reject): Promise<PublishedThemeTemplate[]> {
  try {
    return await readListing(fetcher, signal, reject)
  } catch (error) {
    if (!(error instanceof MissingRevision)) throw error
    return readListing(fetcher, signal, reject)
  }
}
