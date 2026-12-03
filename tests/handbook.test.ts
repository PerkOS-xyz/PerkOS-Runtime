import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { handbookBrief, handbookFor, handbookForReading, handbookWhole, parseHandbook, sectionsFor } from '../src/shared/handbook'
import { HANDBOOK_TEXT, HANDBOOK_VERSION } from '../src/shared/handbook-text'

const handbook = parseHandbook()
const numbers = (asked: string, before: string | string[] = []): string[] => sectionsFor(handbook, asked, before).map(section => section.title.split('.')[0]!)
const source = (file: string): string => readFileSync(join(import.meta.dirname, '..', file), 'utf8')

describe('the handbook\'s parts', () => {
  it('has the block that always applies and eleven sections, each found by its topics', () => {
    expect(handbook.always.startsWith('You are inside PerkOS Runtime')).toBe(true)
    expect(handbook.sections.map(section => section.title)).toEqual([
      '1. Getting around', '2. Home and Sparky', '3. Projects and the board', '4. Reviewing and finishing work', '5. Desks', '6. Agents',
      '7. Models: what agents think with', '8. Privacy', '9. More computers, and phones', '10. Knowledge', '11. The PerkOS account and PerkOS Cloud',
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
    expect(/[$]\s?\d|\d\s?(USD|dollars)/i.test(HANDBOOK_TEXT)).toBe(false)
    // Plain letters only: a mark typed as an escape and written as the real character is caught here.
    expect(/[^\n\x20-\x7e]/.test(HANDBOOK_TEXT)).toBe(false)
    expect(/[^\n\x20-\x7e]/.test(source('src/shared/handbook.ts'))).toBe(false)
  })
})

/** A question, and the sections that must come for it, the closest first; nothing after it means none may come. */
const ASKED: Array<[string, ...string[]]> = [
  // What people ask in their first days.
  ['What can you and the team do for me?', '2'], ['How do I start a project?', '3'], ['Why did nothing start? I made the tasks and the agents do nothing.', '3'],
  ['Why does my agent not answer?', '6'], ['How do I use my Claude plan?', '7'], ['Where are my files? The agent finished but my folder did not change.', '4'],
  ['Can I use it on my phone?', '9'], ['How do I stop everything?', '1'], ['What does Review mean?', '4'], ['How do I add another agent?', '6'], ['Is my data private?', '8'],
  ['What does it cost?', '11'], ['What is PerkOS Cloud?', '11'], ['How do I link my other Mac?', '9'], ['Where do I change the model?', '7'], ['Can I talk to you by voice?', '2'],
  ['How do I delete an agent?', '6'], ['What is a desk?', '5'], ['How do I write a note?', '10'], ['How do I sign in?', '11'], ['Where is Settings?', '1'], ['Do I need an account?', '11'],
  ['How do I merge a pull request?', '4'], ['Can agents remember things?', '6', '10'], ['How do I download a local model?', '7'], ['Is there a keyboard shortcut for Chat?', '1'], ['Where are the logs?', '1'], ['Where is Health?', '1'],
  ['What is a business?', '1'], ['How do I give a task to an agent on another computer?', '9'], ['How do I let an agent work on my files?', '6'], ['What is the daily limit?', '6'],
  ['Can you open the Launch day project?', '3'],
  // A common word must not push out the section that answers: "can you help me", "delete", "create".
  ['Can you help me link a computer?', '9'], ['Can you help me write a note?', '10'], ['Can you help me set up a model?', '7'], ['Can you help me create a project?', '3'],
  ['How do I delete a note?', '10'], ['How do I delete a model?', '7'], ['How do I delete a key?', '7'], ['Can I create a note from my phone?', '9', '10'],
  ['I need help with the privacy of my notes', '8', '10'], ['Where is the data folder?', '8'],
  // The forms words are asked in.
  ['How do I log in?', '11'], ['I am logged in, where is my account?', '11'], ['How do I sign out?', '11'], ['Where are pull requests?', '4'], ['How do I open pull requests?', '4'],
  ['I stopped everything, how do I resume?', '1'], ['How is planning done?', '3'], ['What is a token?', '6'],
  // What a section says it lacks, and what a price is asked as.
  ['Can I invite OpenClaw?', '6'], ['Can I connect Hermes?', '6'], ['Can I paste my OpenAI key?', '7'], ['Is PerkOS free?', '11'], ['How much is it?', '11'], ['Is there a paid version?', '11'],
  ['Can I use it from my iPhone?', '9'], ['Can I reach it over the internet?', '9'], ['Where is the tray icon menu?', '1'],
  // A phrase with a word or two inside it, and words that mean two things.
  ['How do I send a task back to the agent?', '4'], ['How do I send it back?', '4'], ['How do I move a card to Done?', '3'], ['Where is that setting?', '1'],
  ['How much memory does my computer need?', '7'], ['How much RAM do I need?', '7'], ['How do I connect my phone?', '9'], ['How do I connect my wallet?', '11'],
  ['How do I connect Claude Code?', '7'], ['What plans do you offer?', '11'], ['Do I have to make a payment?', '11'], ['How do I cancel my subscription?', '7'],
  // In Spanish: Sparky answers in the language he is written in.
  ['Que es una plantilla?', '5'], ['en que pagina cambio el modelo', '7'], ['como paro todo', '1'], ['como se detiene todo', '1'], ['como inicio sesion', '11'],
  ['como conecto mi telefono', '9'], ['como borro una nota', '10'], ['cuanto cuesta', '11'], ['donde cambio el modelo', '7'], ['mis datos son privados?', '8'],
  ['como vinculo mi otra computadora', '9'], ['como creo un proyecto', '3'],
  // About something else.
  ['hello'], ['Thanks!'], ['What needs me today?'], ['Write a haiku about rain'], ['It did not work'], ['Please write a tagline for my cafe'], ['Summarize this email for me'], [''],
  ['Write a landing page for my cafe'], ['cuentame que puedes hacer'], ['It is quite slow today'], ['Write a product description for my store'], ['How much should I charge for a logo design?'],
]

describe('which sections a question brings', () => {
  it('finds the section that answers, and none for a question about something else', () => {
    const wrong = ASKED.flatMap(([asked, ...must]) => {
      const came = numbers(asked)
      const right = must.length === 0 ? came.length === 0 : came[0] === must[0] && must.every(section => came.includes(section)) && came.length <= 2
      return right ? [] : [`"${asked}" brought ${came.join(', ') || 'nothing'}, not ${must.join(' and ') || 'nothing'}`]
    })
    expect(wrong).toEqual([])
  })

  it('puts the closest section first', () => {
    expect(numbers('How do I delete a note?')[0]).toBe('10')
    expect(numbers('Can you help me link a computer?')).toEqual(['9'])
    expect(numbers('How do I give a task to an agent on another computer?')[0]).toBe('9')
  })

  it('reads a question that leans on what was asked before', () => {
    expect(numbers('and how do I change it?', 'Where do I change the model?')).toEqual(['7'])
    // Two messages later the talk is still about the same thing.
    expect(numbers('Where is that button?', ['And how do I undo it?', 'How do I link my other Mac?'])).toEqual(['9'])
    // What is asked now comes first, and the room left goes to what the talk was about.
    expect(numbers('Is my data private?', 'Where do I change the model?')).toEqual(['8', '7'])
    // It looks back three messages and no further.
    expect(numbers('ok', ['one', 'two', 'three', 'How do I link my other Mac?'])).toEqual([])
  })

  it('reads the text with any line endings', () => {
    const windows = parseHandbook(HANDBOOK_TEXT.replace(/\n/g, '\r\n'))
    expect(windows.sections.map(section => section.title)).toEqual(handbook.sections.map(section => section.title))
    expect(windows.sections[0]?.topics).toEqual(handbook.sections[0]?.topics)
  })
})

describe('what Sparky is given', () => {
  it('is the block that always applies, then the sections the question touches, without their topics', () => {
    const brief = handbookBrief('How do I link my other Mac?')
    expect(brief.startsWith(handbook.always)).toBe(true)
    expect(brief).toContain('About More computers, and phones:\n')
    expect(brief).toContain('choose Join a computer')
    expect(brief).not.toContain('About Knowledge:')
    expect(brief).not.toContain('Topics:')
    expect(handbookBrief('hello')).toBe(handbook.always)
    // The whole of it stays small enough for a small model on every turn.
    expect(Math.max(...ASKED.map(([asked]) => handbookBrief(asked).split(/\s+/).length))).toBeLessThan(1300)
  })

  it('leaves out what does not fit in the room it is given, the closest section last', () => {
    const asked = 'Can I create a note from my phone?'
    expect(handbookBrief(asked).match(/^About /gm)).toHaveLength(2)
    const small = handbookBrief(asked, [], 4500)
    expect(small.length).toBeLessThanOrEqual(4500)
    expect(small.startsWith(handbook.always)).toBe(true)
    expect(small.match(/^About /gm)).toEqual(['About '])
    expect(small).toContain(`About ${sectionsFor(handbook, asked)[0]?.title.replace(/^\d+\.\s*/, '')}:`)
    // Every section fits in that room beside what always applies, so the closest one is never the one left out.
    for (const section of handbook.sections) expect(handbook.always.length + section.title.length + section.body.length + 12, section.title).toBeLessThanOrEqual(4500)
    // With no room even for what always applies, nothing is given rather than a cut text.
    expect(handbookBrief(asked, [], 500)).toBe('')
  })
})

describe('how much of it each kind of model is given', () => {
  const parts = (text: string): number => (text.match(/^About .+:$/gm) ?? []).length
  const asked = 'Can I create a note from my phone?'
  const mac = { platform: 'darwin', arch: 'arm64' }
  const windows = { platform: 'win32', arch: 'x64' }

  it('gives the whole handbook where there is room, the same text whatever is asked', () => {
    for (const runs of ['builtin', 'claude-code', 'codex', 'grok']) {
      const given = handbookFor(runs, asked, [], mac)
      expect(given, runs).toBe(handbookWhole())
      expect(handbookFor(runs, 'hello', ['something else'], mac), runs).toBe(given)
    }
    const whole = handbookWhole()
    expect(whole.startsWith(handbook.always)).toBe(true)
    expect(parts(whole)).toBe(handbook.sections.length)
    expect(whole).not.toContain('Topics:')
    // In the book's order, so the text is the same on every turn.
    expect((whole.match(/^About (.+):$/gm) ?? []).map(line => line.slice(6, -1))).toEqual(handbook.sections.map(section => section.title.replace(/^\d+\.\s*/, '')))
  })

  it('gives what always applies and the sections asked about where room is short', () => {
    // Free models online count the words of a minute.
    expect(handbookFor('free', asked, [], mac)).toBe(handbookBrief(asked))
    expect(parts(handbookFor('free', asked, [], mac))).toBe(2)
    // Ollama refuses a turn that may not fit a small window: the closest section only.
    expect(handbookFor('ollama', asked, [], mac).length).toBeLessThanOrEqual(4500)
    expect(parts(handbookFor('ollama', asked, [], mac))).toBe(1)
    // On Windows a program given its instructions on the command line has little room for them.
    expect(parts(handbookFor('claude-code', asked, [], windows))).toBe(2)
    expect(parts(handbookFor('grok', asked, [], windows))).toBe(2)
    expect(handbookFor('codex', asked, [], windows)).toBe(handbookWhole())
    // The built-in model reads fast on Apple Silicon only: anywhere else the whole of it would be a long wait.
    expect(parts(handbookFor('builtin', asked, [], windows))).toBe(2)
    expect(parts(handbookFor('builtin', asked, [], { platform: 'darwin', arch: 'x64' }))).toBe(2)
    expect(parts(handbookFor('builtin', asked, [], { platform: 'linux', arch: 'arm64' }))).toBe(2)
    // A runtime this does not know may be small.
    expect(parts(handbookFor('something-new', asked, [], mac))).toBe(2)
    // The earlier questions still count there.
    expect(handbookFor('free', 'and how do I undo it?', ['How do I link my other Mac?'], mac)).toContain('About More computers, and phones:')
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
  ['Start a project', 'src/renderer/src/home/HomeView.tsx', "'Start a project'"],
  ['Add an agent', 'src/renderer/src/home/HomeView.tsx', '/>Add an agent</button>'],
  ['+ New agent', 'src/renderer/src/agents/AgentsView.tsx'],
  ['Our conversation', 'src/renderer/src/home/HomeView.tsx'],
  ['Map and notes', 'src/renderer/src/home/HomeView.tsx'],
  ['Project alerts', 'src/renderer/src/home/HomeDataPanel.tsx'],
  ['Live', 'src/renderer/src/chat/Conversation.tsx', '<span>Live</span>'],
  ['Mute', 'src/renderer/src/chat/Conversation.tsx', "showVoiceLabels ? 'Mute'"],
  // Written with the agent's name: Sparky's.
  ['Ask Sparky', 'src/renderer/src/nav/TopBar.tsx', 'Ask {sparky.name}'],
  ['Ask Sparky', 'src/main/menu.ts'],
  ['Stop everything', 'src/renderer/src/nav/EmergencyStop.tsx'],
  ['Resume', 'src/renderer/src/nav/EmergencyStop.tsx'],
  ['Run setup again', 'src/renderer/src/settings/UserMenu.tsx'],
  ['Show other ways', 'src/renderer/src/welcome/ModelStep.tsx'],
  ['Use for Sparky', 'src/renderer/src/welcome/SetupWizard.tsx'],
  ['Choose how I think', 'src/renderer/src/chat/SparkyRecovery.tsx'],
  ['Send test', 'src/renderer/src/settings/SettingsView.tsx', '>Send test</button>'],
  ['Keep this computer on the latest version', 'src/renderer/src/nodes/useComputer.tsx'],
  ['Restart automatically when idle', 'src/renderer/src/nodes/LocalUpdate.tsx'],
  ['Restart to update', 'src/renderer/src/nodes/LocalUpdate.tsx'],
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
  ['Delete task', 'src/renderer/src/work/Dialogs.tsx', '>Delete task</button>'],
  ['Delete project', 'src/renderer/src/work/Dialogs.tsx', 'DeleteButton label="project"'],
  ['Edit name and goal', 'src/renderer/src/work/ProjectBoard.tsx'],
  ['Waiting for a reviewer', 'src/shared/review.ts'],
  ['Reviewed by', 'src/shared/review.ts'],
  ['need you', 'src/renderer/src/work/ProjectsView.tsx'],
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
  ['The code', 'src/main/plugins/desks/public-snapshot.json'],
  ['The project', 'src/main/plugins/desks/public-snapshot.json'],
  ['The team', 'src/main/plugins/desks/public-snapshot.json'],
  ['What the team may do', 'src/main/plugins/desks/public-snapshot.json'],
  ['Second builder', 'src/main/plugins/desks/public-snapshot.json'],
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
  ["This computer's addresses", 'src/renderer/src/settings/DevicesSection.tsx'],
  ['Join a computer', 'src/renderer/src/nodes/NodesView.tsx'],
  ['New note', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['About PerkOS', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Move to trash', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Changes', 'src/renderer/src/work/ProjectBoard.tsx', '/>Changes{'],
  ['Show folder', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Copy brain for your agent', 'src/renderer/src/knowledge/KnowledgeView.tsx'],
  ['Sign in to PerkOS', 'src/renderer/src/settings/AccountSection.tsx'],
  ['PerkOS account', 'src/renderer/src/settings/AccountSection.tsx'],
  ['Voice on', 'src/renderer/src/chat/Conversation.tsx', "'Voice off' : 'Voice on'"],
  ['Voice off', 'src/renderer/src/chat/Conversation.tsx', "'Voice off' : 'Voice on'"],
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

  it('names the sections of Settings, Activity and the sidebar as they are', () => {
    const settings = source('src/renderer/src/settings/SettingsShell.tsx')
    for (const section of ['General', 'This computer', 'Models', 'Voice', 'Devices', 'Themes', 'Account']) expect(settings, section).toContain(`'${section}'`)
    const activity = source('src/renderer/src/activity/ActivityView.tsx')
    for (const section of ['Usage', 'Health', 'Logs']) expect(activity, section).toContain(`'${section}'`)
    expect(HANDBOOK_TEXT).toContain('Open Activity in the sidebar to see Usage, Health and Logs.')
    const shell = source('src/renderer/src/AppShell.tsx')
    for (const [label, key] of [['Home', '1'], ['Projects', '2'], ['Agents', '3'], ['Nodes', '4'], ['Chat', '5'], ['Activity', '6']]) expect(new RegExp(`label: '${label}'[^}]*key: '${key}'`).test(shell), label).toBe(true)
    expect(HANDBOOK_TEXT).toContain('1 Home, 2 Projects, 3 Agents, 4 Nodes, 5 Chat, 6 Activity')
  })
})
