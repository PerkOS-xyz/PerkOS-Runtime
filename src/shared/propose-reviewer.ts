import type { Bot, Org, Project, RuntimeStatus } from './contract'
import { localReviewerBusiness, matchesReviewerBusiness, reviewBusiness, supportsReview } from './review'

export type ProposedReviewer = Pick<Bot, 'name' | 'runtime' | 'model'> & {
  role: 'Reviewer'
  orgId?: string
  id?: string
}

/** Agents use the computer's full name list, and the business limits which agent can be changed. */
export function proposeReviewer(
  agents: readonly Bot[],
  runtimes: readonly RuntimeStatus[],
  authorRuntime: string | undefined,
  project: Pick<Project, 'orgId' | 'sharedBusiness'>,
  orgs: readonly Pick<Org, 'id' | 'name'>[],
  authorIds: ReadonlySet<string> = new Set(),
): ProposedReviewer | undefined {
  const ready = runtimes.filter(runtime => runtime.state === 'ready' && supportsReview(runtime.id))
  const runtime = ready.find(each => each.id !== authorRuntime) ?? ready[0]
  if (runtime === undefined) return undefined

  const business = reviewBusiness(project, orgs)
  const orgId = localReviewerBusiness(business, orgs)
  const existing = agents.find(agent => agent.role.trim().toLowerCase() === 'reviewer'
    && matchesReviewerBusiness(agent, business, orgs) && !supportsReview(agent.runtime) && !authorIds.has(agent.id))
  const names = new Set(agents.map(agent => agent.name.trim().toLowerCase()))
  let name = existing?.name ?? 'Reviewer'
  if (existing === undefined) {
    for (let number = 2; names.has(name.toLowerCase()); number++) name = `Reviewer ${number}`
  }
  return { ...(existing === undefined ? {} : { id: existing.id }), name, role: 'Reviewer', runtime: runtime.id, model: runtime.defaultModel, ...(orgId === undefined ? {} : { orgId }) }
}
