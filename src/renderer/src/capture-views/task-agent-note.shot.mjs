async function prepare({ contents }) {
  await contents.executeJavaScript(`(async () => {
    const field = document.querySelector('.task-agent-note')
    if (!field) throw new Error('The task dialog must show the agent note')
    field.scrollIntoView({ block: 'center', inline: 'nearest' })
    await new Promise(resolve => requestAnimationFrame(resolve))
    const label = field.querySelector('label').getBoundingClientRect()
    const textarea = field.querySelector('textarea').getBoundingClientRect()
    const actions = field.querySelector('.task-agent-note-actions').getBoundingClientRect()
    const buttons = [...field.querySelectorAll('button')].map(button => button.getBoundingClientRect())
    const width = field.getBoundingClientRect()
    if (Math.abs(textarea.left - width.left) > 1 || Math.abs(textarea.right - width.right) > 1 ||
        label.bottom > textarea.top || textarea.bottom > actions.top ||
        buttons.length !== 2 || Math.abs(buttons[1].right - textarea.right) > 1 ||
        buttons.some(button => button.left < textarea.left - 1 || button.top < textarea.bottom)) {
      throw new Error('The agent note must fill its column with the label above and right-aligned buttons below')
    }
  })()`)
}

export default [{
  name: 'task-agent-note', component: 'ShotBoard', query: { shot: 'board', agentNote: 'true' },
  ready: '.task-agent-note textarea', prepare,
}, {
  name: 'task-review-note', component: 'ShotBoard', query: { shot: 'board', reviewNote: 'true' },
  ready: '[aria-label="Review rounds"] .work-box',
  async prepare({ contents }) {
    await contents.executeJavaScript(`document.querySelector('[aria-label="Review rounds"]').scrollIntoView({ block: 'center' })`)
  },
}]
