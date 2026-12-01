import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { MOST_SCOPE_FILES } from '../src/main/core/task-scope'
import { Work } from '../src/main/core/work'
import { sharedData, testCheckout } from './shared-data'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const source = 'src/settings.ts'
const related = ['tests/settings.ts', 'src/settings.spec.ts']
const tooManyTests = Array.from({ length: MOST_SCOPE_FILES + 1 }, (_, i) => `tests/settings-${i}.ts`)
const importsSettings = "import './settings.js'\n"
const notice = (...files: string[]) => JSON.stringify({ action: 'missing_allowed_file', files })

let dataDir: string
let ctx: Context
let repo: string
beforeEach(async () => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-test-scope-')))
  repo = testCheckout(dataDir)
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { dataDir, builderSpacingMs: 0 })
  vi.spyOn(ctx.work, 'checkAgentAccess').mockImplementation(() => {})
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
})
afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

function track(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  git('add', '-A')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Scope fixtures')
}

function start(answers: string[], { prompt = 'Update the settings.', files, edit }: {
  prompt?: string
  files?: string[]
  edit?: (folder: string) => void
} = {}) {
  const prompts: string[] = []
  ctx.effect(() => ctx.runtimes.add({
    id: 'fake', worksInFolders: true,
    status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      if (!prompts.length) edit?.(request.workspace!.folder)
      prompts.push(request.messages.at(-1)!.content)
      yield { type: 'text', delta: answers[prompts.length - 1] ?? 'Finished.' }
    },
  }))
  const judge = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"needed":false,"reason":"The request needs a decision."}')
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Settings' })
  ctx.projects.setFolder(project.id, repo)
  const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Update settings', prompt, files, agentId: bot.id })
  const current = () => ctx.projects.task(task.id)!
  const questions = () => ctx.coordinator.messages(project.id).filter(message => message.taskId === task.id && message.kind === 'question')
  const settled = (outcome: 'Review' | 'held') => expect.poll(() => ctx.work.states().length === 0
    && (outcome === 'Review' ? current().status === 'Review' : current().dispatchState === 'held'), { timeout: 20_000 }).toBe(true)
  ctx.work.start(task.id)
  return { prompts, judge, current, questions, settled }
}

it('starts with existing paths from the prompt and adds both dependent tests without a hold', async () => {
  track({
    [source]: 'export const setting = true\n',
    'src/other.ts': 'export {}\n',
    'tests/settings.ts': '// Fixture setup\n'.repeat(50) + "import '../src/settings'\n",
    'src/settings.spec.ts': importsSettings,
    '.env.local': '',
    'package.json': '{}',
  })
  const { prompts, judge, current, questions, settled } = start([notice(...related)], {
    prompt: 'Update `src/settings.ts`. Do not edit `.env.local` or `package.json`.',
    files: ['src/other.ts'],
  })
  await settled('Review')
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).toContain(JSON.stringify(['src/other.ts', source]))
  expect(prompts[1]).toContain(JSON.stringify(['src/other.ts', source, ...related]))
  expect(current().files).toEqual(['src/other.ts', source, ...related])
  expect(current().notes).toEqual([expect.objectContaining({ state: 'recorded', text: expect.stringContaining('"tests/settings.ts", "src/settings.spec.ts"') })])
  expect(judge).not.toHaveBeenCalled()
  expect(questions()).toEqual([])
})

it('adds successive tests importing a file the builder changed during the task', async () => {
  track({
    [source]: 'export const setting = true\n',
    'tsconfig.json': '{"compilerOptions":{"paths":{"@settings":["./src/settings.ts"]}}}',
    'tests/settings.ts': "import '@settings'\n",
    'src/settings.spec.ts': importsSettings,
  })
  const { prompts, judge, current, questions, settled } = start(related.map(path => notice(path)), {
    edit: folder => writeFileSync(join(folder, source), 'export const setting = false\n'),
  })
  await settled('Review')
  expect(prompts).toHaveLength(3)
  expect(current().files).toEqual(related)
  expect(current().notes?.map(note => note.text)).toEqual(related.map(path => expect.stringContaining(path)))
  expect(current().changeSize?.files).toBe(1)
  expect(judge).not.toHaveBeenCalled()
  expect(questions()).toEqual([])
})

it.each([
  { kind: 'a mixed request', paths: ['src/settings.spec.ts', 'src/other.ts'], consult: true },
  { kind: 'a test with no imports in scope', paths: ['src/settings.spec.ts', 'tests/unrelated.ts'], consult: true },
  { kind: 'a protected test', paths: ['src/settings.spec.ts', 'tests/.env.test.ts'], consult: false },
  { kind: 'too many tests', paths: tooManyTests, consult: false },
  { kind: 'too many tests after an edit', paths: tooManyTests, consult: false, changed: true },
])('holds all of $kind for the existing scope check', async ({ paths, consult, changed }) => {
  track({
    ...Object.fromEntries(paths.filter(path => path.startsWith('tests/')).map(path => [path, "import '../src/settings'\n"])),
    [source]: 'export const setting = true\n',
    'src/settings.spec.ts': importsSettings,
    'src/other.ts': 'export {}\n',
    'tests/unrelated.ts': "// import '../src/settings'\nimport '../src/other'\n",
  })
  const { prompts, judge, current, questions, settled } = start([notice(...paths)], {
    files: [source],
    edit: changed ? folder => writeFileSync(join(folder, source), 'export const setting = false\n') : undefined,
  })
  await settled('held')
  expect(prompts).toHaveLength(1)
  expect(judge).toHaveBeenCalledTimes(consult ? 1 : 0)
  expect(current().files).toEqual([source])
  expect(current().notes).toBeUndefined()
  expect(questions()).toHaveLength(1)
  for (const path of paths) expect(questions()[0]?.detail).toContain(path)
})
