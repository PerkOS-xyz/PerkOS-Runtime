import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { LocalModel } from './catalog'

function parse(address: string) {
  const url = URL.parse(address)
  if (url?.protocol !== 'https:') throw new Error('The model address must use HTTPS.')
  if (url.host !== 'huggingface.co' || url.username || url.password) throw new Error('The model address must be on huggingface.co without credentials.')
  const match = /^\/([\w.-]+\/[\w.-]+)\/resolve\/([^/]+)\/([^/]+)$/.exec(url.pathname)
  if (!match) throw new Error('The model address path must have the form /<owner>/<repo>/resolve/<revision>/<file>.')
  const [, source = '', revision = '', file = ''] = match
  let label: string
  try { label = decodeURIComponent(file) } catch { throw new Error('The model filename must use valid URL encoding.') }
  if (!label.endsWith('.gguf')) throw new Error('The model filename must end in .gguf.')
  if (/[\/\\\x00-\x1f]/.test(label)) throw new Error('The model address must name a single file.')
  return { url: new URL(url.pathname, url.origin), source, revision, file, label }
}

function pin(address: ReturnType<typeof parse>, commit: string, size: string, etag: string): LocalModel {
  const sha256 = etag.replace(/^"([^"]+)"$/, '$1').toLowerCase()
  const bytes = Number(size)
  if (!/^[a-f\d]{40}$/i.test(commit)) throw new Error('Hugging Face did not provide a valid x-repo-commit header.')
  if (!/^\d+$/.test(size) || bytes <= 0) throw new Error('Hugging Face did not provide a valid x-linked-size header.')
  if (bytes > 80e9) throw new Error('The model exceeds the 80 GB size limit.')
  if (!/^[a-f\d]{64}$/.test(sha256)) throw new Error('Hugging Face did not provide a valid SHA-256 in the x-linked-etag header.')
  const stem = address.label.slice(0, -5).replace(/[^a-z0-9_-]/gi, '-').slice(0, 120).toLowerCase()
  const id = 'custom-' + stem + '-' + sha256.slice(0, 8)
  return {
    id, label: address.label, section: 'custom', source: address.source, file: id + '.gguf',
    url: address.url.origin + '/' + address.source + '/resolve/' + commit + '/' + address.file,
    bytes, sha256, proven: false, thinks: false,
  }
}

async function inspect(address: string): Promise<LocalModel> {
  const parsed = parse(address)
  const signal = AbortSignal.timeout(20_000)
  const names = ['x-repo-commit', 'x-linked-size', 'x-linked-etag'] as const
  const headers = new Headers()
  let url = parsed.url
  for (let redirects = 0; redirects <= 20; redirects++) {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal })
    // Hugging Face puts the pin on the redirect to its file CDN.
    for (const name of names) {
      const value = response.headers.get(name)
      if (value !== null && !headers.has(name)) headers.set(name, value)
    }
    const location = response.headers.get('location')
    if (location !== null && [301, 302, 303, 307, 308].includes(response.status)) {
      url = new URL(location, url)
      if (!/^https:\/\/(?:[\w-]+\.)*(?:huggingface\.co|hf\.co)\//.test(url.href)) throw new Error('Hugging Face redirected the model outside its HTTPS hosts.')
      continue
    }
    if (!response.ok) throw new Error('Hugging Face returned HTTP ' + response.status + ' for the model.')
    const [commit, size, etag] = names.map(name => headers.get(name) ?? '')
    return pin(parsed, commit!, size!, etag!)
  }
  throw new Error('Hugging Face redirected the model too many times.')
}

export class CustomModels {
  models: readonly LocalModel[] = []

  constructor(private readonly file: string) {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8')) as LocalModel[]
      this.models = stored.map(model => {
        const address = parse(model.url)
        return pin(address, address.revision, String(model.bytes), model.sha256)
      })
    } catch {
      // An absent or unreadable store has no custom models.
    }
  }

  async add(address: string): Promise<void> {
    const model = await inspect(address)
    const existing = this.models.find(each => each.id === model.id)
    if (existing === undefined) this.write([...this.models, model])
    else if (existing.sha256 !== model.sha256) throw new Error('A custom model already has that filename and hash prefix.')
  }

  remove(id: string): void {
    this.write(this.models.filter(model => model.id !== id))
  }

  private write(models: readonly LocalModel[]): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const next = this.file + '.tmp'
    writeFileSync(next, JSON.stringify(models) + '\n')
    renameSync(next, this.file)
    this.models = models
  }
}
