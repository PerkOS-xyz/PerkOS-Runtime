import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handbookBrief, handbookForReading, parseHandbook, sectionsFor } from '../src/shared/handbook'
import { HANDBOOK_TEXT, HANDBOOK_VERSION } from '../src/shared/handbook-text'

const handbook = parseHandbook()
const numbers = (asked: string, before = ''): string[] => sectionsFor(handbook, asked, before).map(section => section.title.split('.')[0]!)
const source = (file: string): string => readFileSync(join(import.meta.dirname, '..', file), 'utf8')

describe('the handbook\'s parts', () => {
  it('has the block that always applies and ten sections, each found by its topics', () => {
    expect(handbook.always.startsWith('You are inside PerkOS Runtime')).toBe(true)
    expect(handbook.sections.map(section => section.title)).toEqual([
      '1. Getting around', '2. Home and Sparky', '3. Projects and the board', '4. Desks', '5. Agents', '6. Models: what agents think with',
      '7. Privacy', '8. More computers, and phones', '9. Knowledge', '10. The PerkOS account and PerkOS Cloud',
    ])
    for (const section of handbook.sections) {
      expect(section.topics.length, section.title).toBeGreaterThan(3)
      expect(section.body.length, section.title).toBeGreaterThan(200)
      expect(section.body, section.title).not.toContain('Topics:')
    }
    expect(Number.isInteger(HANDBOOK_VERSION) && HANDBOOK_VERSION > 0).toBe(true)
  })

  it('keeps to the rules of the app\'s words', () => {
    // No long dashes, nothing a person cannot see, no price.
    const dash = new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`)
    const unseen = new RegExp(`[${String.fromCharCode(0x200b)}-${String.fromCharCode(0x200f)}${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202e)}${String.fromCharCode(0x2060)}-${String.fromCharCode(0x2069)}${String.fromCharCode(0xfeff)}]`)
    expect(dash.test(HANDBOOK_TEXT)).toBe(false)
    expect(unseen.test(HANDBOOK_TEXT)).toBe(false)
    expect(/[$€£]\s?\d|\d\s?(USD|dollars)/i.test(HANDBOOK_TEXT)).toBe(false)
  })
})

describe('which sections a question brings', () => {
  it('finds the section that answers what people ask in their first days', () => {
    const first: Array<[string, string]> = [
      ['How do I start a project?', '3'],
      ['Why did nothing start? I made the tasks and the agents do nothing.', '3'],
      ['Where are my files? The agent finished but my folder did not change.', '3'],
      ['What does Review mean?', '3'],
      ['How do I merge a pull request?', '3'],
      ['What is a desk?', '4'],
      ['Why does my agent not answer?', '5'],
      ['How do I add another agent?', '5'],
      ['What is the daily limit?', '5'],
      ['Where do I change the model?', '6'],
      ['How do I download a local model?', '6'],
      ['Is my data private?', '7'],
      ['Can I use it on my phone?', '8'],
      ['How do I link my other Mac?', '8'],
      ['How do I write a note?', '9'],
      ['What does it cost?', '10'],
      ['What is PerkOS Cloud?', '10'],
      ['How do I sign in?', '10'],
      ['Do I need an account?', '10'],
      ['How do I stop everything?', '1'],
      ['Where is Settings?', '1'],
      ['Is there a keyboard shortcut for Chat?', '1'],
      ['Can I talk to you by voice?', '2'],
      ['What can you and the team do for me?', '2'],
    ]
    for (const [asked, section] of first) expect(numbers(asked)[0], asked).toBe(section)
    // A question that touches two brings both, and never more than two.
    expect(numbers('How do I use my Claude plan?')).toContain('6')
    expect(numbers('How do I give a task to an agent on another computer?')).toEqual(['8', '3'])
    expect(numbers('Can agents remember things?')).toEqual(['5', '9'])
    for (const [asked] of first) expect(numbers(asked).length, asked).toBeLessThanOrEqual(2)
  })

  it('brings nothing for a question about something else', () => {
    for (const asked of ['hello', 'Write a haiku about rain', 'What needs me today?', '']) expect(numbers(asked), asked).toEqual([])
    // A word inside another word is not that word: "not" is no note, "useful" no use.
    expect(numbers('It did not work')).toEqual([])
  })

  it('reads a question that leans on the one before it', () => {
    expect(numbers('and how do I change it?', 'Where do I change the model?')).toEqual(['6'])
    // What is asked now wins over what was asked before.
    expect(numbers('Is my data private?', 'Where do I change the model?')).toEqual(['7'])
  })
})

describe('what Sparky is given', () => {
  it('is the block that always applies, then the sections the question touches, without their topics', () => {
    const brief = handbookBrief('How do I link my other Mac?')
    expect(brief.startsWith(handbook.always)).toBe(true)
    expect(brief).toContain('About More computers, and phones:\n')
    expect(brief).toContain('press Link a node')
    expect(brief).not.toContain('About Knowledge:')
    expect(brief).not.toContain('Topics:')
    expect(handbookBrief('hello')).toBe(handbook.always)
    // The whole of it stays small enough for a small model on every turn.
    expect(Math.max(...handbook.sections.map(section => handbookBrief(section.topics.join(' ')).split(/\s+/).length))).toBeLessThan(1800)
  })
})

describe('what the person reads', () => {
  it('is every section, with no topics', () => {
    const text = handbookForReading()
    expect(text.startsWith(handbook.always)).toBe(true)
    for (const section of handbook.sections) expect(text).toContain(`**${section.title.replace(/^\d+\.\s*/, '')}**`)
    expect(text).not.toContain('Topics:')
    expect(text).not.toContain('###')
  })
})

/**
 * The names the handbook quotes, each with the file whose screen says it. When a screen is reworded, this fails
 * and the handbook is reworded with it: Sparky never sends a person to a button that is no longer there.
 */
const NAMES: Array<[string, string, string?]> = [
  ['Start a new project', 'src/renderer/src/home/HomeView.tsx'],
  ['What needs me today?', 'src/renderer/src/home/HomeView.tsx'],
  ['What can you do?', 'src/renderer/src/home/HomeView.tsx'],
  ['Our conversation', 'src/renderer/src/home/HomeView.tsx'],
  ['Map and notes', 'src/renderer/src/home/HomeView.tsx'],
  ['Waiting for your review', 'src/renderer/src/home/HomeView.tsx'],
  // Written with the agent's name: Sparky's.
  ['Ask Sparky', 'src/renderer/src/nav/TopBar.tsx', 'Ask {sparky.name}'],
  ['Ask Sparky', 'src/main/menu.ts'],
  ['Stop everything', 'src/renderer/src/nav/EmergencyStop.tsx'],
  ['Resume', 'src/renderer/src/nav/EmergencyStop.tsx'],
  ['Run setup again', 'src/renderer/src/settings/UserMenu.tsx'],
  ['Send test notice', 'src/renderer/src/settings/SettingsView.tsx'],
  ['+ Task', 'src/renderer/src/work/ProjectBoard.tsx'],
  ['Plan with Sparky', 'src/renderer/src/work/ProjectBoard.tsx'],
  ['Runs on its own', 'src/renderer/src/work/ProjectBoard.tsx'],
  ['What should Sparky plan?', 'src/renderer/src/work/PlanDialog.tsx'],
  ['Draft the plan', 'src/renderer/src/work/PlanDialog.tsx'],
  ['Start each task on its own once what it waits for is done', 'src/renderer/src/work/PlanDialog.tsx'],
  ['Show the changes', 'src/renderer/src/work/Dialogs.tsx'],
  ['Send back', 'src/renderer/src/work/Dialogs.tsx'],
  ['Approve and open a pull request', 'src/renderer/src/work/Dialogs.tsx'],
  ['Sparky picks', 'src/renderer/src/work/Dialogs.tsx'],
  ['Nobody yet', 'src/renderer/src/work/Dialogs.tsx'],
  ['Delete task', 'src/renderer/src/work/Dialogs.tsx', 'DeleteButton label="task"'],
  ['Delete project', 'src/renderer/src/work/Dialogs.tsx', 'DeleteButton label="project"'],
  ['Edit name and goal', 'src/renderer/src/work/ProjectBoard.tsx'],
  ['Waiting for a reviewer', 'src/shared/review.ts'],
  ['Reviewed by', 'src/shared/review.ts'],
  ['Waits for you', 'src/renderer/src/work/ProjectsView.tsx'],
  ['Sparky needs you', 'src/renderer/src/work/SparkyNotes.tsx'],
  ['Pull', 'src/renderer/src/work/GitPanel.tsx'],
  ['Review limit', 'src/renderer/src/work/ProjectSettings.tsx'],
  ['Stuck work', 'src/renderer/src/work/ProjectSettings.tsx'],
  ['Sparky moves it', 'src/renderer/src/work/ProjectSettings.tsx'],
  ['Who merges', 'src/renderer/src/work/ProjectSettings.tsx'],
  ['Reviewer agent', 'src/renderer/src/work/ProjectSettings.tsx'],
  ['Also work on it from', 'src/renderer/src/work/RailProjects.tsx'],
  ['+ New project', 'src/renderer/src/work/ProjectsView.tsx'],
  ['Start a project', 'src/renderer/src/desks/DeskWizard.tsx'],
  ['Blank project', 'src/renderer/src/desks/DeskWizard.tsx'],
  ['Create project', 'src/renderer/src/desks/DeskWizard.tsx'],
  ['Look it over', 'src/renderer/src/desks/DeskWizard.tsx'],
  ['The code', 'src/main/plugins/desks/builtin/development.json'],
  ['The project', 'src/main/plugins/desks/builtin/development.json'],
  ['The team', 'src/main/plugins/desks/builtin/development.json'],
  ['What the team may do', 'src/main/plugins/desks/builtin/development.json'],
  ['Second builder', 'src/main/plugins/desks/builtin/development.json'],
  ['Runs on', 'src/renderer/src/BotDialog.tsx'],
  ['Work in a folder', 'src/renderer/src/App.tsx'],
  ['Clear chat', 'src/renderer/src/App.tsx'],
  ['Allow once', 'src/renderer/src/chat/Conversation.tsx'],
  ['Allow for this chat', 'src/renderer/src/chat/Conversation.tsx'],
  ['Refuse', 'src/renderer/src/chat/Conversation.tsx'],
  ['Check this computer', 'src/renderer/src/settings/BuiltinModels.tsx'],
  ['Your subscriptions', 'src/renderer/src/settings/SettingsView.tsx'],
  ['Free online', 'src/renderer/src/settings/FreeProviders.tsx'],
  ['Kilo Gateway', 'src/main/plugins/runtime-free/catalog.ts'],
  ['Google AI Studio', 'src/main/plugins/runtime-free/catalog.ts'],
  ['Kilo may use messages sent to its free models for training.', 'src/main/plugins/runtime-free/catalog.ts'],
  ['On the free tier Google may use your messages to improve its products.', 'src/main/plugins/runtime-free/catalog.ts'],
  ['Pair a device', 'src/renderer/src/settings/DevicesSection.tsx'],
  ['Look and act', 'src/renderer/src/settings/DevicesSection.tsx'],
  ['Only look', 'src/renderer/src/settings/DevicesSection.tsx'],
  ['Open on the other device', 'src/renderer/src/settings/DevicesSection.tsx'],
  ['Link a node', 'src/renderer/src/nodes/NodesView.tsx'],
  ['New note', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Show folder', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Copy brain for your agent', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Sign in to PerkOS', 'src/renderer/src/settings/AccountSection.tsx'],
  ['PerkOS account', 'src/renderer/src/settings/AccountSection.tsx'],
  ['My business', 'src/main/core/orgs.ts'],
  ['Settings', 'src/main/menu.ts'],
  ['Help', 'src/main/menu.ts'],
]

describe('the names the handbook quotes', () => {
  it('are the ones the screens say', () => {
    const gone = NAMES.flatMap(([name, file, written]) => [
      ...(HANDBOOK_TEXT.includes(name) ? [] : [`the handbook no longer says "${name}"`]),
      ...(source(file).includes(written ?? name) ? [] : [`${file} no longer says "${written ?? name}"`]),
    ])
    expect(gone).toEqual([])
  })

  it('names the tabs of Settings and the sections of the sidebar as they are', () => {
    const settings = source('src/renderer/src/settings/SettingsView.tsx')
    for (const tab of ['Models', 'Usage', 'Health', 'Devices', 'Profile']) expect(settings, tab).toContain(`'${tab}'`)
    const shell = source('src/renderer/src/AppShell.tsx')
    for (const [label, key] of [['Home', '1'], ['Projects', '2'], ['Agents', '3'], ['Nodes', '4'], ['Chat', '5']]) expect(new RegExp(`label: '${label}'[^}]*key: '${key}'`).test(shell), label).toBe(true)
    expect(HANDBOOK_TEXT).toContain('1 Home, 2 Projects, 3 Agents, 4 Nodes, 5 Chat')
  })
})
