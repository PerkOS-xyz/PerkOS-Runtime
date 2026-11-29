async function prepare({ contents, view }) {
  await contents.executeJavaScript(`(async () => {
    const button = document.querySelector('.topbar .project-notifications-button')
    const tabs = document.querySelector('.desk-center-tabs')
    const status = document.querySelector('.board-builder-idle')
    const columns = document.querySelector('.board-columns')
    if (!button || button.textContent !== '37' || !status || !columns || tabs?.nextElementSibling !== status || status.nextElementSibling !== columns) {
      throw new Error('Notifications fixture must show 37 items and have the status line between the tabs and columns')
    }
    if (${view === 'board-notifications-open'}) button.click()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const panel = document.querySelector('.project-notifications-panel:popover-open')
    if (${view === 'board-notifications-open'}) {
      if (!panel || panel.querySelectorAll('.sparky-note').length !== 37 || panel.scrollHeight <= panel.clientHeight) {
        throw new Error('Notifications panel must open with a scrollable list of 37 notices')
      }
      const bounds = panel.getBoundingClientRect()
      if (bounds.top < button.getBoundingClientRect().bottom || bounds.left < 0 || bounds.right > innerWidth || bounds.bottom > innerHeight) {
        throw new Error('Notifications panel must fit below the bell')
      }
      await Promise.all([...panel.querySelectorAll('.sparky-note')].flatMap(row => row.getAnimations().map(animation => animation.finished)))
    } else if (panel) throw new Error('Notifications panel must start closed')
  })()`)
}

export default ['closed', 'open'].map(state => ({
  name: `board-notifications-${state}`,
  component: 'ShotBoard',
  query: { shot: 'board', notifications: 'true' },
  ready: '[data-shot-ready] .topbar .project-notifications-button[aria-label="37 items need you"]',
  prepare,
}))
