import { deskCard, readDesk } from '../../shared/desks'
import { DeskPicker, DeskWizard } from './desks/DeskWizard'
import snapshot from '../../main/plugins/desks/public-snapshot.json'
import theme from './shot-desk-theme.json'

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
  theme,
})
const getDesk = async () => descriptor

const getCatalogue = async () => ({ desks: snapshot.desks.map(file => deskCard(readDesk(file))), offlineSince: snapshot.readAt })

export function ShotDeskPicker() {
  return <main className="stage"><DeskPicker getCatalogue={getCatalogue} onPick={() => {}} onBlank={() => {}} onClose={() => {}} /></main>
}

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
