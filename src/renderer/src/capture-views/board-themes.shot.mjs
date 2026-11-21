const themes = ['ethereum', 'base', 'solana', 'robinhood-chain', 'stellar', 'stacks']

async function prepare({ contents, view }) {
  const theme = JSON.stringify(view.slice('board-'.length))
  await contents.executeJavaScript(`(() => {
    window.perkosTheme.setUseProjectThemes(false)
    window.perkosTheme.choose(${theme})
    if (document.documentElement.dataset.theme !== ${theme}) throw new Error('Board theme did not apply')
  })()`)
}

export default themes.map(theme => ({
  name: 'board-' + theme, component: 'ShotBoard', query: { shot: 'board' }, prepare, paint: true,
}))
