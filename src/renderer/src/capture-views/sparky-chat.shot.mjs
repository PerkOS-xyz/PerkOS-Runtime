async function search({ contents }) {
  await contents.executeJavaScript(`(async () => {
    const input = document.querySelector('.chat-search input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'TASK-384')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (document.querySelector('.chat-search-count')?.textContent !== '1 of 2'
      || !document.querySelector('.transcript [data-search-match="active"]')) {
      throw new Error('Sparky chat must show the two task code matches')
    }
  })()`)
}

const reply = '[data-shot-ready] .sparky-conversation .msg-reply'

export default [
  { name: 'sparky-update-wait', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-update button' },
  { name: 'sparky-search', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-conversation .msg.user', prepare: search },
  { name: 'sparky-pinned-proposal', component: 'ShotBoard', ready: '[data-shot-ready] .sparky-pinned-proposal .sparky-proposal-buttons' },
  { name: 'sparky-chat-dark', component: 'ShotBoard', ready: reply },
  { name: 'sparky-chat-light', component: 'ShotBoard', ready: reply },
]
