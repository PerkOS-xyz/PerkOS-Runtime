import { type Desk, readDesk } from '../../../shared/desks'
import { record } from './catalogue-api'

const repository = 'PerkOS-xyz/PerkOS-Desk-Social-Video'
const api = `https://api.github.com/repos/${repository}`
const tagPattern = /^v(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/

async function read(fetcher: typeof fetch, url: string): Promise<string> {
  const response = await fetcher(url, {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok || !response.body) throw new Error(`Could not read the Social Video release (HTTP ${response.status}).`)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, size).toString('utf8')
      size += value.length
      if (size > 512 * 1024) throw new Error('Social Video release data is too large.')
      chunks.push(value)
    }
  } finally {
    await reader.cancel()
  }
}

export async function socialVideoTags(fetcher: typeof fetch): Promise<string[]> {
  const releases: unknown = JSON.parse(await read(fetcher, `${api}/releases?per_page=20`))
  if (!Array.isArray(releases)) throw new Error('GitHub returned an invalid desk release list.')
  return [...new Set(releases.flatMap(entry => {
    const release = record(entry)
    const tag = release?.tag_name
    return release?.draft === false && typeof tag === 'string' && tagPattern.test(tag) ? [tag] : []
  }))]
}

export async function socialVideoDesk(fetcher: typeof fetch, tag: string): Promise<Desk> {
  if (!tagPattern.test(tag)) throw new Error('Choose a published Social Video release.')
  const release = record(JSON.parse(await read(fetcher, `${api}/releases/tags/${tag}`)))
  if (release?.draft !== false || release.tag_name !== tag) throw new Error('Choose a published Social Video release.')
  const commit = record(JSON.parse(await read(fetcher, `${api}/commits/${tag}`)))?.sha
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) throw new Error('The desk release has no valid commit.')
  const source = `https://raw.githubusercontent.com/${repository}/${commit}`
  const [json, pluginsLock] = await Promise.all([read(fetcher, `${source}/desk.json`), read(fetcher, `${source}/plugins.lock`)])
  const descriptor = record(JSON.parse(json))
  if (descriptor?.id !== 'social-video' || descriptor.tier !== 'public') throw new Error('The release does not contain a Social Video desk.')
  // The original Social Video template uses its tag as the version and names
  // setup fields directly. Keep those questions in the standard desk wizard.
  if (descriptor.version === tag.slice(1) && Array.isArray(descriptor.steps) && Array.isArray(descriptor.seats)) {
    const targets: Record<string, string> = {
      productFolder: 'project.folder', appWindow: 'social-video.window', networks: 'social-video.networks', accountHandle: 'social-video.account',
    }
    descriptor.version = 1
    descriptor.steps = [
      { id: 'project', title: 'Project', questions: [{ id: 'project-name', kind: 'text', fills: 'project.name', label: 'Project name', required: true, default: descriptor.name }] },
      ...descriptor.steps.map(entry => {
        const step = record(entry)
        if (!step || !Array.isArray(step.questions)) return entry
        return { ...step, questions: step.questions.map((entry: unknown) => {
          const question = record(entry)
          const target = question?.fills
          return typeof target === 'string' && Object.hasOwn(targets, target) ? { ...question, fills: targets[target] } : entry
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
  return readDesk({ ...descriptor, pluginsLock, release: { tag, commit } })
}
