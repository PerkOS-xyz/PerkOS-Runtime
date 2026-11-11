/**
 * What the operating system tells the person, decided without Electron so it
 * can be tested: work ready for review and the lead Sparky's questions, on
 * every computer of a project. The computer that links the others (the
 * person's own) tells about all of them; any other tells about its own.
 */
import type { CoordinationMessage, Task } from '../shared/contract'

export interface Notice {
  key: string
  title: string
  body: string
  projectId: string
}

/** Remembers what was told, so each thing is told once, and nothing that was already waiting when the app started. */
export class Told {
  private readonly keys = new Set<string>()
  private readonly seeded = new Set<string>()

  /** @returns whether the key is new; a key seen first while seeding is never told. */
  first(key: string, seeding: boolean): boolean {
    if (this.keys.has(key)) return false
    this.keys.add(key)
    if (this.keys.size > 2000) this.keys.delete(this.keys.values().next().value as string)
    if (seeding) this.seeded.add(key)
    return !seeding
  }

  /** Forget a key, so the same thing waiting again is told again. */
  forget(key: string): void {
    this.keys.delete(key)
  }
}

/**
 * @param input.projectName - the project.
 * @param input.tasks - its board.
 * @param input.self - this computer's id.
 * @param input.hub - this computer links others: it tells about every computer's work.
 * @param input.told - what was told before.
 * @param input.seeding - the first look after starting: nothing is told, only remembered.
 * @returns the notices to show now.
 */
export function reviewNotices(input: { projectId: string; projectName: string; tasks: readonly Task[]; self: string; hub: boolean; told: Told; seeding: boolean }): Notice[] {
  const { projectId, projectName, tasks, self, hub, told, seeding } = input
  const notices: Notice[] = []
  for (const task of tasks) {
    if (task.reviewNotice?.startsWith('Needs a manual merge on GitHub:') || task.reviewNotice?.startsWith('Waiting for you:') || task.reviewNotice?.startsWith('Merged by PerkOS Runtime')) {
      const notice = task.reviewNotice
      const automaticKey = `merge:${task.id}:${notice}`
      if ((hub || task.ownerNode === self) && told.first(automaticKey, seeding)) notices.push({ key: automaticKey, projectId, title: task.name, body: notice })
      continue
    }
    const key = `review:${task.id}`
    const ready = task.status === 'Review' && task.result !== undefined && task.dispatchState === undefined
    if (!ready) {
      told.forget(key)
      continue
    }
    if (!hub && task.ownerNode !== undefined && task.ownerNode !== self) continue
    if (!told.first(key, seeding)) continue
    const where = task.ownerNode !== undefined && task.ownerNode !== self && task.ownerName !== undefined ? ` on ${task.ownerName}` : ''
    notices.push({ key, projectId, title: `${task.agentName ?? 'An agent'}${where} finished ${task.name}`, body: `${projectName}: ready for your review.` })
  }
  return notices
}

/** @returns notices for the lead Sparky's questions to the person that were not told yet. */
export function questionNotices(input: { projectId: string; projectName: string; messages: readonly CoordinationMessage[]; self: string; hub: boolean; told: Told; seeding: boolean }): Notice[] {
  const { projectId, projectName, messages, self, hub, told, seeding } = input
  return messages.flatMap(message => {
    if (message.to !== 'person' || message.ok === true) return []
    if (!hub && message.from !== self) return []
    const key = `question:${message.id}`
    if (!told.first(key, seeding)) return []
    return [{ key, projectId, title: `Sparky needs you in ${projectName}`, body: message.text.slice(0, 240) }]
  })
}
