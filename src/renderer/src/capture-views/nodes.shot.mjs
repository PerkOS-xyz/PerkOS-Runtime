async function check({ contents }) {
  await contents.executeJavaScript(`(() => {
    const row = document.querySelector('.netmap-panel [data-bot="l1"]')
    const status = Array.from(row?.querySelectorAll('.netmap-doing') ?? [])
      .find(label => label.textContent === 'Cannot run commands')
    if (!status || !row.querySelector('.netmap-row-name')?.textContent.startsWith('Builder')) {
      throw new Error('Builder command status did not render in the Nodes map')
    }
    row.scrollIntoView({ block: 'center', behavior: 'instant' })
    const bounds = status.getBoundingClientRect()
    if (bounds.height === 0 || bounds.top < 0 || bounds.bottom > innerHeight) {
      throw new Error('Builder command status is outside the screenshot')
    }
  })()`)
}

export default [
  { name: 'nodes', component: 'ShotNodes' },
  { name: 'nodes-map', component: 'ShotNodesMap', check, paint: true },
]
