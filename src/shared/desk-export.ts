import type { Bot, Project } from './contract'
import { DESK_COLUMNS_FORMAT, DESK_FORMAT, isPortableDesk, readDesk, type Desk, type DeskExportOptions, type DeskQuestion, type DeskStep } from './desks'
import { withoutUnseen } from './unseen'

interface DeskExport {
  project: Project
  origin?: Desk
  options?: DeskExportOptions
  agents: readonly Pick<Bot, 'id' | 'name' | 'role' | 'instructions'>[]
}

const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '')
const clip = (value: string, limit: number): string => withoutUnseen(value.trim().slice(0, limit)).trim()
const line = (value: string, limit: number): string => clip(withoutUnseen(value).replace(/\s+/g, ' '), limit)

function uniqueId(base: string, used: Set<string>): string {
  let id = base.slice(0, 40)
  for (let number = 2; used.has(id); number++) {
    const suffix = '-' + number
    id = base.slice(0, 40 - suffix.length) + suffix
  }
  used.add(id)
  return id
}

function exportSteps(origin: Desk | undefined, seats: Desk['seats'], seatIds: ReadonlyMap<string, string>): DeskStep[] {
  const steps: DeskStep[] = origin?.steps.map(step => ({
    ...step,
    questions: step.questions.flatMap((question): DeskQuestion[] => {
      if (question.kind !== 'seat') return [question]
      const seat = seatIds.get(question.seat)
      return seat === undefined ? [] : [{ ...question, seat }]
    }),
  })) ?? [{
    id: 'project', title: 'The project', questions: [
      { id: 'name', kind: 'text', fills: 'project.name', label: 'Project name' },
      { id: 'goal', kind: 'long-text', fills: 'project.goal', label: 'Project goal' },
      { id: 'folder', kind: 'folder', fills: 'project.folder', label: 'Working folder' },
    ],
  }]
  const used = new Set(steps.flatMap(step => [step.id, ...step.questions.map(question => question.id)]))
  const questions = steps.flatMap(step => step.questions)
  const additions = seats.filter(seat => !questions.some(question => question.kind === 'seat' && question.seat === seat.id))
    .map((seat): DeskQuestion => ({ id: uniqueId('seat-' + seat.id, used), kind: 'seat', seat: seat.id }))
  const preferred = steps.filter((_, index) => origin?.steps[index]?.questions.some(question => question.kind === 'seat'))
  for (const question of additions) {
    let step = preferred.find(each => each.questions.length < 10)
    if (step === undefined && steps.length < 6) {
      step = { id: uniqueId('team', used), title: 'The team', questions: [] }
      steps.push(step)
      preferred.push(step)
    }
    step ??= steps.find(each => each.questions.length < 10)
    step?.questions.push(question)
  }
  return steps.filter(step => step.questions.length > 0)
}

export function deskFromProject({ project, origin = project.desk?.descriptor, agents, options }: DeskExport): Desk {
  const name = line(project.name, 60) || 'Desk'
  const description = line(project.goal, 300) || 'A desk made from ' + name + '.'
  const team = project.team ?? []
  const privateIds = new Set([...agents.map(agent => agent.id), ...team.flatMap(seat => [seat.agentId, seat.nodeId])])
  if (options?.asUpdate === true) {
    const installed = project.desk?.descriptor
    if (installed === undefined || !isPortableDesk(installed) || installed.seats.some(seat => privateIds.has(seat.id))) {
      throw new Error('Choose a standalone Desk to export its next version.')
    }
    if (options.includeInstructions !== true && installed.seats.some(seat => seat.instructions !== undefined)) {
      throw new Error('Select Include agent instructions to preserve this Desk’s template instructions in its next version.')
    }
    return readDesk({ ...installed, name, description, version: installed.version + 1 })
  }
  const used = new Set([...privateIds, ...team.map(seat => seat.seat), ...(origin?.seats.map(seat => seat.id) ?? [])])
  const seatIds = new Map<string, string>()
  const includeInstructions = options === undefined || options.includeInstructions === true
  const defaults: Desk['seats'] = origin?.seats ?? [{ id: 'builder', role: 'builder', name: 'Builder' }]
  const fallback = options === undefined ? defaults : defaults.map(seat => {
    const id = privateIds.has(seat.id) ? uniqueId(slug(seat.role) || 'seat', used) : seat.id
    seatIds.set(seat.id, id)
    return { id, role: seat.role, name: seat.name, optional: seat.optional, instructions: includeInstructions ? seat.instructions : undefined }
  })
  const seats = team.length === 0 ? fallback : team.map(seat => {
    const template = origin?.seats.find(each => each.id === seat.seat)
    const agent = agents.find(each => each.id === seat.agentId)
    const role = line(seat.role, 40) || 'builder'
    const id = privateIds.has(seat.seat) || !/^[a-z][a-z0-9-]{0,39}$/.test(seat.seat)
      ? uniqueId(slug(role) || 'seat', used)
      : seat.seat
    seatIds.set(seat.seat, id)
    const name = line(template?.name ?? agent?.name ?? seat.agentName, 60)
    const instructions = !includeInstructions ? undefined : agent === undefined ? template?.instructions : clip(withoutUnseen(agent.instructions)
      .replace(/[^\S\r\n]{40,}/g, ' ').replace(/(\r?\n[ \t]*){4,}/g, '\n\n'), 8000)
    return { id, role, name: name && name.toLowerCase() !== 'sparky' ? name : 'Team member', optional: template?.optional, instructions: instructions || undefined }
  })
  const columns = origin?.columns?.map(column => {
    if (column.seat === undefined) return column
    const seat = seatIds.get(column.seat)
    if (seat === undefined) throw new Error(`Cannot export ${column.label}: its assigned seat is missing.`)
    return { ...column, seat }
  })
  const questionIds = options === undefined && columns === undefined ? new Map(seats.map(seat => [seat.id, seat.id])) : seatIds
  return readDesk({
    id: slug(project.name).slice(0, 40) || 'desk',
    format: columns === undefined ? DESK_FORMAT : DESK_COLUMNS_FORMAT,
    columns,
    version: 1,
    tier: 'public',
    name,
    description,
    seats,
    steps: exportSteps(origin, seats, questionIds),
    sparky: origin?.sparky,
    home: origin?.home,
    theme: typeof project.theme === 'object' ? project.theme : undefined,
  })
}
