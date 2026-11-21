import { checkDeskLayout } from './desk-layout.mjs'

async function check({ contents, option, out, writeArtifact }) {
  if (option('--chat') === 'closed') return
  const layout = await contents.executeJavaScript(`(async () => {
    const transcript = document.querySelector('.room-conversation > .transcript')
    const composer = document.querySelector('.room-conversation > .composer')
    const room = document.querySelector('.room')
    const check = (ok, message) => { if (!ok) throw new Error(message) }
    check(transcript && composer && room, 'Real project conversation must render')
    check(transcript.querySelectorAll('.board-card-live').length === 24, 'Review notices must be inside transcript')
    const bounds = () => { const r = composer.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height } }
    const before = bounds()
    check(before.height > 0 && before.top >= 0 && before.bottom <= innerHeight && before.left >= 0 && before.right <= innerWidth, 'Composer must be fully visible')
    check(transcript.scrollHeight > transcript.clientHeight, 'Fixture must overflow transcript')
    check(['auto', 'scroll'].includes(getComputedStyle(transcript).overflowY), 'Transcript must scroll')
    const ancestors = []
    for (let node = transcript.parentElement; node; node = node.parentElement) {
      ancestors.push([node, node.scrollTop])
      check(node.scrollHeight <= node.clientHeight + 1, 'Conversation ancestor overflows: ' + node.className)
    }
    transcript.scrollTop = 0
    const first = transcript.firstElementChild.getBoundingClientRect().top
    transcript.scrollTop = transcript.scrollHeight
    await new Promise(resolve => requestAnimationFrame(resolve))
    check(transcript.scrollTop > 0 && transcript.firstElementChild.getBoundingClientRect().top < first, 'Transcript contents must move')
    check(JSON.stringify(bounds()) === JSON.stringify(before), 'Scrolling must not move composer')
    check(ancestors.every(([node, top]) => node.scrollTop === top), 'Only transcript may scroll')
    transcript.scrollTop = 0
    return { composer: before, transcript: { height: transcript.clientHeight, scrollHeight: transcript.scrollHeight, scrollTop: transcript.scrollTop }, reviewNotices: 24, onlyTranscriptScrolls: true }
  })()`)
  await writeArtifact(out + '.layout.json', JSON.stringify(layout, null, 2))
  console.log('Chat layout assertions passed:', JSON.stringify(layout))
}

export default [
  { name: 'board', component: 'ShotBoard', check },
  { name: 'board-maximized', component: 'ShotBoard', query: { shot: 'board', maximized: 'true' } },
  { name: 'desk-sparky', component: 'ShotBoard', prepare: context => checkDeskLayout(context) },
  { name: 'desk-project-chat', component: 'ShotBoard' },
  { name: 'sparky-workload', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-workload' },
  { name: 'sparky-workload-light', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-workload' },
  { name: 'sparky-task-stop', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-proposal-buttons' },
  { name: 'knowledge', component: 'ShotBoard', ready: '[data-shot-ready] .brain canvas', prepare: context => checkDeskLayout(context) },
]
