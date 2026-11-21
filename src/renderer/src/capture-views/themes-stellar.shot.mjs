async function prepare({ contents }) {
  await contents.executeJavaScript(`(async () => {
    const card = document.querySelector('.theme-card[aria-label="Stellar theme"]')
    if (!card) throw new Error('Stellar theme tile is missing')
    await card.querySelector('img').decode()
    card.parentElement.scrollIntoView({ block: 'nearest' })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })()`)
}

async function check({ contents }) {
  await contents.executeJavaScript(`(() => {
    const card = document.querySelector('.theme-card[aria-label="Stellar theme"]')
    const notices = card?.nextElementSibling
    if (card?.getAttribute('aria-pressed') !== 'true' || !notices?.matches('.theme-notices')) {
      throw new Error('Stellar theme must be selected with its notices visible')
    }
  })()`)
}

export default [
  { name: 'themes-stellar', component: 'ShotSettings', query: { shot: 'themes' }, prepare, globalTheme: 'stellar', check },
]
