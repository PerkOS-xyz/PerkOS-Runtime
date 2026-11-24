export default [
  {
    name: 'desk-plugin-consent', component: 'ShotBoard', query: { shot: 'board', plugins: 'review' },
    ready: '[aria-label="Desk plugins on Mac Studio"] button',
    async prepare({ contents }) {
      await contents.executeJavaScript(`(async () => {
        document.querySelector('[aria-label="Desk plugins on Mac Studio"] button').click()
        await new Promise(resolve => requestAnimationFrame(resolve))
        if (!document.querySelector('dialog[open][aria-label="Review ffmpeg@0.2.0"]')) {
          throw new Error('Expected the plugin consent dialog')
        }
      })()`)
    },
    paint: true,
  },
  {
    name: 'desk-plugin-missing', component: 'ShotBoard', query: { shot: 'board', plugins: 'missing' },
    ready: '[aria-label="Desk plugins on Mac Studio"] button',
  },
  {
    name: 'desk-plugin-revocation', component: 'ShotBoard', query: { shot: 'board', plugins: 'missing' },
    ready: '[aria-label="Desk plugins on Mac Studio"] button',
    async prepare({ contents }) {
      await contents.executeJavaScript(`(async () => {
        document.querySelector('[aria-label="Desk plugins on Mac Studio"] button').click()
        await new Promise(resolve => requestAnimationFrame(resolve))
        const dialog = document.querySelector('dialog[open][aria-label="Review ffmpeg@0.2.0"]')
        if (![...dialog?.querySelectorAll('button') ?? []].some(button => button.textContent === 'Revoke approval')) {
          throw new Error('Expected the plugin revocation action')
        }
      })()`)
    },
    paint: true,
  },
]
