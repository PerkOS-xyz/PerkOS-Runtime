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
]
