import type { HomeSummary, PerkosApi } from '../../shared/contract'
import type { StatFacts } from '../../shared/stats'
import { RecapCard } from './home/RecapCard'

const hour = 3_600_000
const project = { projectId: 'runtime', orgId: 'perkos', name: 'Runtime changes', total: 24, done: 21, doneToday: 21, review: 3, working: 0, agentIds: [], at: 0 }
const computers = [{ id: 'here', name: 'PerkOS' }, { id: 'mini', name: 'Mac mini' }, { id: 'studio', name: 'Mac Studio' }]
const waiting: HomeSummary['review'] = [
  { taskId: 'task-22', code: 'TASK-22', name: 'Check the paired phone layout', projectId: project.projectId, orgId: project.orgId, reason: 'Ready for your review', ownerNode: 'mini', since: Date.now() - 2 * hour, action: 'open' },
  { taskId: 'task-23', code: 'TASK-23', name: 'Ship the activity report', projectId: project.projectId, orgId: project.orgId, reason: 'Ready to merge', ownerNode: 'studio', since: Date.now() - hour, action: 'open-pull-request', pr: 'https://github.com/example/runtime/pull/23' },
]
const facts = ({ from, to }: { from: number; to: number }): StatFacts => ({
  nodeId: 'here', nodeName: 'PerkOS', from, to,
  projects: [{ id: project.projectId, name: project.name }], agents: [], steps: [], reviews: [], tasks: [],
  done: Array.from({ length: 21 }, (_, index) => ({
    taskId: String(index), projectId: project.projectId, name: 'Finish a runtime task',
    at: to - 1000 * index, ownerNode: computers[index < 9 ? 0 : index < 15 ? 1 : 2]!.id,
  })),
  held: [{ projectId: project.projectId, ms: 35 * 60_000, limit: 5 }],
})

if (new URLSearchParams(location.search).get('shot') === 'home') {
  window.perkos = {
    recap: { seen: async () => Date.now() - 6 * hour, markSeen: async () => Date.now() },
    stats: { get: async (range: { from: number; to: number }) => facts(range) },
    nodes: {
      self: async () => computers[0],
      list: async () => computers.slice(1).map(computer => ({ ...computer, state: 'offline' })),
    },
  } as unknown as PerkosApi
}

export function ShotHome() {
  return <main className="stage overview" data-shot-ready><div className="overview-scroll">
    <section className="home-pick">
      <RecapCard projects={[project]} waiting={waiting} onOpenProject={() => {}} onOpenNodes={() => {}} onOpenProjectSettings={() => {}} />
    </section>
  </div></main>
}
