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
