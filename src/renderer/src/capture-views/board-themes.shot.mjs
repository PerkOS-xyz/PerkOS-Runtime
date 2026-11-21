const themes = ['ethereum', 'base', 'solana', 'robinhood-chain', 'stellar', 'stacks']

export default themes.map(theme => ({
  name: 'board-' + theme, component: 'ShotBoard', query: { shot: 'board' }, projectTheme: theme,
}))
