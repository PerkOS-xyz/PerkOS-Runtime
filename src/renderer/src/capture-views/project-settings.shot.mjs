async function prepare({ contents, view }) {
  const settingsLimits = view === 'project-settings-limits'
  const settingsRouting = view === 'project-settings-routing'
  const settingsBottom = view === 'project-settings-bottom'
  await contents.executeJavaScript(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const settingsButton = () => Array.from(document.querySelectorAll('.project-head button'))
      .find(button => button.textContent === 'Project settings' && button.getClientRects().length)
    if (!settingsButton()) document.querySelector('.project-control-more button')?.click()
    settingsButton()?.click()
    await frame()
    const page = document.querySelector('main[aria-label="Project settings"]')
    if (!page) throw new Error('Project settings did not open')
    const section = ${settingsLimits} ? 'Review and merge' : ${settingsBottom} ? 'Board' : ${settingsRouting} ? 'Routing' : 'Workspace'
    Array.from(page.querySelectorAll('nav button')).find(button => button.textContent === section)?.click()
    await frame()
    if (${settingsBottom}) {
      const limit = page.querySelector('[data-review-limit]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(limit, '8')
      limit.dispatchEvent(new Event('input', { bubbles: true }))
      const content = page.querySelector('.project-settings-content')
      content.scrollTop = content.scrollHeight
    }
    if (${settingsLimits}) {
      const limits = page.querySelector('.project-merge-limits')
      limits.open = true
      limits.scrollIntoView({ block: 'center' })
    }
  })()`)
}

export default ['project-settings', 'project-settings-bottom', 'project-settings-limits', 'project-settings-routing'].map(name => ({
  name, component: 'ShotBoard', query: { shot: 'board' }, prepare, paint: true,
}))
