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
  expect(git).toEqual({ what: 'git commands', instead: 'The app commits, pushes and merges the work itself: ask only for the change.' })
  for (const each of beyondAnAgent('git merge main, redeploy, and confirm by eye')) expect(each.instead).not.toMatch(/takes the screenshots/)
})

it('warns under the task text while it is written', () => {
  expect(renderToStaticMarkup(<AsksTooMuch text="Change the menu." />)).toBe('')
  const markup = renderToStaticMarkup(<AsksTooMuch text="Deploy it to the server." />)
  expect(markup).toContain('This seems to ask the agent for a deploy. A deploy is yours to do: ask for the change, and deploy once it is merged.')
  expect(markup).toContain('role="status"')
})

