async function prepare({ contents, out, view, writeArtifact }) {
  const layout = await contents.executeJavaScript(`(async () => {
    const modal = document.querySelector('.question-dialog:modal')
    const body = modal?.querySelector('.question-dialog-body')
    const close = modal?.querySelector('.dialog-actions button')
    const bell = document.querySelector('.project-notifications-button')
    const check = (ok, message) => { if (!ok) throw new Error(message) }
    check(modal && body && close && bell, 'The selected question must open as a native modal over the board')
    check(document.activeElement === close, 'Initial focus must be on Close')
    bell.focus()
    check(modal.contains(document.activeElement), 'Background controls must not take focus')
    const toggle = modal.querySelector('.sparky-note-more')
    check(toggle, 'The selected computer-health question must offer details')
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click()
    // React commits the toggle after the click handler returns.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const detail = modal.querySelector('.sparky-note-detail')
    const actions = modal.querySelector('.sparky-note > .sparky-note-actions')
    check(detail?.textContent.includes('Check-in history'), 'The selected computer-health question must show its expanded check-in history')
    const update = actions?.querySelector('.sparky-note-primary')
    const done = actions?.querySelector('button[aria-label="Done"]')
    check(update?.textContent === 'Keep this computer on the latest Runtime' && done,
      'The computer-health question must offer its Runtime update and Done actions')
    await Promise.all([modal.querySelector('.sparky-note'), detail].flatMap(node =>
      node.getAnimations().map(animation => animation.finished)))
    const bounds = node => node.getBoundingClientRect().toJSON()
    const inside = rect => rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
    const dialogBounds = bounds(modal)
    check(inside(dialogBounds) && dialogBounds.width >= 650, 'The question must fit the viewport at a readable width')
    const widths = [modal, body, detail, actions].map(node => ({
      element: node.className, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
    }))
    for (const { element, clientWidth, scrollWidth } of widths) {
      check(scrollWidth <= clientWidth + 1, 'Horizontal overflow in ' + element)
    }
    const bodyBounds = bounds(body)
    check(bounds(detail).left >= bodyBounds.left && bounds(detail).right <= bodyBounds.right,
      'The details must fit within the content pane width')
    body.scrollTop = body.scrollHeight
    if (innerHeight <= 700) check(body.scrollTop > 0, 'Long details must scroll at the smaller viewport')
    const buttons = [...actions.querySelectorAll('button')].map(bounds)
    check(buttons.every(rect => inside(rect) && rect.left >= bodyBounds.left && rect.right <= bodyBounds.right &&
      rect.top >= bodyBounds.top && rect.bottom <= bodyBounds.bottom + 1), 'All actions must be visible at the end of the content')
    const closeBounds = bounds(close)
    check(inside(closeBounds), 'Close must remain visible while the details scroll')
    const scroll = { top: body.scrollTop, height: body.clientHeight, contentHeight: body.scrollHeight }
    if (${view !== 'home-question-actions'}) body.scrollTop = 0
    return { viewport: { width: innerWidth, height: innerHeight }, dialog: dialogBounds, body: bodyBounds,
      buttons, close: closeBounds, widths, scroll }
  })()`)
  await writeArtifact(out + '.layout.json', JSON.stringify(layout, null, 2))
}

export default ['home-question', 'home-question-actions'].map(name => ({
  name, component: 'ShotBoard', query: { shot: 'board', question: 'true' },
  ready: '.question-dialog:modal', prepare, paint: true,
}))
