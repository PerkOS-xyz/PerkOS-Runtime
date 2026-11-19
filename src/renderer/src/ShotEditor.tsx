import { ProjectEditor } from './work/ProjectFiles'

const text = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n')

/** The Editor tab's code editor alone, under a tab row, filling the rest of the window. Shot mode only. */
export function ShotEditor() {
  // Installed here, not at import time, so the real app's bridge is never touched.
  Object.assign(window, {
    perkos: { projects: { file: async (_id: string, path: string) => ({ path, text }) } },
  })
  return (
    <main className="workspace desk-workspace" data-shot-ready style={{ height: '100vh' }}>
      <aside className="desk-side desk-left" data-open="false" aria-label="Project files">
        <div className="desk-rail"><span>Files</span></div>
      </aside>
      <div className="board-area">
        <div className="desk-center-tabs" role="tablist" aria-label="What the middle shows">
          <button type="button" role="tab" aria-selected={false}>Board</button>
          <button type="button" role="tab" aria-selected>Editor</button>
        </div>
        <ProjectEditor projectId="shot" path="src/lines.ts" />
      </div>
      <aside className="desk-side desk-right" data-open="false" aria-label="Sparky">
        <div className="desk-rail"><span>Sparky</span></div>
      </aside>
    </main>
  )
}
