const voice = '[data-shot-ready] .speech-models [aria-checked="true"]'
const profile = '[data-shot-ready] #profile-name[value]:not([value=""])'

export default [
  { name: 'settings', component: 'ShotSettings', ready: '[data-shot-ready] button[aria-label="Global theme"]' },
  { name: 'themes', component: 'ShotSettings' },
  { name: 'account', component: 'ShotSettings', ready: profile },
  { name: 'voice', component: 'ShotSettings', ready: voice },
  { name: 'settings-computer', component: 'ShotSettings', ready: '[data-shot-ready] .computer-load-card[data-measured="true"]' },
  { name: 'settings-computer-held', component: 'ShotSettings', ready: '[data-shot-ready] .computer-pressure-notice' },
  { name: 'settings-models', component: 'ShotSettings', ready: '[data-shot-ready] .models li' },
  { name: 'settings-voice', component: 'ShotSettings', ready: voice },
  { name: 'settings-profile', component: 'ShotSettings', ready: profile },
]
