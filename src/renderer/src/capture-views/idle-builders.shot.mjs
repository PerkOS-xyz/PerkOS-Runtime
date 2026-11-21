const ready = '[data-shot-ready] .builder-idle-notice'

export default [
  { name: 'board-idle-builders', component: 'ShotBoard', query: { shot: 'board', idleBuilders: 'true' }, ready },
  { name: 'home-idle-builders', component: 'ShotHome', query: { shot: 'home', idleBuilders: 'true' }, ready },
]
