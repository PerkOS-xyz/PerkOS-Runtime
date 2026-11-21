import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { gitFindPullRequest } from '../src/main/core/git'
import * as git from '../src/main/core/git'
import { githubPullRequests, shipTask, type PullRequests } from '../src/main/core/ship'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-pr-'))
  // This executable validates the lookup arguments, and never contacts GitHub.
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2)
const expected = args[0] === 'repo'
  ? ['repo','view','owner/repo','--json','defaultBranchRef']
  : ['pr','list','--repo','owner/repo','--head','task/menu','--base','trunk','--state',process.env.TEST_PR_STATE ?? 'open','--json','number,url,state,title,headRefOid,headRefName,baseRefName,headRepository,headRepositoryOwner,isCrossRepository']
if (JSON.stringify(args) !== JSON.stringify(expected)) process.exit(9)
console.log(args[0] === 'repo' ? JSON.stringify({defaultBranchRef:{name:'trunk'}}) : process.env.TEST_PRS)
`)
  chmodSync(join(dir, 'gh'), 0o755)
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })

const pr = { number: 42, url: 'https://github.com/owner/repo/pull/42', title: 'Menu', state: 'OPEN', headRefOid: 'a'.repeat(40), headRefName: 'task/menu', baseRefName: 'trunk', isCrossRepository: false, headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'owner' } }
it.each([
  ['open task PR', {}, true],
  ['different head', { headRefName: 'other' }, false],
  ['fork', { isCrossRepository: true }, false],
  ['different repository', { headRepository: { name: 'other' } }, false],
  ['different owner', { headRepositoryOwner: { login: 'other' } }, false],
  ['closed', { state: 'CLOSED' }, false],
  ['merged', { state: 'MERGED' }, false],
  ['different base', { baseRefName: 'main' }, false],
] as const)('discovers %s using host gh', async (_label, change, accepted) => {
  vi.stubEnv('TEST_PRS', JSON.stringify([{ ...pr, ...change }]))
  const found = await gitFindPullRequest(dir, { github: 'owner/repo', branch: 'task/menu' })
  if (accepted) expect(found).toMatchObject({ number: 42, headRefOid: pr.headRefOid })
  else expect(found).toBeUndefined()
})

it('finds a merged pull request by head branch through PullRequests', async () => {
  vi.stubEnv('TEST_PR_STATE', 'merged')
  const merged = { ...pr, state: 'MERGED' }
  vi.stubEnv('TEST_PRS', JSON.stringify([{ ...merged, number: 41, headRefName: 'other' }, merged]))
  const found = await githubPullRequests.find(dir, { github: 'owner/repo', branch: 'task/menu' }, 'merged')
  expect(found).toMatchObject({ number: 42, state: 'MERGED', headRefOid: pr.headRefOid })
})

it('returns nothing when the branch has no merged pull request', async () => {
  vi.stubEnv('TEST_PR_STATE', 'merged')
  vi.stubEnv('TEST_PRS', JSON.stringify([]))
  const found = await githubPullRequests.find(dir, { github: 'owner/repo', branch: 'task/menu' }, 'merged')
  expect(found).toBeUndefined()
})

it.each([true, false])('Approve discovers an existing PR: %s', async exists => {
  vi.spyOn(git, 'gitFresh').mockResolvedValue({ code: 0, stdout: 'approved-head\n', stderr: '' })
  vi.spyOn(git, 'gitExclude').mockResolvedValue()
  vi.spyOn(git, 'gitStatus').mockResolvedValue({ repo: true, branch: 'task/menu', ahead: 1, behind: 0, files: [] })
  vi.spyOn(git, 'gitCommitsAhead').mockResolvedValue(1)
  const push = vi.spyOn(git, 'gitPush').mockResolvedValue({ repo: true, ahead: 0, behind: 0, files: [] })
  const requests: PullRequests = {
    find: vi.fn(async () => exists ? pr : undefined),
    view: vi.fn(async () => undefined),
    open: vi.fn(async () => ({ ...pr, number: 43 })),
  }
  const shipped = await shipTask(dir, { name: 'Menu', prompt: '', branch: 'task/menu', pushRepo: 'owner/repo', pr: undefined }, requests)
  expect(requests.find).toHaveBeenCalledWith(dir, { github: 'owner/repo', branch: 'task/menu' })
  expect(requests.open).toHaveBeenCalledTimes(exists ? 0 : 1)
  expect(push).toHaveBeenCalledTimes(1)
  expect(shipped).toMatchObject({ kind: 'pr', head: 'approved-head', pr: { number: exists ? 42 : 43 } })
})
