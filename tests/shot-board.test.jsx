// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import boardViews from '../src/renderer/src/capture-views/board.shot.mjs'
import idleBuilderViews from '../src/renderer/src/capture-views/idle-builders.shot.mjs'
import taskAgentNoteViews from '../src/renderer/src/capture-views/task-agent-note.shot.mjs'

const idleNoticeDetails = '2 tasks wait for another task. 1 project alert. PerkOS is reserved for merges and merge checks.'

it.each([[undefined], ['closed'], ['open'], ['minimized'], ['closed', 'full'], ['closed', 'compact'],
  ['closed', undefined, 'desk-sparky'], ['closed', undefined, 'desk-project-chat'],
  ['closed', undefined, 'project-cleanup-chat'], ['closed', undefined, 'project-cleanup-bell'],
  ['minimized', undefined, 'desk-sparky', true], ['minimized', undefined, 'desk-project-chat', true],
  ['minimized', undefined, 'desk-sparky', true, 'open', 300],
  ['minimized', undefined, 'desk-project-chat', true, 'open', 300],
  ['minimized', undefined, 'desk-project-chat', true, 'open', 360],
  ['minimized', undefined, 'desk-project-chat', false, 'open', 480],
  ['closed', undefined, 'editor'], ['closed', undefined, 'knowledge'],
  ['closed', undefined, 'home-rules'],
  ['closed', undefined, 'home-sparky-recovery'], ['closed', undefined, 'project-sparky-recovery'],
  ['closed', undefined, 'sparky-task-stop'], ['closed', undefined, 'sparky-workload'], ['closed', undefined, 'sparky-workload-light'],
  ['closed', undefined, 'sparky-pinned-proposal'], ['minimized', undefined, 'sparky-pinned-proposal', true],
  ['closed', undefined, 'sparky-chat-dark'], ['closed', undefined, 'sparky-chat-light'],
  ['closed', undefined, 'sparky-update-wait'],
  ['closed', 'full', 'board', false, 'closed'],
  ['closed', undefined, 'task-agent-note', true, 'closed'],
  ['closed', undefined, 'task-review-note', false, 'closed'],
  ['closed', undefined, 'board-folder-setup', false, 'closed'],
  ['closed', undefined, 'board-no-builder', false, 'closed'],
  ['closed', undefined, 'board', false, 'closed', undefined, false, true],
  ['closed', undefined, 'board-blocked-waits', false, 'closed'],
  ['closed', undefined, 'home', false, 'closed', undefined, false, true],
  ['closed', undefined, 'home', false, 'closed'],
  ['closed', undefined, 'board', false, 'open', undefined, true],
  ['closed', 'full', 'board', false, 'closed', undefined, false, false, true],
  ['closed', undefined, 'board', false, 'open', undefined, false, false, true],
  ['closed', 'full', 'board', false, 'open', undefined, false, false, true],
  ['closed', undefined, 'board', false, 'closed', undefined, false, false, true],
])('renders the board fixture with team %s, density %s and view %s (narrow: %s)', async (team, density, view = 'board', narrow = false, chat = 'open', composerWidth, notifications = false, idleBuilders = false, active = false) => {
  history.replaceState({}, '', `/?shot=${view}&chat=${chat}${team ? `&team=${team}` : ''}${density ? `&density=${density}` : ''}${composerWidth ? `&composerWidth=${composerWidth}` : ''}${notifications ? '&notifications=true' : ''}${idleBuilders ? '&idleBuilders=true' : ''}${active ? '&active=true' : ''}`)
  const noteView = taskAgentNoteViews.find(candidate => candidate.name === view)
  const fixture = noteView ?? [...boardViews, ...idleBuilderViews].find(candidate => candidate.name === view && candidate.query)
  if (fixture) {
    const params = new URLSearchParams(location.search)
    for (const [name, value] of Object.entries(fixture.query)) params.set(name, value)
    history.replaceState({}, '', `/?${params}`)
  }
  const previousApi = window.perkos
  const previousSpeech = window.runtimeSpeech
  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  // Keep the screenshot fixture at its initial card batches.
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('matchMedia', vi.fn(query => ({
    matches: narrow && query === '(max-width: 1279px)', media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  })))
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    vi.resetModules()
    if (view.startsWith('home')) {
      window.perkos = undefined
      const { ShotHome } = await import('../src/renderer/src/ShotHome')
      await act(async () => { root.render(<ShotHome />) })
      if (view === 'home') {
        const notice = host.querySelector('.home-dashboard .builder-idle-notice')
        expect(notice?.textContent).toBe(idleBuilders ? 'Nothing is ready to build. ' + idleNoticeDetails : undefined)
        return
      }
      if (view === 'home-rules') {
        expect(host.querySelectorAll('.home-rules')).toHaveLength(1)
        const rules = host.querySelector('.home-rules details')
        expect(rules.querySelector('summary').textContent).toBe('Rules to review (2)')
        expect(rules.textContent).toContain('TASK-636, TASK-651, TASK-658')
        expect(errors).not.toHaveBeenCalled()
        return
      }
      expect(host.querySelector('.sparky-waiting').textContent).toBe('Waiting for Sparky')
      expect(host.querySelector('.home-model button').textContent).toBe('Sign in under Settings, Models')
      return
    }
    const { ShotBoard } = await import('../src/renderer/src/ShotBoard')
    await act(async () => { root.render(<ShotBoard />) })
    if (view.startsWith('project-cleanup-')) {
      const card = host.querySelector(boardViews.find(candidate => candidate.name === view).ready)
      expect(card?.textContent).toContain('All tasks are finished: free 29.4 GB')
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'board-blocked-waits') {
      expect(host.querySelector(fixture.ready)?.textContent).toMatch(/^TASK-797 waits for you and holds up 4 tasks\./)
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'board-no-builder') {
      expect(host.querySelector(fixture.ready)?.textContent).toContain('No router is set for this project. Choose a builder on this card')
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'board-folder-setup') {
      expect(host.querySelector(fixture.ready)?.value).toBe(42)
      expect(host.querySelector('.rail-folders').textContent).toContain('Linux workstation has no checked folder')
      expect(host.querySelector('.board-card-waits').textContent).toContain('Linux workstation has no checked folder')
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'task-agent-note') {
      expect(host.querySelector(noteView.ready)?.rows).toBe(3)
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'task-review-note') {
      expect(host.querySelector(noteView.ready)?.textContent).toContain('You may also change src/main/core/sparky-desk.ts.')
      expect(errors).not.toHaveBeenCalled()
      return
    }
    if (view === 'editor') await act(async () => { await vi.dynamicImportSettled() })
    expect(host.querySelector('.project-head .builder-idle-notice')).toBeNull()
    if (idleBuilders) {
      const header = host.querySelector('.project-head')
      expect(header.hasAttribute('data-builder-idle')).toBe(false)
      expect(header.textContent).not.toContain('Nothing is ready to build.')
      const idleReason = 'TASK-67 waits for you and holds up 2 tasks. Nothing is ready to build.'
      const line = host.querySelector('.board-builder-idle')
      expect(line.title).toBe(idleReason + ' ' + idleNoticeDetails)
      expect(line.textContent).toBe(idleReason + ' 2 wait for their merge, 2 wait for TASK-67, 1 waits for you, 1 waits for a builder.')
      expect(header.querySelector('.needs-you')?.textContent).toMatch(/^1 need you/)
      const parentGroup = [...line.querySelectorAll('button')].find(button => button.textContent === '2 wait for TASK-67')
      await act(async () => parentGroup.click())
      expect([...host.querySelectorAll('.board-card .board-card-name')].map(card => card.textContent)).toEqual([
        'TASK-65 Plan the next release', 'TASK-66 Connect the team’s computers',
      ])
      return
    }
    expect(host.querySelector('.app[data-shot-ready]').dataset.railExpanded).toBe(String(team === 'open' || team === 'closed'))
    expect(host.querySelector('.app > .frame')).toBeTruthy()
    expect(host.querySelector('.rail-toggle').getAttribute('aria-expanded')).toBe(String(team === 'open' || team === 'closed'))
    expect(host.querySelector('.rail-tab[aria-current="page"]').textContent).toContain('Projects')
    expect(host.textContent).toContain('PerkOS Runtime')
    if (active) {
      for (const [state, count] of [['working', 4], ['reviewing', 2], ['merging', 1]]) {
        expect(host.querySelectorAll(`.board-card .board-state-pill[data-state="${state}"]`)).toHaveLength(count)
      }
      expect(host.querySelectorAll('.board-card-current[data-moving="true"]')).toHaveLength(4)
      expect(Boolean(host.querySelector('.desk-right[data-open="false"] .desk-rail-orb'))).toBe(chat === 'closed')
      return
    }
    if (notifications) {
      const tabs = host.querySelector('.desk-center-tabs')
      const button = host.querySelector('.topbar .project-notifications-button')
      expect(tabs.nextElementSibling).toBe(host.querySelector('.board-builder-idle'))
      expect(button.getAttribute('aria-label')).toBe('37 items need you')
      expect(host.querySelector('.project-notifications-panel').hidden).toBe(true)
      await act(async () => button.click())
      const panel = host.querySelector('[role="dialog"][aria-label="Project notifications"]')
      expect(panel.querySelectorAll('.sparky-note')).toHaveLength(37)
      expect(panel.textContent).not.toContain('Sparky suggests a project rule')
      expect(panel.querySelector('.sparky-notes-group').textContent).toBe('Needs your decision')
      return
    }
    if (view.startsWith('desk-')) {
      const panel = host.querySelector('.desk-right[data-open="true"]')
      const projectChat = view === 'desk-project-chat'
      expect(panel.querySelector('.desk-chat-switch [aria-pressed="true"]').textContent).toBe(projectChat ? 'Project chat' : 'Sparky PM')
      expect(panel.querySelector('.room') !== null).toBe(projectChat)
      expect(panel.querySelector('.sparky-panel') !== null).toBe(!projectChat)
      if (composerWidth) {
        expect(panel.closest('.desk-workspace').style.getPropertyValue('--sparky-width')).toBe(`${composerWidth}px`)
        const composer = panel.querySelector('.project-composer')
        expect(composer.querySelector('textarea').rows).toBe(3)
        const controls = [...composer.querySelectorAll('textarea, .send-go, .project-composer-voice button')]
        expect(controls.map(control => control.getAttribute('aria-label'))).toEqual([
          expect.stringContaining(projectChat ? 'Message the team' : 'Ask Sparky about'), 'Send', 'Dictate', 'Live conversation',
        ])
        const box = composer.querySelector('.composer-box')
        expect(controls.slice(0, 2).every(control => box.contains(control))).toBe(true)
        expect(controls.slice(2).every(control => !box.contains(control) && control.title)).toBe(true)
      }
      expect(host.querySelector('.desk-left')).toBeNull()
      expect(host.querySelector('[role="tab"][aria-selected="true"]').textContent).toBe('Board')
      return
    }
    if (view === 'editor' || view === 'knowledge') {
      expect(host.querySelector('.desk-right[data-open="true"] .sparky-panel')).toBeTruthy()
      expect(host.querySelector('[role="tab"][aria-selected="true"]').textContent).toBe(view === 'editor' ? 'Editor' : 'Knowledge')
      if (view === 'editor') {
        expect(host.querySelector('.desk-left .desk-files').textContent).toContain('README.md')
        expect(host.querySelector('.desk-editor .cm-scroller')).toBeTruthy()
      } else {
        expect(host.querySelector('.desk-left')).toBeNull()
        expect(host.querySelector('.brain canvas')).toBeTruthy()
        expect(host.querySelector('.kn-card-overview').textContent).toContain('several computers')
        expect(host.querySelector('.kn-facts').textContent).toContain('Test small tasks on the built-in model.')
      }
      return
    }
    if (view === 'sparky-update-wait') {
      const notice = host.querySelector('.sparky-panel .sparky-update')
      expect(notice.querySelector('[role="status"]').textContent).toBe('Update waiting · 2 builds behind')
      expect(notice.querySelector('button').textContent).toBe('Update now')
      return
    }
    if (view === 'project-sparky-recovery') {
      const panel = host.querySelector('.desk-right[data-open="true"]')
      expect(panel.querySelector('.sparky-waiting').textContent).toBe('Waiting for Sparky')
      expect(panel.querySelector('.msg.assistant button').textContent).toBe('Answer with Qwen 4B this time')
      return
    }
    if (view === 'sparky-pinned-proposal') {
      const panel = host.querySelector('.desk-right[data-open="true"]')
      const pinned = panel.querySelector('.project-composer .sparky-pinned-proposal')
      expect(pinned.nextElementSibling).toBe(panel.querySelector('.composer-box'))
      expect([...pinned.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Do it', 'Cancel'])
      expect(panel.querySelector('.transcript [aria-label="Proposed actions"]')).toBeTruthy()
      expect(panel.querySelector('.transcript').textContent).toContain('The update flow changes merged.')
      return
    }
    if (view.startsWith('sparky-chat-')) {
      const style = document.head.appendChild(document.createElement('style'))
      try {
        style.textContent = readFileSync('src/renderer/src/styles.css', 'utf8')
        const panel = host.querySelector('.desk-right[data-open="true"] .sparky-conversation')
        const background = element => [...style.sheet.cssRules].findLast(rule =>
          rule.selectorText && element.matches(rule.selectorText) && rule.style.getPropertyValue('background')
        )?.style.getPropertyValue('background')
        expect(background(panel.querySelector('.msg.user'))).toBe('var(--accent-fill, var(--ember))')
        expect(background(panel.querySelector('.msg-reply'))).toBe('var(--bg-raised)')
        expect(document.documentElement.dataset.theme).toBe(view.endsWith('-light') ? 'ember-day' : 'perkos')
      } finally {
        style.remove()
      }
      return
    }
    if (view === 'sparky-task-stop') {
      const panel = host.querySelector('.desk-right[data-open="true"]')
      expect(panel.querySelector('.msg-reply')).toBeNull()
      expect(panel.querySelector('.project-composer .sparky-pinned-proposal')).toBeNull()
      const notifications = host.querySelector('[role="dialog"][aria-label="Project notifications"]')
      expect(notifications).toBeTruthy()
      expect(notifications.querySelector('.sparky-proposal-text').textContent).toContain('Bash was denied')
      expect([...notifications.querySelectorAll('.sparky-proposal-buttons button')].map(button => button.textContent))
        .toEqual(['Do it', 'Dismiss'])
      return
    }
    if (view.startsWith('sparky-workload')) {
      const panel = host.querySelector('.desk-right[data-open="true"]')
      expect(panel.querySelectorAll('.sparky-workload .workload-chart')).toHaveLength(6)
      expect(panel.querySelector('.workload-summary').textContent).toContain('Mac Studio')
      expect(document.documentElement.dataset.theme).toBe(view.endsWith('-light') ? 'ember-day' : undefined)
      return
    }
    expect(host.querySelector('.board-col-hold')?.textContent).toBe(chat === 'closed' ? undefined
      : 'New tasks wait: 2 in review (limit 2), 1 awaiting merge (limit 4), 0 waiting for person (limit 4)')
    expect(host.querySelector('.project-computers').closest('.rail')).toBeTruthy()
    expect(host.querySelector('.room .project-computers')).toBeNull()
    expect(host.querySelector('.app').dataset.railMinimized).toBe(team === 'minimized' ? 'true' : undefined)
    const section = host.querySelector('.project-computers')
    const total = '1 working · 1 waiting · 0 reviewing · 2 free'
    if (!density) expect(section.querySelector('[role="status"]').textContent).toBe(total)
    expect(section.querySelectorAll('button')).toHaveLength(2)
    expect(section.querySelectorAll('.rail-team-agents')).toHaveLength(team === 'open' ? 2 : 0)
    if (team === 'open') {
      const offline = section.querySelector('[data-offline="true"]')
      expect(offline.textContent).toContain('Offline')
      expect(offline.querySelector('.rail-team-agents li').title).toBe('Codex with a long agent name: free')
    }
    expect(host.querySelector('.rail-team-badge').textContent).toBe('1')
    if (!density) expect(host.querySelector('.rail-project-head').title).toContain(total)
    expect(host.querySelector('[aria-label="Compact view"]').getAttribute('aria-pressed')).toBe(String(density === 'compact'))
    if (density) {
      expect(host.querySelector('.board-progress').textContent).toContain('of 45 done')
      expect(host.querySelector('.board-card-waits button').textContent.trim()).toBe('Move to Codex on Development workstation')
      expect(host.querySelectorAll('.board-compact-task')).toHaveLength(density === 'compact' ? 34 : 0)
      if (density === 'compact') expect(host.querySelector('.board-columns').textContent).toContain('Show all 21')
    }
    if (chat === 'closed') {
      expect(host.querySelector('[data-status="Review"] .merge-approval button')?.textContent).toBe('Try the merge again')
      expect([...host.querySelectorAll('[data-status="Done"] .board-card-checks')].map(line => line.textContent)).toEqual([
        'All 10 merge checks passed',
        'Earlier attempt · 1 of 1 check failed',
        '1 of 1 check failed',
      ])
      const conflict = host.querySelector('[data-status="In progress"] .board-card .board-card-review')
      const review = host.querySelector('[data-status="Review"] .board-card .board-card-review')
      expect(conflict.textContent).toBe('Its pull request conflicts with main. Sparky brings the latest main next.')
      expect(review.textContent).toContain('The reviewer round limit was reached')
      // Load the notice rules into jsdom to check their cascade on both rendered cards.
      const stylesheet = document.createElement('style')
      const styles = readFileSync('src/renderer/src/styles.css', 'utf8')
      stylesheet.textContent = styles.match(/^[^{}\n]*\.board-card-review[^{}\n]*\{[^{}]*\}/gm).join('\n')
      host.append(stylesheet)
      expect(getComputedStyle(conflict).borderRadius).toBe('8px')
      expect(getComputedStyle(review).borderRadius).toBe('8px')
      const label = review.closest('.board-card').querySelector('.board-card-review[title="Keep the title"]')
      expect(label.textContent).toBe('Note queued for the next run')
      expect(getComputedStyle(label).textTransform).toBe('uppercase')
      for (const notice of [conflict, review]) {
        const style = getComputedStyle(notice)
        expect(style.textTransform).toBe('none')
        expect(style.fontSize).toBe('10.5px')
      }
      expect(getComputedStyle(conflict).fontWeight).toBe(getComputedStyle(review).fontWeight)
      await act(async () => host.querySelector('[aria-label="Compact view"]').click())
      for (const fullNotice of [review, label]) {
        const compactNotice = [...host.querySelectorAll('.board-compact-task .board-card-review')]
          .find(notice => notice.textContent === fullNotice.textContent)
        expect(compactNotice, fullNotice.textContent).toBeTruthy()
        expect(getComputedStyle(compactNotice).textTransform).toBe(fullNotice === label ? 'uppercase' : 'none')
      }
      return
    }
    // Use the real Conversation: its fragment must leave these as direct siblings.
    const conversation = host.querySelector('.room-conversation')
    const transcript = conversation.querySelector(':scope > .transcript')
    const composer = conversation.querySelector(':scope > .composer')
    expect(transcript.querySelectorAll('.board-card-live')).toHaveLength(24)
    expect(transcript.querySelectorAll('.msg')).toHaveLength(12)
    expect(composer.querySelector('textarea')).toBeTruthy()
    expect(transcript.contains(composer)).toBe(false)
    expect(transcript.nextElementSibling).toBe(composer)
  } finally {
    await act(async () => root.unmount())
    const consoleErrors = [...errors.mock.calls]
    host.remove()
    errors.mockRestore()
    canvas.mockRestore()
    localStorage.clear()
    delete document.documentElement.dataset.theme
    vi.unstubAllGlobals()
    window.perkos = previousApi
    window.runtimeSpeech = previousSpeech
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
    history.replaceState({}, '', '/')
    expect(consoleErrors).toEqual([])
  }
}, 15_000)
