export default [
  { name: 'board-idle-builders', component: 'ShotBoard', query: { shot: 'board', idleBuilders: 'true' }, ready: '[data-shot-ready] .board-builder-idle' },
  { name: 'board-blocked-waits', component: 'ShotBoard', query: { shot: 'board', idleBuilders: 'true', blockedWaits: 'true' }, ready: '[data-shot-ready] .board-builder-idle' },
  { name: 'home-idle-builders', component: 'ShotHome', query: { shot: 'home', idleBuilders: 'true' }, ready: '[data-shot-ready] .builder-idle-notice' },
]
