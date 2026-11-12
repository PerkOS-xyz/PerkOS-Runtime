// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { ProofThumbnail, TaskDialog } from '../src/renderer/src/work/Dialogs'
import { threeShotTask } from './fixtures/three-shot-task'
let root
const image = { id: 'a'.repeat(64), name: 'board.png', width: 1280, height: 800 }
afterEach(() => { act(() => root?.unmount()); vi.unstubAllGlobals() })
async function mount(fetch, content = <ProofThumbnail taskId="task" image={image} />) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.perkos = { proof: { image: fetch } }
  const node = document.createElement('div')
  root = createRoot(node)
  await act(async () => root.render(content))
  return node
}
it('opens a task dialog with three fetched thumbnails and downloads', async () => {
  const fetch = vi.fn(async (_taskId, id) => `PNG_${id}`)
  const node = await mount(fetch, <TaskDialog task={threeShotTask} tasks={[threeShotTask]} projectId={threeShotTask.projectId} crews={[]} onClose={() => {}} />)
  const dialog = node.querySelector('[role="dialog"]')
  expect(dialog.querySelectorAll('.proof-shot')).toHaveLength(3)
  expect(dialog.querySelectorAll('img.proof-thumbnail')).toHaveLength(3)
  expect(fetch).toHaveBeenCalledTimes(3)
  for (const { image } of threeShotTask.proof) {
    expect(fetch).toHaveBeenCalledWith(threeShotTask.id, image.id)
    const thumbnail = [...dialog.querySelectorAll('img')].find(img => img.alt === image.name)
    expect(thumbnail.getAttribute('src')).toBe(`data:image/png;base64,PNG_${image.id}`)
    expect(thumbnail.closest('a').download).toBe(image.name)
    expect(thumbnail.closest('.proof-shot').textContent).toContain(`${image.width} × ${image.height} px`)
  }
})
it('fetches by task and hash on mount, shows dimensions, and provides a download', async () => {
  const fetch = vi.fn().mockResolvedValue('PNG')
  const node = await mount(fetch)
  expect(fetch).toHaveBeenCalledWith('task', image.id)
  expect(node.querySelector('img').getAttribute('src')).toBe('data:image/png;base64,PNG')
  expect(node.querySelector('a').download).toBe('board.png')
  expect(node.textContent).toContain('1280 × 800 px')
  await act(async () => node.querySelector('img').dispatchEvent(new Event('error')))
  expect(node.querySelector('img')).toBeNull()
  expect(node.textContent).toContain('board.png')
})
it('keeps the name and size when retrieval fails', async () => {
  const node = await mount(vi.fn().mockRejectedValue(new Error('offline')))
  expect(node.querySelector('img')).toBeNull()
  expect(node.textContent).toContain('board.png · 1280 × 800 px · Preview unavailable')
})
