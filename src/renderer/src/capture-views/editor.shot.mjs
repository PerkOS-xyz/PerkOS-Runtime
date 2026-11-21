import { checkDeskLayout } from './desk-layout.mjs'

async function prepare({ contents, option, ...context }) {
  const editorWithChat = option('--chat') !== 'closed'
  await contents.executeJavaScript(`(() => {
    const pane = document.querySelector('.board-area')
    const tabs = pane.querySelector('.desk-center-tabs')
    const editor = pane.querySelector('.desk-editor')
    const header = editor.querySelector('.desk-editor-head')
    const scroller = editor.querySelector('.cm-scroller')
    const code = editor.querySelector('.code-view')
    if (!scroller) throw new Error('Project code editor did not load')
    const matches = (actual, expected) => Math.abs(actual - expected) <= 1
    const checkLayout = () => {
      const area = pane.getBoundingClientRect()
      const outer = editor.getBoundingClientRect()
      const inner = code.getBoundingClientRect()
      const scroll = scroller.getBoundingClientRect()
      const padding = getComputedStyle(editor)
      if (!matches(outer.top, tabs.getBoundingClientRect().bottom) ||
          !matches(area.bottom, innerHeight) ||
          !matches(inner.left, area.left + parseFloat(padding.paddingLeft)) ||
          !matches(inner.right, area.right - parseFloat(padding.paddingRight)) ||
          !matches(inner.top, header.getBoundingClientRect().bottom) ||
          !matches(inner.bottom, area.bottom - parseFloat(padding.paddingBottom)) ||
          !matches(scroll.height, inner.height - code.clientTop * 2)) {
        throw new Error('Code editor must fill the center pane below the tabs and file header')
      }
      return inner.width
    }
    const closedWidth = checkLayout()
    if (scroller.scrollHeight <= scroller.clientHeight ||
        !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) {
      throw new Error('Long files must overflow inside the code editor')
    }
    scroller.scrollTop = scroller.scrollHeight
    if (scroller.scrollTop <= 0 || document.scrollingElement.scrollHeight > innerHeight) {
      throw new Error('Scrolling must move the code without growing the page')
    }
    scroller.scrollTop = 0
    if (!${editorWithChat} && innerWidth >= 1280) {
      for (const panel of document.querySelectorAll('.desk-side')) {
        panel.dataset.open = 'true'
        if (checkLayout() >= closedWidth) throw new Error('Editor must shrink when a side panel opens')
        panel.dataset.open = 'false'
        if (!matches(checkLayout(), closedWidth)) throw new Error('Editor must expand when a side panel closes')
      }
    }
  })()`)
  if (editorWithChat) await checkDeskLayout({ contents, ...context }, true)
}

export default [
  { name: 'editor', component: 'ShotEditor', withChat: 'ShotBoard', ready: '[data-shot-ready] .cm-scroller', prepare },
]
