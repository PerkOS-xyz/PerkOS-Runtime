import boardThemes from './board-themes.shot.mjs'

export default boardThemes.map(({ projectTheme: theme }) => {
  const findCard = `
    const label = window.perkosTheme.themes[${JSON.stringify(theme)}].label
    const group = [...document.querySelectorAll('.theme-group')]
      .find(section => section.querySelector('h4')?.textContent === 'Networks')
    const entry = [...(group?.querySelectorAll('.theme-entry') ?? [])]
      .find(tile => tile.getAttribute('aria-label') === label)
    const card = entry?.querySelector('.theme-card')
    if (!card) throw new Error(label + ' theme tile is missing from Networks')
  `

  return {
    name: 'themes-network-' + theme,
    component: 'ShotSettings',
    query: { shot: 'themes' },
    globalTheme: theme,
    async prepare({ contents }) {
      await contents.executeJavaScript(`(async () => {
        ${findCard}
        await Promise.all([...group.querySelectorAll('img')].map(image => image.decode()))
        group.scrollIntoView({ block: 'start' })
        entry.scrollIntoView({ block: 'nearest' })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })()`)
    },
    async check({ contents }) {
      await contents.executeJavaScript(`(() => {
        ${findCard}
        if (card.getAttribute('aria-pressed') !== 'true') {
          throw new Error(label + ' theme tile must be selected')
        }
      })()`)
    },
  }
})
