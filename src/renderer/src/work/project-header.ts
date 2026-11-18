export type ProjectHeaderControl = 'title' | 'progress' | 'needsYou' | 'task' | 'plan' | 'autoRun' | 'description' | 'chat' | 'maximize' | 'settings' | 'changes' | 'checkoutBranch' | 'terminal' | 'knowledge' | 'edit' | 'startReady' | 'lead'

/**
 * Keep what the person does with the board in the header: adding and planning tasks, running them, and the views
 * of the project. What is done once in a while, such as changing its name and goal, and the computer's context go
 * in Project settings.
 */
export function projectHeaderLayout(options: { chat: boolean; maximize?: boolean; knowledge: boolean; repository: boolean; startReady: boolean; /** False on a paired phone or browser, which the computer refuses a terminal. */ terminal?: boolean }): Record<'row1' | 'row2' | 'settings', ProjectHeaderControl[]> {
  return {
    row1: ['title', 'progress', 'needsYou', 'task', 'plan', 'autoRun', ...(options.startReady ? ['startReady' as const] : [])],
    row2: ['description', ...(options.repository ? ['changes' as const] : []), ...(options.terminal === false ? [] : ['terminal' as const]), ...(options.knowledge ? ['knowledge' as const] : []), ...(options.chat ? ['chat' as const] : []), ...(options.maximize ? ['maximize' as const] : []), 'settings'],
    settings: ['edit', ...(options.repository ? ['checkoutBranch' as const] : []), 'lead'],
  }
}
