/**
 * Conversation ids, shared by the core and the window. An agent's own chat is
 * kept under the agent's id; a project's chat and each agent's chat inside a
 * project are kept under ids built here.
 */

/**
 * @param projectId - project id.
 * @param botId - an agent, for that agent's chat inside the project; none for the project chat.
 * @returns the conversation id.
 */
export function projectChatId(projectId: string, botId?: string): string {
  return botId === undefined ? `project-${projectId}` : `project-${projectId}-${botId}`
}

/** A chat line the app or Sparky wrote, as opposed to one somebody said: only these are put together when they repeat. */
interface Line { role: 'user' | 'assistant'; content: string; at: number; source?: string }
const fromTheApp = (line: Line): boolean => line.role === 'assistant' && (line.source === 'Sparky' || line.source === 'PerkOS Runtime')

/**
 * @returns whether a line of a project chat is activity: something the app or Sparky wrote about the work (a merge,
 * a retry, a send back), as opposed to something somebody said in the conversation.
 */
export const isActivity = (line: { role: 'user' | 'assistant'; source?: string }): boolean => fromTheApp({ content: '', at: 0, ...line })

/**
 * Show a line the app repeats in a row once, with how many times it said it and the time of the last one.
 * "Sparky reviews it again" five times for the same task is one line, not five.
 * @param lines - a conversation, oldest first.
 */
export function groupRepeats<T extends Line>(lines: readonly T[]): T[] {
  const shown: Array<{ line: T; times: number }> = []
  for (const line of lines) {
    const last = shown.at(-1)
    if (last !== undefined && fromTheApp(line) && fromTheApp(last.line) && last.line.content === line.content && last.line.source === line.source) {
      last.line = line
      last.times += 1
    } else shown.push({ line, times: 1 })
  }
  return shown.map(({ line, times }) => times === 1 ? line : { ...line, content: `${line.content} (${times} times)` })
}

