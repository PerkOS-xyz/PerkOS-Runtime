import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { KernelExecution } from '../src/main/core/kernel-execution'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { writeJson } from '../src/main/core/store'
import { sharedData } from './shared-data'

const kernelModule = process.env.PERKOS_TEST_KERNEL_MODULE
const actor = { principalId: 'desktop_reviewer', sessionRef: 'desktop_session' }
const token = 'synthetic-' + randomBytes(24).toString('hex')
const target = { scope: { organizationId: 'local_org', projectId: 'local_project' },
  authority: { authorityId: 'local_kernel', authorityEpoch: 1 } }

async function boot(dataDir: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  return ctx
}

it('does not offer admission without a local operator binding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-disabled-'))
  const ctx = await boot(dir)
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Local board' })
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(ctx.kernelExecution.view(project.id)).toEqual({ available: false, runs: [], admissions: [] })
    expect(() => ctx.kernelExecution.start(project.id, 'task_id', 1)).toThrow('local Kernel binding')
  } finally {
    await ctx.fiber.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(kernelModule === undefined)('admits once in real TLS Kernel, retakes a lost receipt and follows an independently admitted run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-runtime-kernel-'))
  const config = join(dir, 'tls.conf')
  const certificateFile = join(dir, 'tls.crt')
  const keyFile = join(dir, 'tls.key')
  writeFileSync(config, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=Test Kernel\n[ext]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n')
  execFileSync('openssl', ['req', '-new', '-x509', '-nodes', '-days', '1', '-newkey', 'rsa:2048',
    '-keyout', keyFile, '-out', certificateFile, '-config', config], { stdio: 'ignore' })
  const certificate = readFileSync(certificateFile, 'utf8')
  const { startKernelServer } = await import(pathToFileURL(kernelModule!).href) as {
    startKernelServer(config: unknown): Promise<{ address: { port: number }; close(): Promise<void> }>
  }
  const workerMarker = join(dir, 'worker-marker')
  const releaseFile = join(dir, 'release')
  const worker = "const fs=require('node:fs');fs.appendFileSync(process.argv[1],'started\\n');const timer=setInterval(()=>{if(fs.existsSync(process.argv[2])){clearInterval(timer);process.exit(0)}},20)"
  let subscriptionAllowed = true
  const kernel = await startKernelServer({
    databasePath: join(dir, 'kernel.db'), projects: [target],
    execution: { mode: 'startup', migrate: true, localWorker: { authorize: () => true,
      unsealConfiguration: (_target: unknown, _ref: string, sealed: string) => Buffer.from(sealed, 'base64').toString('utf8'),
      resolveCommand: () => ({ executable: process.execPath, cwd: dir, args: ['-e', worker, workerMarker, releaseFile] }), pollMs: 20 } },
    ports: {
      authorize: (_actor: unknown, value: typeof target) => value.scope.projectId === target.scope.projectId,
      resolveStart: (_actor: unknown, command: { params: { configurationRef: string } }) => command.params.configurationRef === 'fixture'
        ? { configurationRevisionRef: 'fixture_revision', inputRevisionRefs: [] } : null,
      sealContent: (_target: unknown, _id: string, text: string) => Buffer.from(text).toString('base64'),
    },
    policy: { authenticate: (value: string) => value === token ? actor : null,
      authorizeSubscription: () => subscriptionAllowed, authorizeEvent: () => true, allowedOrigins: [] },
    listen: { port: 0, tls: { cert: certificate, key: readFileSync(keyFile, 'utf8') } },
  })
  let ctx = await boot(dir)
  const origin = 'https://127.0.0.1:' + kernel.address.port
  const invoke = (command: string, params: object): Promise<{ receipt: { resources: { kind: string; id: string }[] } }> =>
    new Promise((resolve, reject) => {
      const outgoing = request(new URL('/v1alpha1/' + command, origin), { method: 'POST', ca: certificate,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, response => {
        const chunks: Buffer[] = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
        response.on('error', reject)
      })
      outgoing.on('error', reject)
      outgoing.end(JSON.stringify({ ...target, apiVersion: 'perkos.execution/v1alpha1', requestId: randomUUID(),
        clientRequestId: randomUUID(), command, params }))
    })
  const address = { pickFolder: async () => undefined, openExternal: async () => undefined }
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime local board' })
    const binding = { ...target, runtimeProjectId: project.id, runtimeOrgId: project.orgId, principalId: actor.principalId,
      configurationRef: 'fixture', origin, token, certificate }
    writeJson(join(dir, 'kernel-execution.json'), binding)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(ctx.kernelExecution.view('other_project').available).toBe(false)
    const desktop = createApi(ctx, { ...address, local: true })
    const paired = createApi(ctx, { ...address, local: false, scope: 'act' })
    const first = await invoke('tasks.create', { title: 'Synthetic task', description: 'A private Kernel task' })
    const taskId = first.receipt.resources.find(item => item.kind === 'Task')!.id
    expect(() => paired.handlers['kernelExecution.start']!(project.id, taskId, 1)).toThrow()
    const original = await desktop.handlers['kernelExecution.start']!(project.id, taskId, 1) as { state: string; runId: string }
    expect(original).toMatchObject({ state: 'committed', runId: expect.any(String) })
    expect(ctx.projects.board(project.id)).toEqual([])
    const stateOf = (runId: string) => ctx.kernelExecution.view(project.id).runs.find(run => run.runId === runId)
    await vi.waitFor(() => expect(stateOf(original.runId)?.state).toBe('running'), { timeout: 6_000 })
    subscriptionAllowed = false
    await vi.waitFor(() => expect(stateOf(original.runId)?.problem).toBe('access'))
    subscriptionAllowed = true
    ctx.kernelExecution.follow(project.id, original.runId)
    await vi.waitFor(() => expect(stateOf(original.runId)?.problem).toBeUndefined())
    const journal = join(dir, 'kernel-executions', readdirSync(join(dir, 'kernel-executions'))[0]!)
    const durable = JSON.parse(readFileSync(journal, 'utf8'))
    expect(JSON.stringify(durable)).not.toContain(token)
    expect(durable.runs[original.runId].cursor).toEqual(expect.any(String))
    desktop.dispose()
    paired.dispose()
    await ctx.fiber.dispose()

    // Keep the durable cursor but restore the pending admission to model a reply lost before the receipt was recorded.
    const key = createHash('sha256').update(JSON.stringify([target.scope, target.authority, actor.principalId, 'fixture', taskId, 1])).digest('hex')
    durable.admissions[key] = { taskId, taskRevision: 1, state: 'pending' }
    writeJson(journal, durable)
    writeFileSync(releaseFile, 'release')
    ctx = await boot(dir)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    expect(await ctx.kernelExecution.start(project.id, taskId, 1)).toEqual(original)
    await vi.waitFor(() => expect(ctx.kernelExecution.view(project.id).runs).toContainEqual(expect.objectContaining({ runId: original.runId, state: 'succeeded' })), { timeout: 6_000 })
    expect(readFileSync(workerMarker, 'utf8').trim().split('\n')).toEqual(['started'])

    const other = await invoke('tasks.create', { title: 'Admitted from another client', description: '' })
    const otherTask = other.receipt.resources.find(item => item.kind === 'Task')!.id
    const independent = await invoke('runs.start', { taskId: otherTask, expectedTaskRevision: 1, configurationRef: 'fixture',
      inputRefs: [], retryOfRunId: null, retryPolicy: { mode: 'manual', maxAttempts: 1 } })
    const externalRun = independent.receipt.resources.find(item => item.kind === 'Run')!.id
    ctx.kernelExecution.follow(project.id, externalRun)
    await vi.waitFor(() => expect(ctx.kernelExecution.view(project.id).runs).toContainEqual(expect.objectContaining({ runId: externalRun, state: 'succeeded' })), { timeout: 6_000 })
    expect(readFileSync(workerMarker, 'utf8').trim().split('\n')).toEqual(['started', 'started'])

    await ctx.fiber.dispose()
    const stale = JSON.parse(readFileSync(journal, 'utf8'))
    stale.runs[externalRun] = { runId: externalRun, state: 'queued', cursor: 'invalid_retained_cursor' }
    writeJson(journal, stale)
    ctx = await boot(dir)
    await ctx.plugin(KernelExecution, { dataDir: dir })
    await vi.waitFor(() => expect(stateOf(externalRun)?.problem).toBe('cursor'))
    ctx.kernelExecution.follow(project.id, externalRun, true)
    await vi.waitFor(() => expect(stateOf(externalRun)).toMatchObject({ runId: externalRun, state: 'succeeded' }))
  } finally {
    if (!existsSync(releaseFile)) writeFileSync(releaseFile, 'release')
    await ctx.fiber.dispose()
    await kernel.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 25_000)
