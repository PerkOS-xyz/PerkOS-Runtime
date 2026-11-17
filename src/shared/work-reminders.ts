/** The project's reminder clock. Empty work clears it, including between reminders. */
export interface ReminderState { sentAt: number; reminders: number }

export function workReminder(now: number, waiting: number, previous?: ReminderState): { due: boolean; state: ReminderState | undefined } {
  if (waiting === 0) return { due: false, state: undefined }
  if (previous === undefined) return { due: true, state: { sentAt: now, reminders: 0 } }
  if (now - previous.sentAt < (previous.reminders === 0 ? 15 : 30) * 60_000) return { due: false, state: previous }
  return { due: true, state: { sentAt: now, reminders: previous.reminders + 1 } }
}
