async function prepare({ contents }) {
  await contents.executeJavaScript(`(async () => {
    const card = document.querySelector('.theme-card[aria-label="Stellar theme"]')
    if (!card) throw new Error('Stellar theme tile is missing')
    card.click()
    await card.querySelector('img').decode()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const notices = card.nextElementSibling
    if (card.getAttribute('aria-pressed') !== 'true' || !notices?.matches('.theme-notices')) {
      throw new Error('Stellar theme must be selected with its notices visible')
    }
    card.parentElement.scrollIntoView({ block: 'nearest' })
  })()`)
}

export default [
  { name: 'themes-stellar', component: 'ShotSettings', query: { shot: 'themes' }, prepare, paint: true },
]
