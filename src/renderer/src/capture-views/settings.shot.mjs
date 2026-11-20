const voice = '[data-shot-ready] .speech-models [aria-checked="true"]'
const profile = '[data-shot-ready] #computer-name[value]:not([value=""])'

export default [
  { name: 'settings', component: 'ShotSettings' },
  { name: 'themes', component: 'ShotSettings' },
  { name: 'account', component: 'ShotSettings', ready: profile },
  { name: 'voice', component: 'ShotSettings', ready: voice },
  { name: 'settings-models', component: 'ShotSettings', ready: '[data-shot-ready] .models li' },
  { name: 'settings-voice', component: 'ShotSettings', ready: voice },
  { name: 'settings-profile', component: 'ShotSettings', ready: profile },
]
