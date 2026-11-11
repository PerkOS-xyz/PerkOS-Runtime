export type ProjectHeaderControl = 'title' | 'progress' | 'task' | 'plan' | 'autoRun' | 'description' | 'chat' | 'settings' | 'changes' | 'checkoutBranch' | 'terminal' | 'knowledge' | 'edit' | 'startReady' | 'lead'

/** Keep project actions in the header and computer context in settings. */
export function projectHeaderLayout(options: { chat: boolean; knowledge: boolean; repository: boolean; startReady: boolean }): Record<'row1' | 'row2' | 'settings', ProjectHeaderControl[]> {
  return {
    row1: ['title', 'progress', 'task', 'plan', 'autoRun', ...(options.startReady ? ['startReady' as const] : [])],
    row2: ['description', ...(options.repository ? ['changes' as const] : []), 'terminal', ...(options.knowledge ? ['knowledge' as const] : []), 'edit', ...(options.chat ? ['chat' as const] : []), 'settings'],
    settings: [ ...(options.repository ? ['checkoutBranch' as const] : []), 'lead'],
  }
}
