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

export default [
  { name: 'devices', component: 'ShotDevices', prepare },
  { name: 'device-link-request', component: 'ShotDevices', query: { shot: 'devices', linkRequest: 'true' }, ready: '.link-request' },
]
