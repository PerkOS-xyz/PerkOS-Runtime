// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { LookAfterMerge } from '../src/renderer/src/work/Dialogs'

const image = id => ({ id, name: `${id}.png`, width: 1280, height: 800 })
const proof = [
  { status: 'passed', label: 'Tests', command: 'npm test', at: 1 },
  { status: 'passed', label: 'Screenshot 1', command: 'npm run shot', at: 1, image: image('one') },
  { status: 'failed', label: 'Screenshot 2', command: 'npm run shot', at: 1 },
  { status: 'passed', label: 'Screenshot 3', command: 'npm run shot', at: 1, image: image('three') },
]

it('shows the look in the task dialog with the reviewer and the screenshot thumbnails', () => {
  const html = renderToStaticMarkup(<LookAfterMerge taskId="t" look={{ note: 'Open the board at 800 px.', reviewer: 'Reviewer', at: 1 }} proof={proof} />)
  expect(html).toContain('To look at after the merge')
  expect(html).toContain('From Reviewer')
  expect(html).toContain('Open the board at 800 px.')
  expect(html).toContain('one.png')
  expect(html).toContain('three.png')
  expect(html.match(/class="proof-shot"/g)).toHaveLength(2)
})

it('shows the part whenever the task has a look, also while the merge waits for the person', () => {
  const dialog = readFileSync(join(process.cwd(), 'src/renderer/src/work/Dialogs.tsx'), 'utf8')
  expect(dialog).toContain('{task?.lookAfterMerge !== undefined && <LookAfterMerge taskId={task.id} look={task.lookAfterMerge} proof={task.proof} />}')
})
