export default [
  { name: 'project-merge-stall', component: 'ShotBoard', query: { shot: 'project-merge-stall' } },
  { name: 'project-merge-stall-needs-you', component: 'ShotBoard', query: { shot: 'project-merge-stall', notifications: 'true' } },
  { name: 'board-merge-turn', component: 'ShotBoard', query: { shot: 'board', mergeTurn: 'true' } },
  { name: 'board-merge-train', component: 'ShotBoard', query: { shot: 'board', mergeTrain: 'true' } },
  { name: 'board-merge-overrun', component: 'ShotBoard', query: { shot: 'board', mergeOverrun: 'true' } },
  { name: 'board-merge-conflict', component: 'ShotBoard', query: { shot: 'board', mergeConflict: 'true' } },
  { name: 'board-merge-sensitive', component: 'ShotBoard', query: { shot: 'board', mergeSensitive: 'true' } },
  { name: 'board-merge-send-back', component: 'ShotBoard', query: { shot: 'board', mergeSendBack: 'true' } },
]
