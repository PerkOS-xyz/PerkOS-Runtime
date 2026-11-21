async function prepare({ contents }) {
  await contents.executeJavaScript(`(() => {
    window.perkosTheme.setUseProjectThemes(false)
    window.perkosTheme.choose("retro-pop")
    if (document.documentElement.dataset.theme !== "retro-pop") throw new Error('Screenshot theme did not apply')
  })()`)
}

export default [
  { name: 'home-retro-pop', component: 'ShotHome', query: { shot: 'home' }, prepare, paint: true },
  { name: 'board-retro-pop', component: 'ShotBoard', query: { shot: 'board' }, prepare, paint: true },
  { name: 'themes-retro-pop', component: 'ShotSettings', query: { shot: 'themes' }, prepare, paint: true },
]
