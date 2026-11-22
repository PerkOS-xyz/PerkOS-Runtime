import type { Task, TaskReview } from './contract'

const WEEK = 7 * 24 * 60 * 60 * 1000
type LearningNote = { text: string; at: number }
type LearningTask = Pick<Task, 'status' | 'statusAt' | 'updatedAt' | 'reviewRounds' | 'sendBackNotes'>
  & { reviews?: readonly Pick<TaskReview, 'state'>[] }

/** Compare completed tasks from the same project in the weeks around each note. */
export function learningEffect(notes: readonly LearningNote[], tasks: readonly LearningTask[], now: number) {
  const finished = tasks.filter(task => task.status === 'Done').map(task => ({
    at: task.statusAt ?? task.updatedAt,
    sentBack: (task.reviewRounds ?? 0) > 0 || (task.sendBackNotes?.length ?? 0) > 0
      || task.reviews?.some(review => review.state === 'sent back') === true,
  }))

  return notes.map(note => {
    const before = { finished: 0, sentBack: 0 }
    const after = { finished: 0, sentBack: 0 }
    for (const task of finished) {
      if (task.at > now || task.at === note.at || Math.abs(task.at - note.at) > WEEK) continue
      const side = task.at < note.at ? before : after
      side.finished++
      if (task.sentBack) side.sentBack++
    }
    return { ...note, before, after, enough: before.finished >= 5 && after.finished >= 5 }
  })
}
