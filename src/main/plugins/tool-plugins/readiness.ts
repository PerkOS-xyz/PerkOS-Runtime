import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { satisfies } from 'semver'
import {
  classifyToolVersion, parsePluginsLock, PREREQUISITE_RUNTIME_API, type Command, type PluginManifest, type PluginRequirementReview,
  type PluginReview, type PluginReviewAction, type PluginReviews, type PluginSeatGrant, type PrerequisiteReadiness,
  type ToolPlatform, type VerifiedPluginPin,
} from '../../../shared/plugin-api'
import { agentEnvironment } from '../../core/agent-env'
import { binaryDirs } from '../../core/cli'
import { readJson, writeJson } from '../../core/store'
import { commandAllowed } from './seat'
import { resolveDeskPlugins } from './resolver'

const exec = promisify(execFile)

interface ProbeContext {
  folder?: string
  settings?: PluginManifest['settings']
}

async function installedExecutable(executable: string, paths: string[]): Promise<string> {
  const name = process.platform === 'win32' && !executable.endsWith('.exe') ? executable + '.exe' : executable
  let inaccessible: unknown
  for (const directory of paths) {
    const candidate = join(directory, name)
    try {
      if (!(await stat(candidate)).isFile()) continue
      await access(candidate, constants.X_OK)
      return candidate
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') inaccessible = error
    }
  }
  if (inaccessible) throw inaccessible
  throw Object.assign(new Error('Executable missing from the computer’s PATH.'), { code: 'ENOENT' })
}

async function probeVersion({ executable, args }: Command, context: ProbeContext): Promise<string> {
  const { env, dispose } = agentEnvironment()
  try {
    const pathKey = process.platform === 'win32' ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path' : 'PATH'
    const hostPaths = (env[pathKey] ?? '').split(delimiter).filter(directory =>
      isAbsolute(directory) && !/node_modules[\\/]\.bin[\\/]?$/.test(directory))
    hostPaths.push(...binaryDirs())
    const legacy = context.settings !== undefined
    const command = legacy ? executable : await installedExecutable(executable, hostPaths)
    try {
      const { stdout } = await exec(command, [...args], {
        env: {
          ...env, [pathKey]: hostPaths.join(delimiter), ...context.settings?.env,
          GH_CONFIG_DIR: env.GH_CONFIG_DIR, GH_TOKEN: env.GH_TOKEN,
        },
        cwd: context.folder ?? env.GH_CONFIG_DIR,
        timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 16_384, windowsHide: true,
      })
      return stdout
    } catch (cause) {
      // A missing interpreter after a successful lookup is a failed probe.
      if (legacy) throw cause
      throw new Error('Could not run the version probe.', { cause })
    }
  } finally {
    dispose()
  }
}

function requirements(manifest: PluginManifest, platform: string): PluginRequirementReview[] {
  if (manifest.detect) {
    const { probe, installInstructions } = manifest.detect
    return [{ id: manifest.id, label: manifest.id, probe, expected: 'A version matching the release’s probe pattern', guidance: installInstructions }]
  }
  return manifest.prerequisites.map(tool => ({
    id: tool.id,
    label: tool.label,
    probe: { executable: tool.detect.executable, args: [tool.detect.versionFlag] },
    expected: `>=${tool.versions.minimum} <${tool.versions.before}`,
    guidance: tool.installInstructions[platform as ToolPlatform] ?? '',
  }))
}

interface ProjectRequirements {
  lock: string
  folder?: string
  access?: 'ask' | 'full'
  allow?: string[]
  seats: readonly (Omit<PluginSeatGrant, 'capabilities'> & {
    uses?: readonly string[]
    commands?: boolean
    native?: boolean
  })[]
}

interface Decision {
  token: string
  approved: boolean
}

type Resolution = Awaited<ReturnType<typeof resolveDeskPlugins>>[number]
type Release = Extract<Resolution, { status: 'available' }>
type Review = Exclude<PluginReview, { status: 'unavailable' }>

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function supportsUse(use: PluginManifest['use'][number], runtime: string, commands = true, native = ['claude-code', 'codex'].includes(runtime)): boolean {
  if (use.kind === 'shell') return commands
  if (!native) return false
  if (use.kind === 'mcp') return use.seats.some(seat => seat === runtime)
  return true
}

function provider(releases: Resolution[], capability: string): Release | string {
  const providers = releases.filter((release): release is Release =>
    release.status === 'available' && release.manifest.capabilities.includes(capability))
  if (providers.length === 0) return 'No verified release in the desk lock provides this capability.'
  if (providers.length > 1) return 'More than one pinned release provides this capability.'
  return providers[0]!
}

function seatSetup(project: ProjectRequirements, releases: Resolution[], plugins: PluginReview[]): PluginReviews['seats'] {
  return project.seats.flatMap(seat => (seat.uses ?? []).map(capability => {
    const source = provider(releases, capability)
    const review = typeof source === 'string' ? undefined : plugins.find(each => each.id === source.id)
    const supported = typeof source === 'string' ? [] : source.manifest.use.filter(use => supportsUse(use, seat.runtime, seat.commands, seat.native))
    const reason = typeof source === 'string' ? source
      : !project.folder ? 'Choose a working folder for this seat.'
        : !supported.length ? 'This runtime has no supported integration.'
          : !supported.some(use => use.kind === 'skills' || commandAllowed(seat.runtime, project.folder!, project.access ?? 'ask', project.allow ?? [], use.command))
            ? 'The project’s command permissions block this integration.'
            : review?.status === 'declined' ? 'Approval was declined or revoked.'
              : review?.status !== 'ready' ? review?.reason ?? 'Approval and a successful tool check are required.' : undefined
    return { seat: seat.seat, agentName: seat.agentName, capability, reason }
  }))
}

export class PluginReadiness {
  private readonly failedCalls = new Set<string>()
  private readonly results = new Map<string, PrerequisiteReadiness[]>()
  private readonly pending = new Map<string, Promise<PrerequisiteReadiness[]>>()

  constructor(
    private readonly dataDir: string,
    private readonly resolve: typeof resolveDeskPlugins = resolveDeskPlugins,
    private readonly probe: (command: Command, context: ProbeContext) => Promise<string> = probeVersion,
    private readonly platform: string = process.platform,
  ) {}

  resolveLock(lock: string) { return this.resolve(this.dataDir, lock) }

  /** Reads never launch a subprocess. An action is bound to the exact review shown. */
  async reviews(projectId: string, node: PluginReviews['node'], current: () => ProjectRequirements,
    action?: PluginReviewAction): Promise<PluginReviews> {
    const project = current()
    const releases = await this.resolve(this.dataDir, project.lock)
    const result = await this.reviewReleases(projectId, node, current, project, releases, action, true)
    const seats = seatSetup(project, releases, result.plugins)
    return seats?.length ? { ...result, seats } : result
  }

  async seatProviders(project: ProjectRequirements, seat: string, runtime: string, commands: boolean, native: boolean) {
    const requests = project.seats.find(each => each.seat === seat)?.uses ?? []
    if (!requests.length) return []
    const releases = await this.resolve(this.dataDir, project.lock)
    return requests.map(capability => {
      const release = provider(releases, capability)
      const reason = typeof release === 'string' ? release
        : !release.manifest.use.some(use => supportsUse(use, runtime, commands, native)) ? 'This runtime has no supported integration.' : undefined
      if (typeof release === 'string' || reason) throw new Error(`${seat} · ${capability}. ${reason}`)
      return { capability, release }
    })
  }

  private async reviewReleases(projectId: string, node: PluginReviews['node'], current: () => ProjectRequirements,
    project: ProjectRequirements, releases: Resolution[], action: PluginReviewAction | undefined, manual?: boolean): Promise<PluginReviews> {
    const checkCurrent = () => {
      if (hash(current()) !== hash(project)) throw new Error('The desk lock or seats changed. Review the plugins again.')
    }
    checkCurrent()
    const review = (release: Resolution): PluginReview => release.status === 'unavailable' ? release
      : this.review(projectId, node.id, project, release)
    if (action) {
      const release = releases.find(each => each.id === action.id)
      if (!release) throw new Error('The plugin pin changed. Review the plugins again.')
      const shown = review(release)
      if (action.kind === 'recheck' && action.token === undefined) {
        return { node, plugins: releases.map(review) }
      }
      if (release.status !== 'available' || shown.status === 'unavailable' || shown.token !== action.token) {
        throw new Error('The plugin review changed. Review the plugins again.')
      }
      if (shown.reason) throw new Error(shown.reason)
      if (action.kind !== 'recheck') {
        const revoking = action.kind === 'decline' && (shown.status === 'approved' || shown.status === 'ready')
        const approving = action.kind === 'approve' && shown.status === 'declined'
        if (shown.status !== 'review' && !revoking && !approving) throw new Error('A decision has already been recorded for this review.')
        this.invalidate(shown.token)
        const approved = action.kind === 'approve'
        writeJson(this.decisionFile(projectId, node.id, shown.id), {
          projectId, nodeId: node.id, id: shown.id, version: shown.version, sha256: shown.sha256,
          grants: shown.grants, token: shown.token, approved,
        })
      }
      const decision = this.decision(projectId, node.id, shown)
      if (decision?.approved) {
        if (manual) this.failedCalls.delete(shown.token)
        this.results.delete(shown.token)
        const pending = this.pending.get(shown.token) ?? this.detect(node.id, release.manifest, shown.requirements, project.folder)
        this.pending.set(shown.token, pending)
        try {
          const results = await pending
          checkCurrent()
          if (this.pending.get(shown.token) === pending && this.decision(projectId, node.id, shown)?.approved) {
            this.results.set(shown.token, results)
          }
        } finally {
          if (this.pending.get(shown.token) === pending) this.pending.delete(shown.token)
        }
      }
    }
    return { node, plugins: releases.map(review) }
  }

  /** Adapters must acquire fresh readiness before activation and before a plugin call. */
  async requireReady(projectId: string, node: PluginReviews['node'], current: () => ProjectRequirements,
    pin: VerifiedPluginPin & { id: string }, seat: string, agentId: string, capability: string) {
    const project = current()
    const blocked = (notice?: string) => new Error(
      `${pin.id} is unavailable for ${seat} on ${node.name}. ${notice ? notice + ' ' : ''}Review its tool requirements on the project board.`)
    const { source, plugins: pins } = parsePluginsLock(project.lock)
    const pinned = pins[pin.id]
    if (!pinned || typeof pinned === 'string' || pinned.sha256 !== pin.sha256 || pinned.version !== pin.version) {
      throw blocked('Check the exact plugin version and digest in the desk lock.')
    }
    const [release] = await this.resolve(this.dataDir, JSON.stringify({ source, plugins: { [pin.id]: pinned } }))
    if (!release || release.status === 'unavailable') throw blocked(release?.reason)
    if (release.id !== pin.id || release.sha256 !== pin.sha256 || release.version !== pin.version) throw blocked()
    const sameProject = () => {
      const latest = current()
      if (hash(project) !== hash(latest)) throw blocked('The project configuration changed.')
      return latest
    }
    sameProject()
    const reviewed = this.review(projectId, node.id, project, release)
    if ((reviewed.status !== 'approved' && reviewed.status !== 'ready') ||
      !reviewed.grants.some(grant => grant.seat === seat && grant.agentId === agentId && grant.capabilities.includes(capability))) {
      throw blocked(reviewed.reason)
    }
    if (this.failedCalls.has(reviewed.token)) throw blocked('A plugin command failed. Recheck its tool requirements before retrying.')
    const { plugins } = await this.reviewReleases(projectId, node, sameProject, project, [release],
      { kind: 'recheck', id: pin.id, token: reviewed.token })
    const checked = plugins[0]
    if (this.failedCalls.has(reviewed.token)) throw blocked('A plugin command failed. Recheck its tool requirements before retrying.')
    if (checked?.status !== 'ready') {
      const notice = checked && checked.status !== 'unavailable' ? checked.requirements
        .filter(check => check.readiness?.status !== 'ready').map(check => {
          const state = check.readiness
          const reason = state && 'reason' in state ? state.reason : ''
          const detected = state && 'detectedVersion' in state ? ` Detected ${state.detectedVersion}.` : ''
          return `${check.label} (${state?.status ?? 'unchecked'}). Expected ${check.expected}.${detected} ${reason} ${check.guidance}`.trim()
        }).join(' ') : undefined
      throw blocked(notice)
    }
    return { release, token: checked.token }
  }

  invalidate(token: string): void {
    this.results.delete(token)
    this.pending.delete(token)
    this.failedCalls.delete(token)
  }

  executionFailed(token: string): void {
    this.invalidate(token)
    this.failedCalls.add(token)
  }

  private decisionFile(project: string, node: string, plugin: string): string {
    return join(this.dataDir, 'plugin-consent', hash([project, node, plugin]) + '.json')
  }

  private decision(project: string, node: string, review: Review): Decision | undefined {
    const value = readJson(this.decisionFile(project, node, review.id), undefined) as Partial<Decision> | undefined
    return value?.token === review.token && typeof value.approved === 'boolean' ? { token: value.token, approved: value.approved } : undefined
  }

  private review(projectId: string, node: string, project: ProjectRequirements, release: Release): Review {
    const { manifest, id, version, sha256 } = release
    const grants = project.seats.flatMap(({ uses, commands, native, ...seat }) => {
      const capabilities = uses === undefined ? manifest.capabilities : manifest.capabilities.filter(capability => uses.includes(capability))
      const supported = manifest.use.some(use => uses === undefined
        ? use.kind !== 'mcp' || use.seats.some(runtime => runtime === seat.runtime)
        : supportsUse(use, seat.runtime, commands, native))
      return supported && capabilities.length ? [{ ...seat, capabilities }] : []
    })
    const policy = project.seats.some(seat => seat.uses !== undefined) ? [project.access, project.allow] : []
    const token = hash([projectId, node, id, version, sha256, project.folder, manifest.settings, grants.map(({ seat, agentId, runtime, capabilities }) =>
      [seat, agentId, runtime, capabilities]), ...policy])
    const checks = requirements(manifest, this.platform)
    const review: Review = { id, version, sha256, token, status: 'review', requirements: checks,
      license: manifest.license, capabilities: manifest.capabilities, settings: manifest.settings, grants,
      ...(manifest.detect && project.folder ? { probeFolder: project.folder } : {}) }
    const supportedApi = manifest.prerequisites ? PREREQUISITE_RUNTIME_API : '0.1.0'
    if (manifest.license.policy === 'not-allowed') review.reason = 'The license policy prohibits using this plugin.'
    else if (!satisfies(supportedApi, manifest.runtimeApi)) {
      review.reason = `Unsupported Runtime API. Expected ${manifest.runtimeApi}, available ${supportedApi}. Update Runtime or use a compatible plugin release.`
    } else if (!grants.length) review.reason = 'No eligible seat on this computer requests this plugin.'
    if (review.reason) return { ...review, status: 'blocked' }

    const decision = this.decision(projectId, node, review)
    if (!decision) return review
    if (!decision.approved) return { ...review, status: 'declined' }
    const results = this.results.get(token)
    return {
      ...review,
      status: results?.every(result => result.status === 'ready') ? 'ready' : 'approved',
      requirements: checks.map((check, index) => ({ ...check, readiness: results?.[index] })),
    }
  }

  private detect(node: string, manifest: PluginManifest, checks: PluginRequirementReview[], folder?: string): Promise<PrerequisiteReadiness[]> {
    const context = manifest.detect ? { folder, settings: manifest.settings } : {}
    return Promise.all(checks.map(async (check, index): Promise<PrerequisiteReadiness> => {
      const scope = { requirementId: check.id, executionNodeId: node }
      if (!check.guidance) return { ...scope, status: 'unsupported', reason: 'This release has no installation guidance for this platform.' }
      try {
        const stdout = await this.probe(check.probe, context)
        if (manifest.detect) {
          const version = new RegExp(manifest.detect.versionPattern).exec(stdout)?.[1]
          return version?.trim() ? { ...scope, status: 'ready', detectedVersion: version }
            : { ...scope, status: 'unavailable', reason: 'The probe did not report a version matching the release’s pattern.' }
        }
        const tool = manifest.prerequisites[index]!
        const firstLine = stdout.split(/\r?\n/, 1)[0]!
        const prefix = tool.detect.stdoutPrefix ?? ''
        if (!firstLine.startsWith(prefix)) return { ...scope, status: 'unavailable', reason: 'The probe output did not start with the declared prefix.' }
        return { ...scope, ...classifyToolVersion(tool, firstLine.slice(prefix.length).trim()) }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...scope, status: 'missing' }
        return { ...scope, status: 'unavailable', reason: 'The version probe failed, timed out, or exceeded its output limit.' }
      }
    }))
  }
}
