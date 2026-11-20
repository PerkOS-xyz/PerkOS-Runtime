import { readDesk } from '../../shared/desks'
import { DeskWizard } from './desks/DeskWizard'

const descriptor = readDesk({
  id: 'studio',
  name: 'Studio',
  format: 1,
  version: 1,
  tier: 'public',
  description: 'A desk for design projects.',
  seats: [{ id: 'builder', name: 'Builder', role: 'builder', optional: true }],
  steps: [
    { id: 'project', title: 'The project', questions: [{ id: 'name', kind: 'text', fills: 'project.name', label: 'What do we call this project?' }] },
    { id: 'team', title: 'The team', questions: [{ id: 'builder-seat', kind: 'seat', seat: 'builder' }] },
  ],
  theme: {
    name: 'Midnight blue',
    scheme: 'dark',
    version: 1,
    tokens: {
      '--bg-rgb': '#101727',
      '--bg-raised-rgb': '#1e2940',
      '--surface-hover-rgb': '#334461',
      '--line-strong': '#566a8f',
      '--ember-rgb': '#8fb5ff',
      '--logo-start-rgb': '#899fff',
      '--logo-end-rgb': '#65d4ec',
    },
  },
})
const getDesk = async () => descriptor

export function ShotDeskWizard() {
  return (
    <main className="stage">
      <DeskWizard deskId={descriptor.id} getDesk={getDesk}
        org={{ id: 'studio', name: 'Studio', createdAt: 1, isDefault: true }}
        bots={[]} runtimes={[]} seed={{ name: 'Portfolio refresh' }}
        onCreated={() => {}} onClose={() => {}} />
    </main>
  )
}
