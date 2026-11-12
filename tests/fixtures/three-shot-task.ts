import type { Task } from '../../src/shared/contract'

export const threeShotTask = {
  id: 'three-shot-task', projectId: 'project', name: 'Layout', prompt: 'Check it',
  status: 'Review', priority: 'Medium',
  proof: [
    { name: 'board.png', width: 1280, height: 800 },
    { name: 'dialog.png', width: 1440, height: 900 },
    { name: 'chat.png', width: 1024, height: 768 },
  ].map((image, index) => ({
    status: 'passed', label: `Shot ${index + 1}`, at: index + 1,
    image: { ...image, id: String(index + 1).repeat(64), data: `SECRET_IMAGE_DATA_${index}` },
  })),
} as unknown as Task
