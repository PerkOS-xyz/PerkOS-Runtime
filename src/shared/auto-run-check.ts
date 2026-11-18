/**
 * What would keep a board from running on its own, checked before the person turns that on: nobody to review, a
 * computer that is off, tasks nobody can take, and tasks that ask an agent for what it cannot do. Each problem says
 * what to do about it, so the board is never left starting work that cannot finish.
 */
import type { Project, Task } from './contract'
import { supportsReview } from './review'

/** A computer of the project as the window sees it. */
export interface CheckComputer {
  nodeId: string
  /** How the person knows it, such as "Mac Studio". */
  short: string
  local: boolean
  offline: boolean
  /** `runtime` is what the agent runs on; left out when this window does not know it. */
  agents: ReadonlyArray<{ id: string; name: string; role: string; runtime?: string }>
}

export interface AutoRunProblem {
  /** What is wrong, in one sentence. */
  text: string
  /** What to do about it. */
  fix: string
  /** The tasks it is about, by code. */
  tasks?: string[]
}

type CheckTask = Pick<Task, 'id' | 'name' | 'status' | 'agentId' | 'ownerNode' | 'prompt'> & Partial<Pick<Task, 'code' | 'dispatchState' | 'parents' | 'acceptance'>>

export const APP_OWNS_GIT = 'The app manages branches and commits, pushes and opens the pull request after approval. Agents must never do or ask for these steps, or send work back for them.'

/** What an agent's sandbox does not let it do, as tasks tend to ask for it, and what to ask for instead. */
const BEYOND_AN_AGENT: ReadonlyArray<{ what: string; match: RegExp; instead: string }> = [
  { what: 'git commands', match: /\b(?:git\s+(?:merge|rebase|push|pull|fetch|commit|branch)|gh\s+pr|(?:in|open(?:ing)?|creat(?:e|ing)|updat(?:e|ing)|submit(?:ting)?)\s+(?:(?:a|the)\s+)?(?:pull request|PR)|commit(?:ting)?\s+(?:the\s+)?(?:changes?|work|code)|committed\s+(?:on|to)\s+|push\s+(?:the\s+)?(?:changes?|work|branch))\b/i, instead: APP_OWNS_GIT },
  { what: 'a deploy', match: /\b(re)?deploy(ed|s|ing|ment)?\b/i, instead: 'A deploy is yours to do: ask for the change, and deploy once it is merged.' },
  { what: 'a look at the running app', match: /\b(screenshots?|screen captures?|visual(ly)? (inspection|confirm\w*|check)|by eye|look at the app)\b/i, instead: 'An agent cannot open the app or take a screenshot: ask for the change and a test, and look at it yourself.' },
]

/** What a task's words seem to ask an agent for that it cannot do. */
export interface BeyondAnAgent {
  /** Such as "git commands". */
  what: string
  /** What to ask for instead. */
  instead: string
}

/**
 * @param text - what a task asks for: its prompt, and what it is done when.
 * @returns what it seems to ask an agent for that an agent cannot do; empty when nothing.
 */
export function beyondAnAgent(text: string): BeyondAnAgent[] {
  return BEYOND_AN_AGENT.filter(({ match }) => match.test(text)).map(({ what, instead }) => ({ what, instead }))
}

const named = (tasks: readonly CheckTask[]): string[] => tasks.map(task => task.code ?? task.name)
const isReviewer = (agent: { role: string }): boolean => agent.role.trim().toLowerCase() === 'reviewer'
/** The work service gives a review only to an agent whose runtime can do one; an agent this window knows no runtime of is taken as able. */
const canReview = (agent: { runtime?: string }): boolean => agent.runtime === undefined || supportsReview(agent.runtime)

/**
 * @param project - the project and its review and merge settings.
 * @param tasks - the tasks of the cycle the board shows.
 * @param computers - the project's computers, as this window sees them.
 * @returns what would keep the board from running on its own, the worst first; empty when it is ready.
 */
export function autoRunProblems(project: Pick<Project, 'review' | 'merger'>, tasks: readonly CheckTask[], computers: readonly CheckComputer[]): AutoRunProblem[] {
  const problems: AutoRunProblem[] = []
  const open = tasks.filter(task => task.status === 'Backlog' && task.dispatchState !== 'held')
  const on = computers.filter(computer => !computer.offline)

  if (project.review === 'reviewer') {
    const withRole = on.flatMap(computer => computer.agents.filter(isReviewer).map(agent => ({ computer, agent })))
    const reviewers = withRole.filter(({ agent }) => canReview(agent))
    if (withRole.length === 0) problems.push({ text: 'No reviewer agent is on any computer that is on.', fix: 'Add an agent with the role reviewer, turn on a computer that has one, or choose to review yourself in Project settings.' })
    // The role alone is not enough: every review would end unanswered, with the task waiting for the person.
    else if (reviewers.length === 0) {
      // A reviewer that can, on a computer that is off: turning it on changes nothing else.
      const away = computers.filter(computer => computer.offline && computer.agents.some(agent => isReviewer(agent) && canReview(agent)))
      const how = 'A review runs with no commands and no file writes, which not every subscription can promise.'
      if (away.length > 0) problems.push({ text: 'No reviewer agent that can review is on a computer that is on.', fix: `${how} Turn on ${away.map(computer => computer.short).join(' or ')}, change what a reviewer runs on, or choose to review yourself in Project settings.` })
      // This window sees the computers linked to this one. The work service also reaches a reviewer through another computer.
      else problems.push({
        text: withRole.length === 1 ? `${withRole[0]!.agent.name} is the only reviewer this computer can see, and what it runs on cannot review.` : 'No reviewer this computer can see runs on something that can review.',
        fix: `${how} Change what a reviewer runs on, add a reviewer that runs on something else, or choose to review yourself in Project settings. If a reviewer works on a computer this one reaches only through another, turn the board on anyway.`,
      })
    }
    else {
      // A reviewer never reviews its own work.
      const own = open.filter(task => reviewers.every(({ computer, agent }) => agent.id === task.agentId && computer.nodeId === (task.ownerNode ?? computers.find(each => each.local)?.nodeId)))
      if (own.length > 0) problems.push({ text: `The only reviewer is also the builder of ${own.length === 1 ? 'a task' : `${own.length} tasks`}.`, fix: 'Give those tasks to another agent, or add a second reviewer.', tasks: named(own) })
    }
  }

  if (project.merger !== undefined) {
    const merger = computers.find(computer => computer.nodeId === project.merger!.nodeId)
    if (merger === undefined || merger.offline) problems.push({ text: `${project.merger.name} merges approved work, and that computer is off.`, fix: 'Turn it on, or choose who merges in Project settings.' })
  }

  const away = open.filter(task => task.ownerNode !== undefined && computers.some(computer => computer.nodeId === task.ownerNode && computer.offline))
  for (const computer of computers.filter(each => each.offline)) {
    const theirs = away.filter(task => task.ownerNode === computer.nodeId)
    if (theirs.length > 0) problems.push({ text: `${theirs.length === 1 ? 'A task is' : `${theirs.length} tasks are`} for ${computer.short}, which is off.`, fix: `Turn ${computer.short} on, or give ${theirs.length === 1 ? 'it' : 'them'} to another computer.`, tasks: named(theirs) })
  }

  const nobody = open.filter(task => (task.agentId ?? '') === '' && (task.ownerNode ?? '') === '')
  if (nobody.length > 0) problems.push({ text: `${nobody.length === 1 ? 'A task has' : `${nobody.length} tasks have`} no agent.`, fix: 'Open each one and choose an agent or a computer.', tasks: named(nobody) })

  for (const { what, match, instead } of BEYOND_AN_AGENT) {
    const asking = open.filter(task => match.test(`${task.prompt}\n${task.acceptance ?? ''}`))
    if (asking.length > 0) problems.push({ text: `${asking.length === 1 ? 'A task seems' : `${asking.length} tasks seem`} to ask an agent for ${what}, which it cannot do.`, fix: instead, tasks: named(asking) })
  }

  return problems
}
