export async function checkDeskLayout({ contents, view, size }, editorWithChat = false) {
  if (Number(size[1]) < 1280) return
  const layoutError = await contents.executeJavaScript(`(() => {
    const workspace = document.querySelector('.desk-workspace')
    if (!workspace) return 'Project desk did not render'
    const files = workspace.querySelector('.desk-left')
    const chat = workspace.querySelector('.desk-right[data-open="true"]')
    const center = workspace.querySelector('.board-area')
    const editor = ${editorWithChat}
    if (!chat) return 'Project chat panel must be open'
    if (editor && files?.dataset.open !== 'true') return 'Files must be open on Editor'
    if (!editor && files) return 'Files must appear only on Editor'
    if (!center) return 'Project desk center did not render'
    const left = editor ? files.getBoundingClientRect().right : workspace.getBoundingClientRect().left
    const bounds = center.getBoundingClientRect()
    const right = chat.getBoundingClientRect().left
    if (Math.abs(bounds.left - left) > 1 || Math.abs(bounds.right - right) > 1) {
      return 'The center must fill the space between the visible panels: expected ' + left + '–' + right +
        ', measured ' + bounds.left + '–' + bounds.right
    }
  })()`)
  if (layoutError) throw new Error(`${view} at ${size[0]}: ${layoutError}`)
}
