async function prepare({ contents }) {
  await contents.executeJavaScript(`new Promise((resolve, reject) => {
    const panel = document.querySelector('.devices-mcp')
    const open = panel?.querySelector('button')
    if (!open) return reject(new Error('Agent pairing button missing'))
    const observer = new MutationObserver(() => {
      if (panel.querySelector('pre')) { observer.disconnect(); resolve() }
    })
    observer.observe(panel, { childList: true, subtree: true })
    open.click()
  })`)
}

async function prepareInvitation({ contents, view }) {
  const step = JSON.stringify(view)
  await contents.executeJavaScript(`(async () => {
    const wait = async selector => {
      for (let tick = 0; tick < 150; tick++) {
        const element = document.querySelector(selector)
        if (element) return element
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error('Computer invitation capture missing ' + selector)
    }
    const trigger = [...document.querySelectorAll('.devices button')].find(button => button.textContent === 'Invite a computer')
    if (!trigger) throw new Error('Invitation entry is missing')
    trigger.click()
    const form = await wait('.link-permission-form')
    const choice = index => form.querySelectorAll('input[type="radio"]')[index].click()
    if (${step} === 'device-invite-permission') {
      choice(0)
      form.scrollIntoView({ block: 'nearest' })
      return
    }
    choice(1)
    const project = await wait('.invite-guest select')
    form.querySelector('.invite-guest input[type="checkbox"]').click()
    project.value = 'runtime'
    project.dispatchEvent(new Event('change', { bubbles: true }))
    const actions = form.querySelectorAll('.invite-guest fieldset')[1]
    actions.querySelectorAll('input')[0].click()
    await new Promise(resolve => requestAnimationFrame(resolve))
    actions.querySelectorAll('input')[1].click()
    const limit = form.querySelector('input[type="number"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(limit, '10')
    limit.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(resolve => requestAnimationFrame(resolve))
    if (${step} === 'device-invite-guest') {
      form.scrollIntoView({ block: 'nearest' })
      return
    }
    form.requestSubmit()
    const qr = await wait('.computer-invitation img')
    await qr.decode()
    qr.closest('.computer-invitation').scrollIntoView({ block: 'nearest' })
  })()`)
}

export default [
  { name: 'devices', component: 'ShotDevices', prepare },
  ...['device-invite-permission', 'device-invite-guest', 'device-invite-share'].map(name => ({
    name, component: 'ShotDevices', query: { shot: 'devices' }, ready: '.devices', prepare: prepareInvitation, paint: true,
  })),
  { name: 'device-link-request', component: 'ShotDevices', query: { shot: 'devices', linkRequest: 'true' }, ready: '.link-request' },
]
