const ready = '[data-shot-ready] .sparky-waiting'

export default [
  { name: 'home-sparky-timeout', component: 'ShotHome', ready: '[data-shot-ready] .msg.assistant .link-button' },
  { name: 'home-sparky-recovery', component: 'ShotHome', ready },
  { name: 'project-sparky-recovery', component: 'ShotBoard', ready },
]
