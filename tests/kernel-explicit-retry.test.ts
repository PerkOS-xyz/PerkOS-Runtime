import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { KernelExecution } from '../src/main/core/kernel-execution'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { writeJson } from '../src/main/core/store'
import type { KernelAdmissionView } from '../src/shared/kernel-execution'
import { sharedData } from './shared-data'

const kernelModule = process.env.PERKOS_TEST_KERNEL_MODULE
const version = 'perkos.execution/v1alpha1'
const actor = { principalId: 'retry_operator', sessionRef: 'retry_session' }
const target = { scope: { organizationId: 'retry_org', projectId: 'retry_project' },
  authority: { authorityId: 'retry_kernel', authorityEpoch: 1 } }
const host = { pickFolder: async () => undefined, openExternal: async () => undefined }

function testCertificate(directory: string) {
  const config = join(directory, 'tls.conf')
  const certificate = join(directory, 'tls.crt')
  const key = join(directory, 'tls.key')
  writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Test Kernel\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n')
  execFileSync('openssl', ['req', '-new', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-keyout', key, '-out', certificate, '-config', config], { stdio: 'ignore' })
  return { cert: readFileSync(certificate, 'utf8'), key: readFileSync(key, 'utf8') }
}

type AdmissionRequest = { clientRequestId: string; params: { taskId: string; expectedTaskRevision: number; retryOfRunId: string | null } }
type ReplyFault = 'drop' | 'digest'

// Fault the HTTP reply after Kernel commits while forwarding its real WebSocket stream.
async function relayKernel(origin: string, tls: ReturnType<typeof testCertificate>) {
  let fault: ReplyFault | undefined
  const admissions: AdmissionRequest[] = []
  const subscriptions = new WebSocketServer({ noServer: true })
  const server = createServer(tls, (incoming, reply) => {
    const chunks: Buffer[] = []
    if (incoming.url === '/v1alpha1/runs.start') {
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
      incoming.on('end', () => admissions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as AdmissionRequest))
    }
    const upstream = request(origin + incoming.url, { ca: tls.cert, method: 'POST', headers: incoming.headers }, response => {
      const behavior = fault
      fault = undefined
      if (behavior === 'drop') {
        response.once('end', () => reply.destroy())
        response.resume()
      } else if (behavior === 'digest') {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { receipt: { payloadDigest: string } }
          envelope.receipt.payloadDigest = 'sha256:' + '0'.repeat(64)
          reply.writeHead(response.statusCode!, { 'content-type': 'application/json' })
          reply.end(JSON.stringify(envelope))
        })
      } else {
        reply.writeHead(response.statusCode!, response.headers)
        response.pipe(reply)
      }
    })
    upstream.on('error', () => reply.destroy())
    incoming.pipe(upstream)
  })
  server.on('upgrade', (incoming, socket, head) => {
    const upstream = new WebSocket(origin.replace('https:', 'wss:') + incoming.url, { ca: tls.cert })
    upstream.on('error', () => socket.destroy())
    socket.once('close', () => upstream.terminate())
    upstream.once('open', () => subscriptions.handleUpgrade(incoming, socket, head, downstream => {
      downstream.on('error', () => upstream.terminate())
      downstream.on('message', (data, binary) => upstream.send(data, { binary }))
      upstream.on('message', (data, binary) => downstream.send(data, { binary }))
      upstream.once('close', () => downstream.terminate())
    }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    origin: 'https://127.0.0.1:' + (server.address() as AddressInfo).port, admissions,
    faultNext: (behavior: ReplyFault) => { fault = behavior },
    async close() {
      for (const client of subscriptions.clients) client.terminate()
      const closing = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closing
    },
  }
}

async function boot(dataDir: string) {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return ctx
}

const worker = `
  const { appendFileSync, existsSync } = require('node:fs')
  const [marker, runId, release] = process.argv.slice(1)
  appendFileSync(marker, runId + '\\n')
  if (release) {
    const timer = setInterval(() => {
      if (existsSync(release)) { clearInterval(timer); process.exitCode = 1 }
    }, 20)
  }
`

it.skipIf(!kernelModule)('recovers a lost explicit retry receipt over real TLS without starting a third worker', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-explicit-retry-'))
  const databasePath = join(directory, 'kernel.db')
  const marker = join(directory, 'workers')
  const release = join(directory, 'finish-first-run')
  let kernel: { address: { port: number }; close(): Promise<void> } | undefined
  let relay: Awaited<ReturnType<typeof relayKernel>> | undefined
  let ctx: Context | undefined
  let desktop: ReturnType<typeof createApi> | undefined
  let paired: ReturnType<typeof createApi> | undefined
  let db: DatabaseSync | undefined
  try {
    const tls = testCertificate(directory)
    const token = 'synthetic-' + randomUUID()
    const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
      startKernelServer(config: unknown): Promise<NonNullable<typeof kernel>>
    }
    kernel = await startKernelServer({ databasePath, projects: [target],
      execution: { mode: 'startup', migrate: true, localWorker: {
        authorize: () => true, pollMs: 20,
        unsealConfiguration: (_target: unknown, _ref: string, sealed: string) => Buffer.from(sealed, 'base64').toString('utf8'),
        resolveCommand: (work: { runId: string }, config: { taskRevision: number }) => ({ executable: process.execPath,
          cwd: directory, args: ['-e', worker, marker, work.runId, ...(config.taskRevision === 1 ? [release] : [])] }),
      } }, ports: {
        authorize: () => true,
        resolveStart: () => ({ configurationRevisionRef: 'fixture_revision', inputRevisionRefs: [] }),
        sealContent: (_target: unknown, _id: string, text: string) => Buffer.from(text).toString('base64'),
      }, policy: { authenticate: (credential: string) => credential === token ? actor : null,
        authorizeSubscription: () => true, authorizeEvent: () => true }, listen: { port: 0, tls },
    })
    const origin = 'https://127.0.0.1:' + kernel.address.port
    relay = await relayKernel(origin, tls)
    async function createTask(title: string): Promise<string> {
      return await new Promise((resolve, reject) => {
        const outgoing = request(origin + '/v1alpha1/tasks.create', { method: 'POST', ca: tls.cert,
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, response => {
          const chunks: Buffer[] = []
          response.on('data', (chunk: Buffer) => chunks.push(chunk))
          response.on('end', () => {
            if (response.statusCode !== 200) { reject(new Error('Could not create fixture task')); return }
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')).receipt.resources[0].id as string)
          })
          response.on('error', reject)
        })
        outgoing.on('error', reject)
        outgoing.end(JSON.stringify({ ...target, apiVersion: version, command: 'tasks.create', requestId: randomUUID(),
          clientRequestId: randomUUID(), params: { title, description: '' } }))
      })
    }
    const taskId = await createTask('Task for explicit retry')
    const otherTaskId = await createTask('Unrelated task')
    ctx = await boot(directory)
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Retry fixture' })
    writeJson(join(directory, 'kernel-execution.json'), { ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId,
      principalId: actor.principalId, configurationRef: 'fixture', origin: relay.origin, token, certificate: tls.cert })
    await ctx.plugin(KernelExecution, { dataDir: directory })
    desktop = createApi(ctx, { ...host, local: true })
    paired = createApi(ctx, { ...host, local: false, scope: 'act' })
    const original = await desktop.handlers['kernelExecution.start']!(project.id, taskId, 1) as KernelAdmissionView
    expect(original).toMatchObject({ state: 'committed', runId: expect.any(String) })
    const originalRunId = original.runId!
    const retry = async (retryTask = taskId, taskRevision = 3) =>
      await desktop!.handlers['kernelExecution.retry']!(project.id, originalRunId, retryTask, taskRevision) as KernelAdmissionView
    const runState = (runId: string) => ctx!.kernelExecution.view(project.id).runs.find(run => run.runId === runId)
    const launches = () => readFileSync(marker, 'utf8').trim().split('\n')
    await vi.waitFor(() => expect(runState(originalRunId)?.state).toBe('running'), { timeout: 6_000 })
    await expect(retry()).rejects.toThrow()
    writeFileSync(release, '')
    await vi.waitFor(() => expect(runState(originalRunId)).toMatchObject({ state: 'failed', taskId }), { timeout: 6_000 })
    const originalAttemptId = runState(originalRunId)?.attemptId
    expect(originalAttemptId).toEqual(expect.any(String))
    if (process.env.PERKOS_TEST_LEGACY_KERNEL === '1') {
      await expect(desktop.handlers['kernelExecution.retryDetails']!(project.id, originalRunId)).resolves.toBeNull()
    } else if (process.env.PERKOS_TEST_KERNEL_RETRY_DETAILS === '1') {
      await expect(desktop.handlers['kernelExecution.retryDetails']!(project.id, originalRunId)).resolves.toEqual({ taskId, taskRevision: 3 })
    }
    expect(() => paired!.handlers['kernelExecution.retry']!(project.id, originalRunId, taskId, 3)).toThrow()
    await expect(retry(otherTaskId)).rejects.toThrow()
    expect(relay.admissions).toHaveLength(1)
    expect(launches()).toEqual([originalRunId])

    await expect(retry(taskId, 2)).resolves.toMatchObject({ state: 'rejected', retryOfRunId: originalRunId })
    expect(relay.admissions).toHaveLength(2)
    expect(launches()).toEqual([originalRunId])

    relay.faultNext('drop')
    const pending = await retry()
    expect(pending).toMatchObject({ state: 'pending', taskId, taskRevision: 3, retryOfRunId: originalRunId })
    const sentRetry = relay.admissions[2]!
    expect(sentRetry.params).toMatchObject({ taskId, expectedTaskRevision: 3, retryOfRunId: originalRunId })
    db = new DatabaseSync(databasePath, { readOnly: true })
    const committed = db.prepare('SELECT receipt_id, body_json FROM kx_receipts WHERE client_request_id=? AND command=? AND status=?')
      .get(sentRetry.clientRequestId, 'runs.start', 'committed')!
    expect(committed).toMatchObject({ receipt_id: expect.any(String), body_json: expect.any(String) })
    const retryRunId = JSON.parse(String(committed.body_json)).resources.find((resource: { kind: string }) => resource.kind === 'Run').id as string
    expect(retryRunId).not.toBe(originalRunId)
    expect(db.prepare('SELECT retry_of_run_id, task_id FROM kx_runs WHERE run_id=?').get(retryRunId))
      .toEqual({ retry_of_run_id: originalRunId, task_id: taskId })
    await vi.waitFor(() => expect(launches()).toEqual([originalRunId, retryRunId]), { timeout: 6_000 })

    desktop.dispose()
    paired.dispose()
    await ctx.fiber.dispose()
    ctx = await boot(directory)
    await ctx.plugin(KernelExecution, { dataDir: directory })
    desktop = createApi(ctx, { ...host, local: true })
    expect(ctx.kernelExecution.view(project.id).admissions).toContainEqual(pending)
    expect(relay.admissions).toHaveLength(3)
    await expect(retry(taskId, 5)).rejects.toThrow()
    expect(relay.admissions).toHaveLength(3)
    relay.faultNext('digest')
    expect(await retry()).toEqual(pending)
    expect(ctx.kernelExecution.view(project.id).admissions).toContainEqual(pending)
    const [recovered, same] = await Promise.all([retry(), retry()])
    expect(recovered).toMatchObject({ state: 'committed', receiptId: committed.receipt_id, runId: retryRunId, retryOfRunId: originalRunId })
    expect(same).toEqual(recovered)
    expect(await retry()).toEqual(recovered)
    await expect(retry(taskId, 5)).rejects.toThrow()
    expect(relay.admissions).toHaveLength(5)
    expect(relay.admissions.slice(2).map(admission => admission.clientRequestId)).toEqual(Array(3).fill(sentRetry.clientRequestId))
    await vi.waitFor(() => expect(runState(retryRunId)?.state).toBe('succeeded'), { timeout: 6_000 })
    expect(runState(originalRunId)).toMatchObject({ state: 'failed', attemptId: originalAttemptId })
    expect(launches()).toEqual([originalRunId, retryRunId])
    expect(db.prepare("SELECT count(*) AS count FROM kx_receipts WHERE command='runs.start' AND status='committed'").get())
      .toEqual({ count: 2 })
  } finally {
    writeFileSync(release, '')
    db?.close()
    desktop?.dispose()
    paired?.dispose()
    await ctx?.fiber.dispose()
    await relay?.close()
    await kernel?.close()
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
}, 35_000)
