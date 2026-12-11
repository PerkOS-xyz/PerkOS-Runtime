import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { Agent, request } from 'node:https'
import { join } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import { type Context, Service } from '@deepseek-ai/cordis'
import { WebSocket } from 'ws'
import type { KernelAdmissionView, KernelExecutionView, KernelRunView } from '../../shared/kernel-execution'
import { field } from './json'
import { readJson, writeJson } from './store'

declare module '@deepseek-ai/cordis' {
  interface Context { kernelExecution: KernelExecution }
}

const version = 'perkos.execution/v1alpha1'
const maxFrame = 256 * 1024
const states = ['queued', 'running', 'waiting', 'cancelling', 'reconciling', 'interrupted', 'succeeded', 'failed', 'cancelled'] as const
const terminal: ReadonlySet<KernelRunView['state']> = new Set(['succeeded', 'failed', 'cancelled', 'interrupted'])
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value)
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const cursor = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 512
const digest = (parts: readonly unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

interface Target {
  scope: { organizationId: string; projectId: string }
  authority: { authorityId: string; authorityEpoch: number }
}
interface Profile extends Target {
  runtimeProjectId: string; runtimeOrgId: string; principalId: string; configurationRef: string
  origin: string; certificate: string; token: string; fingerprint: string
}
interface Run extends KernelRunView {
  cursor: string | null
  streamId?: string
  sequence?: string
}
interface Journal {
  admissions: Record<string, KernelAdmissionView>
  runs: Record<string, Run>
}

function profileAt(file: string): Profile | undefined {
  const value = readJson(file, null)
  if (value === null) return
  const record = value as Record<string, unknown>
  const { runtimeProjectId, runtimeOrgId, principalId, configurationRef, certificate, token } = record
  const scope = { organizationId: field(record.scope, 'organizationId'), projectId: field(record.scope, 'projectId') }
  const authority = { authorityId: field(record.authority, 'authorityId'), authorityEpoch: field(record.authority, 'authorityEpoch') }
  if (!id(runtimeProjectId) || !id(runtimeOrgId) || !id(principalId) || !id(configurationRef)
    || !id(scope.organizationId) || !id(scope.projectId) || !id(authority.authorityId) || !revision(authority.authorityEpoch)
    || typeof certificate !== 'string' || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)
    || typeof record.origin !== 'string') throw new Error('The local Kernel binding is invalid.')
  const origin = new URL(record.origin)
  if (origin.protocol !== 'https:' || !['127.0.0.1', '[::1]'].includes(origin.hostname) || origin.pathname !== '/'
    || origin.username || origin.password || origin.search || origin.hash) throw new Error('The local Kernel origin is invalid.')
  return { runtimeProjectId, runtimeOrgId, principalId, configurationRef, origin: origin.origin, certificate, token,
    fingerprint: new X509Certificate(certificate).fingerprint256,
    scope: { organizationId: scope.organizationId, projectId: scope.projectId },
    authority: { authorityId: authority.authorityId, authorityEpoch: authority.authorityEpoch } }
}

function matchesTarget(value: unknown, profile: Profile): boolean {
  const scope = field(value, 'scope')
  const authority = field(value, 'authority')
  return field(scope, 'organizationId') === profile.scope.organizationId && field(scope, 'projectId') === profile.scope.projectId
    && field(authority, 'authorityId') === profile.authority.authorityId && field(authority, 'authorityEpoch') === profile.authority.authorityEpoch
}

function tls(profile: Profile) {
  return {
    ca: profile.certificate,
    minVersion: 'TLSv1.3' as const,
    checkServerIdentity: (host: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
      checkServerIdentity(host, certificate) ?? (certificate.fingerprint256 === profile.fingerprint ? undefined
        : new Error('Kernel certificate does not match its binding.')),
  }
}

function post(profile: Profile, body: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const outgoing = request(new URL('/v1alpha1/runs.start', profile.origin), {
      ...tls(profile), method: 'POST', signal: AbortSignal.timeout(8_000),
      headers: { authorization: 'Bearer ' + profile.token, 'content-type': 'application/json' },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error('Kernel did not return an admission receipt.'))
        return
      }
      void (async () => {
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          size += bytes.length
          if (size > maxFrame) throw new Error('Kernel reply exceeded the limit.')
          chunks.push(bytes)
        }
        return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown
      })().then(resolve, reject)
    })
    outgoing.once('error', reject)
    outgoing.end(JSON.stringify(body))
  })
}

export class KernelExecution extends Service {
  static readonly inject = ['projects']
  private readonly profile: Profile | undefined
  private readonly file: string
  private readonly active = new Map<string, { socket?: WebSocket; retry?: ReturnType<typeof setTimeout> }>()
  private readonly starts = new Map<string, Promise<KernelAdmissionView>>()
  private journal: Journal
  private stopped = false

  constructor(ctx: Context, { dataDir }: { dataDir: string }) {
    super(ctx, 'kernelExecution')
    try { this.profile = profileAt(join(dataDir, 'kernel-execution.json')) }
    catch { this.profile = undefined }
    const profile = this.profile
    const binding = profile && digest([profile.runtimeProjectId, profile.runtimeOrgId, profile.scope, profile.authority,
      profile.principalId, profile.configurationRef, profile.origin, profile.fingerprint])
    this.file = join(dataDir, 'kernel-executions', (binding ?? 'disabled') + '.json')
    const empty = { admissions: {}, runs: {} }
    try {
      const saved = readJson(this.file, empty) as Journal
      if (!saved?.admissions || !saved.runs) throw new Error('Invalid Kernel journal')
      this.journal = saved
    } catch {
      // Preserve unreadable admission records for recovery and avoid issuing new requests.
      this.profile = undefined
      this.journal = empty
    }
    ctx.effect(() => () => {
      this.stopped = true
      for (const { socket, retry } of this.active.values()) {
        clearTimeout(retry)
        socket?.terminate()
      }
    })
    if (profile && this.enabled(profile.runtimeProjectId)) {
      for (const run of Object.values(this.journal.runs)) if (!terminal.has(run.state) && run.problem !== 'access' && run.problem !== 'cursor') this.watch(profile, run.runId)
    }
  }

  private enabled(projectId: string): Profile | undefined {
    const profile = this.profile
    return profile?.runtimeProjectId === projectId && this.ctx.projects.projectMadeHere(projectId)
      && this.ctx.projects.project(projectId)?.orgId === profile.runtimeOrgId ? profile : undefined
  }

  private require(projectId: string): Profile {
    const profile = this.enabled(projectId)
    if (!profile) throw new Error('Set up a local Kernel binding for this project.')
    return profile
  }

  private save(journal: Journal): void {
    writeJson(this.file, journal)
    this.journal = journal
  }

  view(projectId: string): KernelExecutionView {
    if (!this.enabled(projectId)) return { available: false, admissions: [], runs: [] }
    const runs = Object.values(this.journal.runs).map(({ runId, attemptId, state, problem }) => ({ runId, attemptId, state, problem }))
    return { available: true, runs, admissions: Object.values(this.journal.admissions) }
  }

  start(projectId: string, taskId: string, taskRevision: number): Promise<KernelAdmissionView> {
    const profile = this.require(projectId)
    if (!id(taskId) || !revision(taskRevision)) throw new Error('Enter a Kernel task ID and its current revision.')
    const key = digest([profile.scope, profile.authority, profile.principalId, profile.configurationRef, taskId, taskRevision])
    const running = this.starts.get(key)
    if (running) return running
    const before = this.journal.admissions[key] ?? { taskId, taskRevision, state: 'pending' }
    if (before.state !== 'pending') return Promise.resolve(before)
    this.save({ ...this.journal, admissions: { ...this.journal.admissions, [key]: before } })
    const result = this.admit(profile, key, before).finally(() => { this.starts.delete(key) })
    this.starts.set(key, result)
    return result
  }

  private async admit(profile: Profile, key: string, before: KernelAdmissionView): Promise<KernelAdmissionView> {
    const requestId = randomUUID()
    let response: unknown
    try {
      response = await post(profile, { apiVersion: version, requestId, clientRequestId: key, command: 'runs.start',
        scope: profile.scope, authority: profile.authority, params: { taskId: before.taskId, expectedTaskRevision: before.taskRevision,
          configurationRef: profile.configurationRef, inputRefs: [], retryOfRunId: null, retryPolicy: { mode: 'manual', maxAttempts: 1 } } })
    } catch { return before }
    const receipt = field(response, 'receipt')
    if (field(response, 'apiVersion') !== version || field(response, 'requestId') !== requestId || !matchesTarget(receipt, profile)
      || field(receipt, 'kind') !== 'ExecutionCommandReceipt' || field(receipt, 'command') !== 'runs.start'
      || field(receipt, 'clientRequestId') !== key || field(receipt, 'actorPrincipalId') !== profile.principalId) return before
    const status = field(receipt, 'status')
    let settled: KernelAdmissionView
    let run: Run | undefined
    if (status === 'rejected') settled = { ...before, state: 'rejected' }
    else {
      const resources = field(receipt, 'resources')
      const after = field(receipt, 'eventCursor')
      if (status !== 'committed' || !Array.isArray(resources) || !cursor(after)
        || !resources.some(item => field(item, 'kind') === 'Task' && field(item, 'id') === before.taskId)) return before
      const runId = field(resources.find(item => field(item, 'kind') === 'Run'), 'id')
      const attemptId = field(resources.find(item => field(item, 'kind') === 'Attempt'), 'id')
      if (!id(runId) || !id(attemptId)) return before
      settled = { ...before, state: 'committed', runId }
      run = Object.hasOwn(this.journal.runs, runId) ? this.journal.runs[runId]! : { runId, attemptId, state: 'queued', cursor: after }
    }
    this.save({ admissions: { ...this.journal.admissions, [key]: settled },
      runs: run === undefined ? this.journal.runs : { ...this.journal.runs, [run.runId]: run } })
    if (run) this.watch(profile, run.runId)
    return settled
  }

  follow(projectId: string, runId: string, replay = false): void {
    const profile = this.require(projectId)
    if (!id(runId)) throw new Error('Enter a Kernel run ID.')
    const current = Object.hasOwn(this.journal.runs, runId) ? this.journal.runs[runId]! : { runId, cursor: null }
    const next = replay && current.problem === 'cursor' ? { runId, cursor: null } : { ...current, problem: undefined }
    this.save({ ...this.journal, runs: { ...this.journal.runs, [runId]: next } })
    this.watch(profile, runId)
  }

  private updateRun(run: Run): void {
    this.save({ ...this.journal, runs: { ...this.journal.runs, [run.runId]: run } })
  }

  private watch(profile: Profile, runId: string): void {
    if (this.stopped || this.active.has(runId) || terminal.has(this.journal.runs[runId]?.state)) return
    const run = this.journal.runs[runId]!
    const endpoint = new URL('/v1alpha1/events', profile.origin)
    endpoint.protocol = 'wss:'
    const socket = new WebSocket(endpoint, { agent: new Agent(tls(profile)), maxPayload: maxFrame, handshakeTimeout: 8_000 })
    this.active.set(runId, { socket })
    const subscriptionTimeout = setTimeout(() => socket.terminate(), 8_000).unref()
    const requestId = randomUUID()
    let streamId: string | undefined
    socket.on('open', () => socket.send(JSON.stringify({ apiVersion: version, type: 'subscribe', requestId,
      scope: profile.scope, authority: profile.authority, token: profile.token, afterCursor: run.cursor })))
    socket.on('error', () => socket.terminate())
    socket.on('message', (data, binary) => {
      try {
        if (!this.enabled(profile.runtimeProjectId)) { socket.close(); return }
        if (binary) throw new Error('Invalid Kernel frame')
        const message: unknown = JSON.parse(data.toString())
        const code = field(field(message, 'error'), 'code')
        const type = field(message, 'type')
        const current = this.journal.runs[runId]!
        if (field(message, 'kind') === 'ExecutionProtocolError' && field(message, 'requestId') === requestId) {
          const problem = code === 'CURSOR_EXPIRED' || code === 'AUTHORITY_EPOCH_STALE' ? 'cursor'
            : code === 'UNAUTHENTICATED' || code === 'FORBIDDEN' ? 'access' : 'connection'
          this.updateRun({ ...current, problem })
          socket.close()
          return
        }
        if (streamId === undefined && type === 'subscribed' && field(message, 'apiVersion') === version
          && field(message, 'requestId') === requestId && field(message, 'cursor') === run.cursor) {
          const value = field(message, 'streamId')
          if (!id(value) || (current.streamId !== undefined && current.streamId !== value)) throw new Error('Unexpected Kernel stream')
          streamId = value
          clearTimeout(subscriptionTimeout)
          if (current.problem) this.updateRun({ ...current, problem: undefined })
          return
        }
        const event = field(message, 'event')
        const after = field(event, 'cursor')
        const sequence = field(event, 'sequence')
        if (type !== 'event' || streamId === undefined || field(event, 'streamId') !== streamId || !matchesTarget(event, profile)
          || field(event, 'apiVersion') !== version || !cursor(after) || typeof sequence !== 'string' || !/^\d{1,32}$/.test(sequence)) throw new Error('Invalid Kernel event')
        if (current.sequence !== undefined && BigInt(sequence) <= BigInt(current.sequence)) return
        const eventType = field(event, 'type')
        const state = field(field(event, 'payload'), 'state') as KernelRunView['state']
        const attemptId = field(event, 'attemptId')
        const relevant = field(event, 'runId') === runId && (eventType === 'run.created' || eventType === 'run.state_changed') && state !== undefined && states.includes(state)
        const next = { ...current, cursor: after, streamId, sequence, problem: undefined,
          ...(relevant ? { state, ...(id(attemptId) ? { attemptId } : {}) } : {}) }
        this.updateRun(next)
        if (terminal.has(next.state)) socket.close()
      } catch {
        try { this.updateRun({ ...this.journal.runs[runId]!, problem: 'cursor' }) }
        catch { /* Leave the last durable cursor available after a storage failure. */ }
        socket.terminate()
      }
    })
    socket.on('close', () => {
      clearTimeout(subscriptionTimeout)
      this.active.delete(runId)
      const current = this.journal.runs[runId]
      if (this.stopped || !this.enabled(profile.runtimeProjectId) || !current || terminal.has(current.state) || current.problem === 'access' || current.problem === 'cursor') return
      try { this.updateRun({ ...current, problem: 'connection' }) } catch { return }
      const retry = setTimeout(() => {
        this.active.delete(runId)
        if (this.enabled(profile.runtimeProjectId)) this.watch(profile, runId)
      }, 2_000).unref()
      this.active.set(runId, { retry })
    })
  }
}
