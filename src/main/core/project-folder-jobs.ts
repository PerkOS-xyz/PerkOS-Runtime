import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readlinkSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ProjectFolderJob, ProjectFolderPreview, ProjectFolderProposal } from '../../shared/contract'
import { cloneProjectFolder, FolderCloneError } from './project-folder-clone'
import { inspectDestination, volumeSpace } from './project-folder-preview'
import { readJson, writeJson } from './store'

type Identity = { dev: string; ino: string }
type Staging = { path: string; identity: Identity }
type SavedJob = { job: ProjectFolderJob; staging?: Staging }
type Active = { job: ProjectFolderJob; controller: AbortController }
type Confirm = Extract<ProjectFolderPreview, { status: 'confirm' }>
type Consent = { token: string; proposal: ProjectFolderProposal; folder?: string }

const interrupted = Symbol('interrupted')
const interruptedMessage = 'Folder setup was interrupted. Preview the destination again to resume.'
const busy = (job: ProjectFolderJob) => ['checking', 'cloning', 'verifying'].includes(job.state)
const identity = (path: string): Identity => {
  const { dev, ino } = lstatSync(path, { bigint: true })
  return { dev: String(dev), ino: String(ino) }
}
const sameEntry = (path: string, expected: Identity) => {
  try { return isDeepStrictEqual(identity(path), expected) }
  catch { /* Silent: an entry that cannot be inspected cannot be treated as ours. */ return false }
}
const changed = 'The folder or repository changed. Preview it again.'
const occupied = 'The destination is occupied. Choose another folder or preview the existing checkout again.'

function diskExhausted(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOSPC' || code === 'EDQUOT' || error instanceof FolderCloneError && error.reason === 'space'
}

function freeSpaceMessage(volume: string): string {
  let available = ''
  try { available = ' (' + formatBytes(volumeSpace(volume, 'destination', 0).availableBytes) + ' available)' }
  catch { /* Silent: the volume could have been unmounted. */ }
  return `Free space on ${volume}${available} and try again.`
}

/** Populate an exclusively created destination. Git metadata goes in last, so an incomplete checkout cannot be attached. */
function publish(staged: string, destination: string): void {
  const created: (Staging & { directory: boolean })[] = []
  const record = (path: string, directory: boolean) => created.push({ path, identity: identity(path), directory })
  function install(source: string, target: string): void {
    const stat = lstatSync(source)
    if (stat.isDirectory()) {
      mkdirSync(target, { mode: stat.mode & 0o777 })
      record(target, true)
      const names = readdirSync(source)
      const last = basename(source) === '.git' ? 'HEAD' : '.git'
      for (const name of names.filter(name => name !== last)) install(join(source, name), join(target, name))
      if (names.includes(last)) install(join(source, last), join(target, last))
    } else {
      if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target)
      else linkSync(source, target)
      record(target, false)
    }
  }
  try { install(staged, destination) }
  catch (error) {
    for (const entry of created.reverse()) {
      if (!sameEntry(entry.path, entry.identity)) continue
      try {
        if (entry.directory) rmdirSync(entry.path)
        else unlinkSync(entry.path)
      } catch { /* Silent: preserve occupied directories and entries we cannot safely remove. */ }
    }
    throw error
  }
}

interface ProjectFolderHost {
  preview(id: string, destination?: string): Promise<ProjectFolderPreview>
  verify(folder: string, proposal: ProjectFolderProposal): Promise<boolean>
  current(proposal: ProjectFolderProposal, folder: string | undefined): boolean
  save(id: string, folder: string): void
  computer(): string
}

export class ProjectFolderJobs {
  private readonly active = new Map<string, Active>()
  private readonly destinations = new Set<string>()
  private readonly consents = new Map<string, Consent>()
  private readonly saved = new Map<string, SavedJob>()

  constructor(private readonly dataDir: string, private readonly host: ProjectFolderHost,
    private readonly clone = cloneProjectFolder) {}

  offer(preview: Confirm, caller: string, folder: string | undefined): Confirm {
    const key = JSON.stringify([preview.proposal.projectId, caller])
    const prior = this.consents.get(key)
    const consent = prior?.folder === folder && isDeepStrictEqual(prior?.proposal, preview.proposal) && prior
      ? prior : { token: randomUUID(), proposal: preview.proposal, folder }
    this.consents.set(key, consent)
    return { ...preview, consent: consent.token }
  }

  /** @returns where a folder setup with this consent would put the project, or undefined when the consent is unknown. */
  destination(id: string, token: string, caller: string): string | undefined {
    const consent = this.consents.get(JSON.stringify([id, caller]))
    return consent?.token === token ? consent.proposal.destination : undefined
  }

  status(id: string): ProjectFolderJob | undefined {
    const active = this.active.get(id)
    return active === undefined ? this.load(id)?.job : { ...active.job }
  }

  cancel(id: string, jobId: string): void {
    const active = this.active.get(id)
    if (active?.job.id === jobId) active.controller.abort()
  }

  stop(): void {
    for (const { controller } of this.active.values()) controller.abort(interrupted)
  }

  start(id: string, token: string, caller: string, settled?: (job: ProjectFolderJob) => void,
    progress?: (job: ProjectFolderJob) => void): ProjectFolderJob {
    const key = JSON.stringify([id, caller])
    const consent = this.consents.get(key)
    if (consent?.token !== token) throw new Error('Preview the target folder again before confirming.')
    const { proposal, folder } = consent
    if (!this.host.current(proposal, folder)) throw new Error(changed)
    const destinationKey = proposal.destination.normalize('NFC').toLowerCase()
    if (this.active.has(id) || this.destinations.has(destinationKey)) throw new Error('A folder setup is already running for this project or destination.')
    this.load(id)
    const job: ProjectFolderJob = { id: randomUUID(), destination: proposal.destination, state: 'checking' }
    const controller = new AbortController()
    try { this.store(id, { job: { ...job } }) }
    catch (error) {
      if (diskExhausted(error)) throw new Error(freeSpaceMessage(this.dataDir))
      throw error
    }
    this.consents.delete(key)
    this.active.set(id, { job, controller })
    this.destinations.add(destinationKey)
    void this.run(consent, job, controller.signal, () => progress?.({ ...job })).finally(() => {
      this.active.delete(id)
      this.destinations.delete(destinationKey)
    }).then(() => settled?.({ ...job }))
    return { ...job }
  }

  private file(id: string): string { return join(this.dataDir, 'project-folder-jobs', id + '.json') }

  private load(id: string): SavedJob | undefined {
    if (!/^[\w-]{1,64}$/.test(id)) throw new Error('Invalid project id.')
    const known = this.saved.get(id)
    if (known !== undefined) return known
    const record = readJson(this.file(id), undefined) as SavedJob | undefined
    if (record === undefined) return undefined
    if (busy(record.job)) {
      const { job, staging } = record
      const cleanup = this.clean(job, staging)
      this.store(id, { job: { ...job, state: 'interrupted',
        error: interruptedMessage + cleanup } })
    } else this.saved.set(id, record)
    return this.saved.get(id)
  }

  private store(id: string, record: SavedJob): void {
    writeJson(this.file(id), record)
    this.saved.set(id, record)
  }

  private clean(job: ProjectFolderJob, staging?: Staging): string {
    if (staging === undefined || staging.path !== join(dirname(staging.path), '.perkos-clone-' + job.id)) return ''
    try {
      const parent = inspectDestination(dirname(job.destination), homedir())
      if (parent?.exists && dirname(staging.path) === parent.directory && sameEntry(staging.path, staging.identity)) {
        rmSync(staging.path, { recursive: true, force: true })
      }
      return ''
    } catch {
      // Silent: keep the error actionable without passing through raw filesystem or Git output.
      return ' Temporary files could not be removed.'
    }
  }

  private async run({ proposal, folder }: Consent, job: ProjectFolderJob, signal: AbortSignal, progress: () => void): Promise<void> {
    const { projectId: id, destination } = proposal
    let staging: Staging | undefined
    let volume = dirname(destination)
    let writesJobState = false
    const requireCurrent = () => {
      signal.throwIfAborted()
      if (!this.host.current(proposal, folder)) throw new Error(changed)
    }
    const requirePreview = async () => {
      const preview = await this.host.preview(id, destination)
      requireCurrent()
      if (preview.status === 'blocked' && preview.reason === 'space') {
        throw new Error(preview.volumes.map(({ path, availableBytes, requiredBytes }) =>
          `Free space on ${path} (${formatBytes(availableBytes)} available, ${formatBytes(requiredBytes)} needed).`).join(' '))
      }
      if (preview.status !== 'confirm' || !isDeepStrictEqual(preview.proposal, proposal)) throw new Error(occupied)
      return preview
    }
    try {
      const preview = await requirePreview()
      if (proposal.action === 'clone') {
        const parent = dirname(destination)
        const missing: string[] = []
        let next = parent
        let found = inspectDestination(next, homedir())
        while (found !== undefined && !found.exists) {
          missing.unshift(basename(next))
          next = dirname(next)
          found = inspectDestination(next, homedir())
        }
        if (!found?.exists) throw new Error(occupied)
        volume = found.directory
        for (const name of missing) {
          volume = join(volume, name)
          mkdirSync(volume)
        }
        const canonical = inspectDestination(parent, homedir())
        if (!canonical?.exists || canonical.directory !== volume || realpathSync(volume) !== volume) throw new Error(occupied)
        const path = join(volume, '.perkos-clone-' + job.id)
        mkdirSync(path, { mode: 0o700 })
        staging = { path, identity: identity(path) }
        writesJobState = true
        this.store(id, { job: { ...job }, staging })
        writesJobState = false
        job.state = 'cloning'
        progress()
        await this.clone(proposal, path, signal, (phase, percent) => {
          Object.assign(job, { phase, percent })
          if (!signal.aborted) progress()
        })
        requireCurrent()
        job.state = 'verifying'
        delete job.phase
        delete job.percent
        progress()
        const checkout = join(path, 'checkout')
        const checked = identity(checkout)
        if (!await this.host.verify(checkout, proposal)) throw new Error('The cloned checkout could not be verified.')
        await requirePreview()
        const vacant = inspectDestination(destination, homedir())
        if (!sameEntry(path, staging.identity) || !sameEntry(checkout, checked) || vacant?.exists !== false || vacant.directory !== volume) {
          throw new Error(occupied)
        }
        publish(checkout, join(volume, basename(destination)))
      } else {
        job.state = 'verifying'
        progress()
        volume = preview.volumes?.[0]?.path ?? volume
      }
      const before = identity(destination)
      if (!await this.host.verify(destination, proposal)) throw new Error('The destination checkout could not be verified.')
      requireCurrent()
      if (!sameEntry(destination, before) || !inspectDestination(destination, homedir())?.exists) throw new Error(occupied)
      writesJobState = true
      this.host.save(id, destination)
      job.state = 'ready'
    } catch (error) {
      if (signal.aborted) {
        job.state = signal.reason === interrupted ? 'interrupted' : 'canceled'
        if (job.state === 'interrupted') job.error = interruptedMessage
      } else {
        job.state = 'failed'
        if (diskExhausted(error)) job.error = freeSpaceMessage(writesJobState ? this.dataDir : volume)
        else if (error instanceof FolderCloneError) {
          job.error = error.reason === 'sign-in'
            ? `Sign in to GitHub on ${this.host.computer()} with access to this repository (for example, run gh auth login there), then try again.`
            : 'GitHub could not complete the clone. Check the connection and repository, then try again.'
        } else if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') job.error = occupied
        else job.error = error instanceof Error && !('code' in error) ? error.message : 'Folder setup failed. Check the destination and try again.'
      }
    } finally {
      delete job.phase
      delete job.percent
      const cleanup = this.clean(job, staging)
      if (cleanup) job.error = (job.error ?? '') + cleanup
      try { this.store(id, { job: { ...job } }) }
      catch {
        // Silent: the disk may still be full. Keep the result available in this process.
        this.saved.set(id, { job: { ...job } })
      }
    }
  }
}

export function formatBytes(bytes: number): string {
  return (bytes / 1024 ** 3).toFixed(1) + ' GiB'
}
