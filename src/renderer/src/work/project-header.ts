export type ProjectHeaderControl = 'title' | 'progress' | 'task' | 'plan' | 'autoRun' | 'description' | 'chat' | 'settings' | 'folderAndPermissions' | 'changes' | 'checkoutBranch' | 'terminal' | 'knowledge' | 'edit' | 'startReady' | 'lead'

/** Keep the two header rows stable regardless of chat visibility or project settings.
 * Folder, access, reviewer and allowed commands form one settings editor.
 */
export function projectHeaderLayout(options: { chat: boolean; knowledge: boolean; repository: boolean; startReady: boolean }): Record<'row1' | 'row2' | 'settings', ProjectHeaderControl[]> {
  return {
    row1: ['title', 'progress', 'task', 'plan', 'autoRun', ...(options.startReady ? ['startReady' as const] : [])],
    row2: ['description', ...(options.chat ? ['chat' as const] : []), 'settings'],
    settings: ['folderAndPermissions', ...(options.repository ? ['checkoutBranch' as const, 'changes' as const] : []), 'terminal', ...(options.knowledge ? ['knowledge' as const] : []), 'edit', 'lead'],
  }
}
