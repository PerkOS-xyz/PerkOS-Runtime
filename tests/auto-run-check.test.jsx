// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { autoRunProblems, beyondAnAgent } from '../src/shared/auto-run-check'
import { AsksTooMuch } from '../src/renderer/src/work/Dialogs'
import { AutoRunCheck } from '../src/renderer/src/work/AutoRunCheck'

const builder = { id: 'codex', name: 'Codex', role: 'builder' }
const reviewer = { id: 'rev', name: 'Reviewer', role: 'Reviewer' }
const laptop = { nodeId: 'laptop', short: 'This computer', local: true, offline: false, agents: [reviewer] }
const studio = { nodeId: 'studio', short: 'Mac Studio', local: false, offline: false, agents: [builder] }
const task = (code, more = {}) => ({ id: code, code, name: code, status: 'Backlog', prompt: 'Change the menu.', agentId: 'codex', ownerNode: 'studio', ...more })

it('finds nothing wrong with a board that can run on its own', () => {
  expect(autoRunProblems({ review: 'reviewer', merger: { nodeId: 'studio', agentId: 'codex', name: 'Codex on Mac Studio' } }, [task('TASK-1'), task('TASK-2')], [laptop, studio])).toEqual([])
  // A person who reviews needs no reviewer agent.
  expect(autoRunProblems({ review: 'person' }, [task('TASK-1')], [{ ...laptop, agents: [] }, studio])).toEqual([])
})

it('says what would stop the board, and what to do about each thing', () => {
  const off = { ...studio, offline: true }
  const problems = autoRunProblems({ review: 'reviewer', merger: { nodeId: 'studio', agentId: 'codex', name: 'Codex on Mac Studio' } }, [
    task('TASK-1'),
    task('TASK-2', { agentId: undefined, ownerNode: undefined }),
    task('TASK-3', { ownerNode: 'laptop', agentId: 'rev', prompt: 'Run git merge origin/main, then redeploy to the Mac Studio.' }),
    // Done or stopped by the person: not the board's to start.
    task('TASK-4', { status: 'Done', agentId: undefined, ownerNode: undefined }),
    task('TASK-5', { dispatchState: 'held', agentId: undefined, ownerNode: undefined }),
  ], [{ ...laptop, agents: [] }, off])
  expect(problems.map(problem => problem.text)).toEqual([
    'No reviewer agent is on any computer that is on.',
    'Codex on Mac Studio merges approved work, and that computer is off.',
    'A task is for Mac Studio, which is off.',
    'A task has no agent.',
    'A task seems to ask an agent for git commands, which it cannot do.',
    'A task seems to ask an agent for a deploy, which it cannot do.',
  ])
  expect(problems[2].tasks).toEqual(['TASK-1'])
  expect(problems[3].tasks).toEqual(['TASK-2'])
  for (const problem of problems) expect(problem.fix).toMatch(/\.$/)
})

it('notices a reviewer that would have to review its own work', () => {
  const problems = autoRunProblems({ review: 'reviewer' }, [task('TASK-1', { ownerNode: 'laptop', agentId: 'rev' }), task('TASK-2')], [laptop, studio])
  expect(problems).toHaveLength(1)
  expect(problems[0]).toMatchObject({ text: 'The only reviewer is also the builder of a task.', tasks: ['TASK-1'] })
})

it('notices a reviewer that cannot review where it runs', () => {
  const unsupported = { id: 'rev', name: 'Reviewer', role: 'reviewer', runtime: 'hermes' }
  const able = { id: 'rev2', name: 'Second', role: ' Reviewer ', runtime: 'claude-code' }
  const check = (computers, tasks = [task('TASK-1')]) => autoRunProblems({ review: 'reviewer' }, tasks, computers)
  // The role alone is not enough: the one reviewer is named, with what to do about it.
  const one = check([{ ...laptop, agents: [unsupported] }, studio])
  expect(one).toHaveLength(1)
  expect(one[0].text).toBe('Reviewer is the only reviewer this computer can see, and what it runs on cannot review.')
  expect(one[0].fix).toMatch(/^A review runs with no commands and no file writes.*review yourself in Project settings\./)
  // The window sees only the computers linked to this one: a reviewer reached through another computer still counts.
  expect(one[0].fix).toMatch(/If a reviewer works on a computer this one reaches only through another, turn the board on anyway\.$/)
  // Several reviewers and none that can.
  expect(check([{ ...laptop, agents: [unsupported, { ...unsupported, id: 'rev3', name: 'Third' }] }, studio]).map(problem => problem.text)).toEqual(['No reviewer this computer can see runs on something that can review.'])
  // One that can is enough, on any computer that is on.
  expect(check([{ ...laptop, agents: [unsupported] }, { ...studio, agents: [builder, able] }])).toEqual([])
  // Off: the board is back to none, and turning that computer on is offered first.
  const away = check([{ ...laptop, agents: [unsupported] }, { ...studio, agents: [builder, able], offline: true }], [task('TASK-1', { ownerNode: 'laptop' })])
  expect(away.map(problem => problem.text)).toEqual(['No reviewer agent that can review is on a computer that is on.'])
  expect(away[0].fix).toContain('Turn on Mac Studio, change what a reviewer runs on, or choose to review yourself in Project settings.')
  expect(away[0].fix).not.toContain('reaches only through another')
  // A computer that is off with a reviewer that cannot review either is no remedy.
  expect(check([{ ...laptop, agents: [unsupported] }, { ...studio, agents: [builder, { ...able, runtime: 'hermes' }], offline: true }], [task('TASK-1', { ownerNode: 'laptop' })]).map(problem => problem.text)).toEqual(['Reviewer is the only reviewer this computer can see, and what it runs on cannot review.'])
  // Every runtime the work service gives a review to, and one this window knows nothing of.
  for (const runtime of ['builtin', 'free', 'ollama', 'claude-code', 'grok', undefined]) expect(check([{ ...laptop, agents: [{ ...unsupported, runtime }] }, studio])).toEqual([])
  for (const runtime of ['codex', 'hermes', '']) expect(check([{ ...laptop, agents: [{ ...unsupported, runtime }] }, studio])).toHaveLength(1)
  // The reviewer that can review built the task: the one that cannot does not cover for it.
  const own = check([{ ...laptop, agents: [unsupported, able] }, studio], [task('TASK-1', { ownerNode: 'laptop', agentId: 'rev2' })])
  expect(own.map(problem => problem.text)).toEqual(['The only reviewer is also the builder of a task.'])
  // A person who reviews needs no reviewer agent at all.
  expect(autoRunProblems({ review: 'person' }, [task('TASK-1')], [{ ...laptop, agents: [unsupported] }, studio])).toEqual([])
})

it('shows the problems before turning the board on, with the choice to go on anyway', () => {
  const markup = renderToStaticMarkup(<AutoRunCheck problems={[{ text: 'A task has no agent.', fix: 'Open each one and choose an agent or a computer.', tasks: ['TASK-2'] }]} onConfirm={() => {}} onCancel={() => {}} />)
  expect(markup).toContain('One thing would stop the board')
  expect(markup).toContain('A task has no agent.')
  expect(markup).toContain('TASK-2')
  expect(markup).toContain('>Not yet</button>')
  expect(markup).toMatch(/<button[^>]*class="primary"[^>]*>Turn it on anyway<\/button>/)
})

it('says what to ask for instead, and never promises what the app does not do', () => {
  expect(beyondAnAgent('Change the menu and add a test.')).toEqual([])
  expect(beyondAnAgent('Fix the header, then attach a screenshot.').map(each => each.what)).toEqual(['a look at the running app'])
  const [git] = beyondAnAgent('Run git push when done.')
  expect(git).toEqual({ what: 'git commands', instead: 'The app manages branches and commits, pushes and opens the pull request after approval. Agents must never do or ask for these steps, or send work back for them.' })
  for (const each of beyondAnAgent('git merge main, redeploy, and confirm by eye')) expect(each.instead).not.toMatch(/takes the screenshots/)
})

it('warns under the task text while it is written', () => {
  expect(renderToStaticMarkup(<AsksTooMuch text="Change the menu." />)).toBe('')
  const markup = renderToStaticMarkup(<AsksTooMuch text="Deploy it to the server." />)
  expect(markup).toContain('This seems to ask the agent for a deploy. A deploy is yours to do: ask for the change, and deploy once it is merged.')
  expect(markup).toContain('role="status"')
})


it.each([
  "Fix the login bug and open a pull request.",
  "Update the parser and commit the change.",
  "Done means: npm run typecheck and the whole test suite pass, the change is committed on the task's branch, and the result says what changed",
])('warns about a Git clause within other work (%s)', text => {
  expect(beyondAnAgent(text).map(problem => problem.what)).toContain('git commands')
})
