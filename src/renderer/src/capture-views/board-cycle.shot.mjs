async function prepare({ contents, view }) {
  await contents.executeJavaScript(`(async () => {
    const button = document.querySelector('.project-head button[aria-label="Cycle"]')
    const open = ${view === 'board-cycle-open'}
    if (!button || button.textContent !== 'Cycle 2') throw new Error('Cycle fixture must show the current cycle')
    if (open) button.click()
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const list = document.querySelector('.project-head [role="listbox"][aria-label="Cycle"]')
    if (Boolean(list) !== open) throw new Error('Cycle dropdown is in the wrong state')
    if (list) {
      const bounds = list.getBoundingClientRect()
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
      if (list.querySelectorAll('[role="option"]').length !== 2 || !list.contains(hit)) {
        throw new Error('Cycle dropdown must show both cycles above the board')
      }
    }
  })()`)
}

export default ['closed', 'open'].map(state => ({
  name: `board-cycle-${state}`, component: 'ShotBoard', query: { shot: 'board', cycles: 'true' }, prepare,
}))
