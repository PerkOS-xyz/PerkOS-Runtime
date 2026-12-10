import type { BrowserAction } from './core/project-browser'

/** Runs in a Chromium isolated world. Its only input is the validated tool arguments. */
function actOnPage(action: Exclude<BrowserAction, { action: 'open' | 'console' }>): string {
  const visibility = { visibilityProperty: true, opacityProperty: true }
  if (action.action === 'inspect') {
    const elements: { tag: string; id: string; name: string; text: string }[] = []
    for (const item of document.querySelectorAll('button, a[href], input:not([type=hidden]), textarea, select, [role=button]')) {
      if (elements.length === 30) break
      if (!item.checkVisibility(visibility)) continue
      elements.push({ tag: item.tagName.toLowerCase(), id: item.id.slice(0, 120), name: (item.getAttribute('name') ?? '').slice(0, 100), text: ((item.getAttribute('aria-label') ?? item.textContent) || '').trim().slice(0, 140) })
    }
    return JSON.stringify({ heading: document.title.slice(0, 120), text: document.body.innerText.trim().slice(0, 3600), controls: elements }, undefined, 0)
  }
  const item = document.querySelector(action.selector)
  if (action.action === 'check') {
    const text = item instanceof HTMLElement && item.checkVisibility(visibility) ? item.innerText.trim() : null
    return JSON.stringify({ matches: text === action.expected, actual: text?.slice(0, 1000) ?? null })
  }
  if (!(item instanceof HTMLElement) || !item.checkVisibility(visibility) || item.matches(':disabled,[aria-disabled=true]') || item.closest('[inert]')) {
    throw new Error('Choose a visible, enabled element.')
  }
  if (action.action === 'click') {
    if (item.matches('input[type=file],label') || item.querySelector('input[type=file]')) throw new Error('The preview cannot open file pickers.')
    item.click()
    return 'Clicked. Inspect the page to see the result.'
  }
  if (item instanceof HTMLInputElement && ['text', 'search', 'email', 'url', 'tel', 'number'].includes(item.type)) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(item, action.text)
  } else if (item instanceof HTMLTextAreaElement) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(item, action.text)
  } else {
    throw new Error('Choose a text input or textarea.')
  }
  item.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
  item.dispatchEvent(new Event('change', { bubbles: true }))
  return 'Filled the field.'
}

export function previewScript(action: BrowserAction): string {
  return `(${actOnPage.toString()})(${JSON.stringify(action)})`
}
