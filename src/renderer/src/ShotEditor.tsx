import { ProjectEditor } from './work/ProjectFiles'

const text = Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n')

Object.assign(window, {
  perkos: { projects: { file: async (_id: string, path: string) => ({ path, text }) } },
})

/** The Editor tab's code editor alone, under a tab row, filling the rest of the window. */
export function ShotEditor() {
  return (
    <main className="stage" data-shot-ready style={{ display: 'flex', flexDirection: 'column', height: '100vh', overflow: 'hidden' }}>
      <div className="desk-center-tabs" role="tablist" aria-label="What the middle shows">
        <button type="button" role="tab" aria-selected={false}>Board</button>
        <button type="button" role="tab" aria-selected>Editor</button>
      </div>
      <div className="board-area" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <ProjectEditor projectId="shot" path="src/lines.ts" />
      </div>
    </main>
  )
}
