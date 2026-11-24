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
    modal.querySelector('.sparky-note-more').click()
    const detail = modal.querySelector('.sparky-note-detail')
    const actions = modal.querySelector('.sparky-note > .sparky-note-actions')
    check(detail?.textContent.includes('Check-in history') && actions?.querySelectorAll('button').length === 2,
      'The selected computer-health question must show expanded details and both actions')
    await Promise.all([modal.querySelector('.sparky-note'), detail].flatMap(node =>
      node.getAnimations().map(animation => animation.finished)))
    const bounds = node => node.getBoundingClientRect().toJSON()
    const inside = rect => rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight
    const dialogBounds = bounds(modal)
    check(inside(dialogBounds) && dialogBounds.width >= 650, 'The question must fit the viewport at a readable width')
    for (const node of [modal, body, detail, actions]) {
      check(node.scrollWidth <= node.clientWidth + 1, 'Horizontal overflow in ' + node.className)
    }
    const bodyBounds = bounds(body)
    check(bounds(detail).left >= bodyBounds.left && bounds(detail).right <= bodyBounds.right,
      'The details must fit within the content pane width')
    body.scrollTop = body.scrollHeight
    if (innerHeight <= 700) check(body.scrollTop > 0, 'Long details must scroll at the smaller viewport')
    const buttons = [...actions.querySelectorAll('button')].map(bounds)
    check(buttons.every(rect => inside(rect) && rect.left >= bodyBounds.left && rect.right <= bodyBounds.right &&
      rect.top >= bodyBounds.top && rect.bottom <= bodyBounds.bottom + 1), 'All actions must be visible at the end of the content')
    check(inside(bounds(close)), 'Close must remain visible while the details scroll')
    const scroll = { top: body.scrollTop, height: body.clientHeight, contentHeight: body.scrollHeight }
    if (${view !== 'home-question-actions'}) body.scrollTop = 0
    return { viewport: { width: innerWidth, height: innerHeight }, dialog: dialogBounds, body: bodyBounds, buttons, scroll }
  })()`)
  await writeArtifact(out + '.layout.json', JSON.stringify(layout, null, 2))
}

export default ['home-question', 'home-question-actions'].map(name => ({
  name, component: 'ShotBoard', query: { shot: 'board', question: 'true' },
  ready: '.question-dialog:modal', prepare, paint: true,
}))
