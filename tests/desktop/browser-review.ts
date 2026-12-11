import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { app } from 'electron'
import { reviewDeliveryRevision } from '../../src/shared/review'
import { LINK_REVIEW_CRITERION_EVIDENCE } from '../../src/shared/review-criterion-evidence'
import { createApi } from '../../src/main/api'
import { agentPreviewBrowsers, registerPreviewScheme } from '../../src/main/artifact-preview'
import { Bots } from '../../src/main/core/bots'
import { Chats } from '../../src/main/core/chats'
import { Engine } from '../../src/main/core/engine'
import { Orgs } from '../../src/main/core/orgs'
import { Projects } from '../../src/main/core/projects'
import type { BotRuntime } from '../../src/main/core/runtime'
import { Runtimes } from '../../src/main/core/runtimes'
import { Work } from '../../src/main/core/work'
import { sharedData, testCheckout } from '../shared-data'

registerPreviewScheme()
app.on('window-all-closed', () => {})

const modelId = 'browser-review'
const body = `<!doctype html><title>Greeting</title>
<button id="greet">Greet</button><p id="message">Ready</p>
<script>document.querySelector('#greet').onclick = () => {
  document.querySelector('#message').textContent = 'Goodbye'
}</script>`

function scriptedModel() {
  const calls = [
    ['project_preview', { action: 'open', path: 'index.html' }],
    ['project_preview', { action: 'click', selector: '#greet' }],
    ['project_preview', { action: 'check', phase: 'before', selector: '#message', expected: 'Hello' }],
    ['read', { file_path: 'index.html' }],
    ['edit', { file_path: 'index.html', old_string: "textContent = 'Goodbye'", new_string: "textContent = 'Hello'" }],
    ['project_preview', { action: 'open', path: 'index.html' }],
    ['project_preview', { action: 'click', selector: '#greet' }],
    ['project_preview', { action: 'check', phase: 'after' }],
  ] as const
  let index = 0
  return createServer((request, response) => {
    request.resume()
    request.once('end', () => {
      const current = calls[index++]
      response.setHeader('Content-Type', 'text/event-stream')
      const chunk = (delta: object, reason: string | null) => {
        response.write('data: ' + JSON.stringify({
          id: 'fixture-' + index, object: 'chat.completion.chunk', created: 1, model: modelId,
          choices: [{ index: 0, delta, finish_reason: reason }],
        }) + '\n\n')
      }
      if (current) chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + index, type: 'function',
        function: { name: current[0], arguments: JSON.stringify(current[1]) } }] }, null)
      else chunk({ role: 'assistant', content: 'Fixed the greeting and verified it in the browser.' }, null)
      chunk({}, current ? 'tool_calls' : 'stop')
      response.end('data: [DONE]\n\n')
    })
  })
}

async function run(): Promise<void> {
  await app.whenReady()
  const root = await mkdtemp(join(tmpdir(), 'perkos-browser-board-'))
  const dataDir = join(root, 'data')
  const modelServer = scriptedModel()
  const browsers = agentPreviewBrowsers()
  const ctx = new Context()
  try {
    modelServer.listen(0, '127.0.0.1')
    await once(modelServer, 'listening')
    const address = modelServer.address()
    assert(address && typeof address !== 'string')
    const baseURL = `http://127.0.0.1:${address.port}/v1`
    const runtime: BotRuntime = {
      id: modelId,
      accessLevels: ['ask'],
      async status() {
        return { id: modelId, label: 'Fixture', where: 'On this computer', local: true, routeClass: 'local',
          state: 'ready', detail: 'Ready', defaultModel: modelId, models: [modelId], actions: [] }
      },
      async *chat() { throw new Error('Expected the Runtime tools engine.') },
      async route() {
        return { id: modelId, label: 'Fixture', routeClass: 'local', model: modelId,
          baseURL, apiKey: 'test', contextWindow: 12_288, maxTokens: 1500 }
      },
    }
    await mkdir(dataDir)
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Engine, { dataDir })
    ctx.engine.projectBrowser = (folder, evidence) => {
      const browser = browsers.create(folder, evidence)
      return {
        close: browser.close,
        async act(action, signal) {
          try { return await browser.act(action, signal) }
          catch (error) {
            console.error('Browser action failed', action.action, error)
            throw error
          }
        },
      }
    }
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
    ctx.effect(() => ctx.runtimes.add(runtime))
    ctx.work.checkAgentAccess = () => {} // Keep background access probes separate from the scripted conversation.
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Browser review fixture' })
    const checkout = testCheckout(dataDir)
    await writeFile(join(checkout, 'index.html'), body)
    execFileSync('git', ['add', 'index.html'], { cwd: checkout })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Add the test page'], { cwd: checkout })
    ctx.projects.setFolder(project.id, checkout)
    ctx.projects.setReview(project.id, 'person')
    const bot = ctx.bots.create({ name: 'Fixture builder', role: 'builder', runtime: runtime.id, model: modelId, instructions: '' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix the greeting', agentId: bot.id,
      prompt: 'Click Greet in the browser and fix the handler so it shows Hello instead of Goodbye. Capture the before and after result.',
      acceptance: 'Clicking Greet shows Hello' })
    ctx.work.start(task.id)
    const deadline = Date.now() + 60_000
    let card = ctx.projects.task(task.id)
    while (card?.status !== 'Review' && card?.error === undefined && Date.now() < deadline) {
      await sleep(200)
      card = ctx.projects.task(task.id)
    }
    assert.equal(card?.status, 'Review', card?.error ?? card?.waitNotice ?? 'The fixture did not reach Review.')
    assert(card.worktree)
    const initial = card.proof?.find(line => line.label === 'Browser before fix')
    const fixed = card.proof?.find(line => line.label === 'Browser after fix')
    assert(initial?.image && initial.status === 'passed' && initial.tree)
    assert(fixed?.image && fixed.status === 'passed' && fixed.tree)
    assert.notEqual(initial.tree, fixed.tree)
    assert.notEqual(initial.image.id, fixed.image.id)
    assert(card.attempt)
    assert.equal(initial.capture?.browserPhase, 'before')
    assert.equal(fixed.capture?.browserPhase, 'after')
    assert.equal(fixed.capture.runId, card.attempt.runId)
    assert.equal(fixed.capture.attemptId, card.attempt.attemptId)
    assert.equal(fixed.capture.computer, ctx.nodes.self().id)
    assert.equal(await readFile(join(card.worktree, 'index.html'), 'utf8'), body.replace('Goodbye', 'Hello'))
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined })
    try {
      const proofImage = api.handlers['proof.image']
      assert(proofImage)
      for (const imageId of [initial.image.id, fixed.image.id]) {
        const image = await proofImage(card.id, imageId, card.projectId)
        assert.equal(typeof image, 'string')
        assert.equal(Buffer.from(image as string, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      }
      const link = api.handlers[LINK_REVIEW_CRITERION_EVIDENCE]
      assert(link)
      const revision = reviewDeliveryRevision(card)
      const criterion = { kind: 'criterion', line: 1, text: 'Clicking Greet shows Hello' }
      await assert.rejects(async () => link(card.id, revision, criterion, { kind: 'capture', sha256: initial.image!.id }), /could not verify/)
      await link(card.id, revision, criterion, { kind: 'capture', sha256: fixed.image.id })
      const linked = ctx.projects.task(card.id)?.reviewCriterionEvidence?.[0]
      assert.equal(linked?.runId, card.attempt.runId)
      assert.deepEqual(linked?.links[0]?.artifact, { kind: 'capture', sha256: fixed.image.id })
    } finally { api.dispose() }
    console.log('Browser review passed at the task board, image API and criterion evidence.')
  } finally {
    browsers.dispose()
    modelServer.close()
    modelServer.closeAllConnections()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

void run().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
