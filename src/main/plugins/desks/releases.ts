import { DESK_CONTEXT_PREFIX, DESK_RELEASE_TAG, DESK_REPOSITORY, type Desk, readDesk } from '../../../shared/desks'
import { record } from './catalogue-api'

function repositoryPath(repository: string): string {
  const path = DESK_REPOSITORY.exec(repository)?.[1]
  if (!path) throw new Error('Invalid public desk repository.')
  return path
}

async function read(fetcher: typeof fetch, url: string, signal: AbortSignal): Promise<{ text: string; link: string | null }> {
  const response = await fetcher(url, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
  })
  if (!response.ok || !response.body) throw new Error(`Could not read the desk release (HTTP ${response.status}).`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return { text: Buffer.concat(chunks, size).toString('utf8'), link: response.headers.get('Link') }
      size += value.length
      if (size > 512 * 1024) throw new Error('Desk release data is too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
}

export async function latestDeskRelease(fetcher: typeof fetch, repository: string, signal: AbortSignal): Promise<string | undefined> {
  const url = `https://api.github.com/repos/${repositoryPath(repository)}/releases?per_page=20`
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
  let newest: { tag: string; published: number } | undefined
  let page = 1
  while (true) {
    const { text, link } = await read(fetcher, page === 1 ? url : `${url}&page=${page}`, deadline)
    const releases: unknown = JSON.parse(text)
    if (!Array.isArray(releases)) throw new Error('GitHub returned an invalid desk release list.')
    for (const entry of releases) {
      const release = record(entry)
      const tag = release?.tag_name
      if (release?.draft !== false || typeof tag !== 'string' || !DESK_RELEASE_TAG.test(tag)) continue
      const published = (typeof release.published_at === 'string' && Date.parse(release.published_at)) || 0
      if (!newest || published > newest.published ||
        (published === newest.published && tag.localeCompare(newest.tag, 'en', { numeric: true }) > 0)) newest = { tag, published }
    }
    if (!link?.includes('rel="next"')) return newest?.tag
    page++
  }
}

export async function readDeskRelease(fetcher: typeof fetch, desk: Desk, repository: string, tag: string, signal: AbortSignal): Promise<Desk> {
  const path = repositoryPath(repository)
  const api = `https://api.github.com/repos/${path}`
  const release = record(JSON.parse((await read(fetcher, `${api}/releases/tags/${tag}`, signal)).text))
  if (release?.draft !== false || release.tag_name !== tag) throw new Error('Choose a published desk release.')
  const commit = record(JSON.parse((await read(fetcher, `${api}/commits/tags/${tag}`, signal)).text))?.sha
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('The desk release has no valid commit.')
  const source = `https://raw.githubusercontent.com/${path}/${commit}`
  const [json, lock] = await Promise.all([read(fetcher, `${source}/desk.json`, signal), read(fetcher, `${source}/plugins.lock`, signal)])
  const descriptor = record(JSON.parse(json.text))
  if (descriptor?.id !== desk.id || descriptor.tier !== 'public') throw new Error('The release does not match its public desk listing.')
  // Older release descriptors used the tag as the version and named setup fields directly.
  if (descriptor.version === tag.slice(1) && Array.isArray(descriptor.steps) && Array.isArray(descriptor.seats)) {
    descriptor.version = desk.version
    descriptor.steps = [
      { id: 'project', title: 'Project', questions: [{ id: 'project-name', kind: 'text', fills: 'project.name', label: 'Project name', required: true, default: descriptor.name }] },
      ...descriptor.steps.map(entry => {
        const step = record(entry)
        if (!step || !Array.isArray(step.questions)) return entry
        return { ...step, questions: step.questions.map((entry: unknown) => {
          const question = record(entry)
          const target = question?.fills
          if (question?.kind === 'folder' && target === 'productFolder') return { ...question, fills: 'project.folder' }
          if ((question?.kind === 'text' || question?.kind === 'long-text') && typeof target === 'string' && /^[a-z][A-Za-z0-9]*$/.test(target)) {
            return { ...question, fills: `${DESK_CONTEXT_PREFIX}${question.id}` }
          }
          return entry
        }) }
      }),
      { id: 'team', title: 'Team', questions: descriptor.seats.map(seat => ({ id: `seat-${seat?.id}`, kind: 'seat', seat: seat?.id })) },
      { id: 'permissions', title: 'Permissions', questions: [
        { id: 'access', kind: 'power', asks: 'project.access' },
        { id: 'allow', kind: 'power', asks: 'project.allow' },
        { id: 'review', kind: 'power', asks: 'project.review' },
      ] },
    ]
  }
  return readDesk({ ...descriptor, repository, pluginsLock: lock.text, release: { tag, commit } })
}
