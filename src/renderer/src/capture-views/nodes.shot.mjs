async function checkListMotion({ contents }) {
  const stripe = await contents.executeJavaScript(`(() => {
    const computer = document.querySelector('.computer[data-state="online"]')
    if (!computer) throw new Error('Online computer is missing from the Nodes list')
    const style = getComputedStyle(computer, '::before')
    return { content: style.content, animation: style.animationName }
  })()`)
  console.log('Nodes online marker:', JSON.stringify(stripe))
  if (stripe.content === 'none' || stripe.animation !== 'none') {
    throw new Error('The online marker must stay visible and static')
  }
}

async function checkMapMotion({ contents }) {
  const motion = await contents.executeJavaScript(`(() => {
    const halo = document.querySelector('.netmap-halo')
    const mergeTrack = document.querySelector('.netmap-track[data-kind="merge"]')
    const history = mergeTrack?.querySelector('.netmap-track-line')
    const tethers = [...document.querySelectorAll('.netmap-tether')]
    const live = ['review', 'merge'].map(kind => {
      const code = kind === 'review' ? 'TASK-217' : 'TASK-218'
      const pulse = [...document.querySelectorAll('.netmap-track[data-kind="' + kind + '"] .netmap-pulse')]
        .find(element => element.getAttribute('aria-label')?.includes(code))
      return { kind, code: pulse?.getAttribute('aria-label'), running: pulse?.getAnimations().some(
        animation => animation.playState === 'running' && animation.animationName === 'netmap-track-pulse'
      ) ?? false }
    })
    return {
      halo: halo ? getComputedStyle(halo).animationName : null,
      merger: document.querySelector('.netmap-card[data-merger="true"] .netmap-pill')?.textContent,
      tethers: tethers.map(tether => getComputedStyle(tether).animationName),
      history: history ? getComputedStyle(history).animationName : null,
      arrow: history?.getAttribute('marker-end'),
      count: mergeTrack?.querySelector('.netmap-track-chip')?.getAttribute('aria-label'),
      beads: document.querySelectorAll('.netmap-beads').length,
      live,
    }
  })()`)
  console.log('Nodes map motion:', JSON.stringify(motion))
  if (motion.merger !== 'MERGER' || motion.halo !== 'none' || motion.history !== 'none'
    || !motion.arrow || !motion.count || motion.beads !== 0
    || motion.tethers.length === 0 || motion.tethers.some(animation => animation !== 'none')) {
    throw new Error('Merger, builder links and completed merge history must stay visible and static')
  }
  if (motion.live.some(pulse => !pulse.running)) {
    throw new Error('Current review and merge pulses must run with motion enabled')
  }
}

async function check({ contents, option, size }) {
  const layout = await contents.executeJavaScript(`(async () => {
    const panel = document.querySelector('.netmap-panel')
    const row = panel?.querySelector('[data-bot="l1"]')
    const status = Array.from(row?.querySelectorAll('.netmap-doing') ?? [])
      .find(label => label.textContent === 'Cannot run commands')
    if (!status || !row.querySelector('.netmap-row-name')?.textContent.startsWith('Builder')) {
      throw new Error('Builder command status did not render in the Nodes map')
    }
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const panelOpen = ${option('--chat') !== 'closed'}
    if (!panelOpen) {
      // The live Map view always renders its details. Exercise the full-width map in proof.
      panel.style.display = 'none'
      panel.parentElement.style.gridTemplateColumns = 'minmax(0, 1fr)'
      await settle()
    } else {
      row.scrollIntoView({ block: 'center', behavior: 'instant' })
      const bounds = status.getBoundingClientRect()
      if (bounds.height === 0 || bounds.top < 0 || bounds.bottom > innerHeight) {
        throw new Error('Builder command status is outside the screenshot')
      }
    }
    const results = []
    for (const computers of [4, 1, 3, 4]) {
      window.dispatchEvent(new CustomEvent('shot:map-computers', { detail: computers }))
      await settle()
      const frame = document.querySelector('.netmap-frame').getBoundingClientRect()
      const stageElement = document.querySelector('.netmap-stage')
      const stage = stageElement.getBoundingClientRect()
      const left = stage.left - frame.left
      const right = frame.right - stage.right
      const expectedGap = Math.max(0, (frame.width - parseFloat(getComputedStyle(stageElement).width)) / 2)
      if (innerWidth !== ${Number(size[1])} || (panel.getClientRects().length > 0) !== panelOpen ||
          document.querySelectorAll('.netmap-card').length !== computers) {
        throw new Error('Unexpected Nodes map fixture at ' + innerWidth + 'px with ' + computers + ' computers')
      }
      if (frame.width <= 0 || stage.width <= 0 ||
          !(Math.abs(left - expectedGap) <= 1 && Math.abs(right - expectedGap) <= 1)) {
        throw new Error('Nodes map is off center at ' + innerWidth + 'px with ' + computers +
          ' computers and panel ' + (panelOpen ? 'open' : 'closed') +
          ': left gap ' + left + 'px, right gap ' + right + 'px, expected ' + expectedGap + 'px')
      }
      results.push({ viewport: innerWidth, computers, panelOpen, left, right })
    }
    return results
  })()`)
  console.log('Nodes map layout:', JSON.stringify(layout))
}

async function prepareUpdateReport({ contents }) {
  await contents.executeJavaScript(`new Promise((resolve, reject) => {
    const button = [...document.querySelectorAll('.nodes .head-actions button')]
      .find(item => item.textContent.trim() === 'Update all computers')
    const report = document.querySelector('[aria-label="Computer update requests"]')
    if (!button || !report) return reject(new Error('Computer update controls are missing'))
    const observer = new MutationObserver(() => {
      if (report.textContent.includes('Unsupported on this version')) {
        observer.disconnect()
        resolve()
      }
    })
    observer.observe(report, { childList: true, subtree: true })
    button.click()
  })`)
}

async function prepareWaiting({ contents }) {
  await contents.executeJavaScript(`new Promise((resolve, reject) => {
    const invitation = document.querySelector('#link-invitation')
    const form = invitation?.form
    if (!form) return reject(new Error('Computer link form missing'))
    const observer = new MutationObserver(() => {
      if (form.querySelector('.link-waiting')) { observer.disconnect(); resolve() }
    })
    observer.observe(form, { childList: true, subtree: true })
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(invitation, 'perkos-link://invite?address=http%3A%2F%2Fstudio.local%3A3170&code=042917&fingerprint=56E9-D81A-390B-05D2')
    invitation.dispatchEvent(new Event('input', { bubbles: true }))
    requestAnimationFrame(() => form.requestSubmit())
  })`)
}

async function prepareUnlinkCleanup({ contents }) {
  await contents.executeJavaScript(`(async () => {
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const unlink = document.querySelector('button[title="End the link with Linux workstation"]')
    if (!unlink) throw new Error('Computer unlink control is missing')
    unlink.click()
    await paint()
    const confirm = [...document.querySelectorAll('[role="alertdialog"] button')].find(button => button.textContent.trim() === 'Unlink')
    if (!confirm) throw new Error('Computer unlink confirmation is missing')
    confirm.click()
    await paint()
    if (!document.querySelector('[role="alertdialog"] ul')?.textContent.includes('Release checklist')) {
      throw new Error('Unlink cleanup card is missing')
    }
  })()`)
}

export default [
  { name: 'nodes', component: 'ShotNodes', measure: { check: checkListMotion } },
  { name: 'nodes-disk-use', component: 'ShotNodes', query: { shot: 'nodes', diskUse: 'true' }, ready: '.computer-disk [role="status"]' },
  { name: 'nodes-builder-room', component: 'ShotNodes', query: { shot: 'nodes', builderRoom: 'true' } },
  { name: 'node-link-join', component: 'ShotNodes', query: { shot: 'nodes', linkWaiting: 'true' }, ready: '#link-invitation' },
  { name: 'node-link-waiting', component: 'ShotNodes', query: { shot: 'nodes', linkWaiting: 'true' }, prepare: prepareWaiting, paint: true },
  { name: 'nodes-update-all', component: 'ShotNodes', query: { shot: 'nodes', updateReport: 'true' }, prepare: prepareUpdateReport, paint: true },
  { name: 'nodes-update-planned', component: 'ShotNodes', query: { shot: 'nodes', updateBatch: 'planned' } },
  { name: 'nodes-update-draining', component: 'ShotNodes', query: { shot: 'nodes', updateBatch: 'draining' } },
  { name: 'nodes-unlink-cleanup', component: 'ShotNodes', query: { shot: 'nodes', unlinkCleanup: 'true' }, prepare: prepareUnlinkCleanup, paint: true },
  { name: 'nodes-map', component: 'ShotNodesMap', check, paint: true, measure: { check: checkMapMotion } },
]
