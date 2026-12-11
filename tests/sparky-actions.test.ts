import { describe, expect, it } from 'vitest'
import { actionBrief, actionLabel, readAction, withoutAction, withoutActions } from '../src/shared/sparky-actions'

const projects = [{ projectId: 'p1', orgId: 'o1', name: 'Cafe site' }, { projectId: 'p2', orgId: 'o1', name: 'Launch day' }, { projectId: 'p3', orgId: 'o2', name: 'Launch day' }]
const desks = [{ id: 'development', version: 1, tier: 'public' as const, name: 'Development', description: 'Build software in a repository.', seats: 3 }]
const read = (text: string) => readAction(text, projects, desks)

describe('what Sparky proposes from Home', () => {
  it('opens a project this computer has, by its name', () => {
    expect(read('It is two tasks from done.\n\nACTION: open Cafe site')).toEqual({ text: 'It is two tasks from done.', action: { kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' } })
    // As a model writes it: other case, quotes, a full stop, blank lines after.
    expect(read('Here it is.\nACTION:  OPEN  "cafe SITE".\n\n').action).toEqual({ kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' })
    // A project is found by how its name reads: a full stop, quotes or a doubled space in the real name do not hide it.
    const odd = [{ projectId: 'a', orgId: 'o1', name: 'Acme Inc.' }, { projectId: 'b', orgId: 'o1', name: 'My  App' }, { projectId: 'c', orgId: 'o1', name: '"Quoted"' }]
    expect(readAction('ACTION: open Acme Inc.', odd, desks).action).toMatchObject({ projectId: 'a', name: 'Acme Inc.' })
    expect(readAction('ACTION: open My App', odd, desks).action).toMatchObject({ projectId: 'b' })
    expect(readAction('ACTION: open Quoted', odd, desks).action).toMatchObject({ projectId: 'c' })
  })

  it('keeps an answer\'s own last line that only looks like a proposal', () => {
    // Sparky answers in plain words. A last line that starts with the word is advice, not a proposal: it stays.
    for (const line of ['Action: start with the login page, then the checkout.', 'action: open the Cafe site board and approve the two tasks.', 'Action: open-source the SDK before the launch.', 'Action: open Payroll']) {
      expect(read(`Here is my advice.\n${line}`), line).toEqual({ text: `Here is my advice.\n${line}` })
      expect(withoutAction(`Here is my advice.\n${line}`), line).toBe(`Here is my advice.\n${line}`)
    }
    // While it arrives, too: only the capitals he is told to write are held back.
    expect(withoutAction('Here is my advice.\nAction: st')).toBe('Here is my advice.\nAction: st')
    expect(withoutAction('Here is my advice.\nAct')).toBe('Here is my advice.\nAct')
  })

  it('takes a proposal a small model wrote without the capitals, when it names something real', () => {
    expect(read('Opening it.\nAction: open Cafe site')).toEqual({ text: 'Opening it.', action: { kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' } })
    expect(read('Good.\naction: start development | Site | Fast').action).toMatchObject({ kind: 'start', deskId: 'development', name: 'Site' })
  })

  it('hides the same lines whole as it hid while they arrived', () => {
    // What is held back while an answer streams must not appear when it ends, and the other way round.
    const turned = String.fromCodePoint(0x2028)
    for (const line of ['Action: start a new project :)', 'Action: open *', 'Action: open *the', 'Action: start Development | <', 'action: open <the project\'s name>', 'Action: start <the desk\'s name> | <name> | <goal>', 'Action: start Development | <name> | <goal>', 'Action: open the goal.', 'ACTION: none', 'ACTION: approve the two tasks waiting for review.', 'ACTION: opening it now', 'ACTION:', 'ACTION', 'ACTIO', 'ACT', 'ACTION: op', 'ACTION: st', `ACTION: open Pay${turned}roll`, 'ACTION: open Payroll\r', 'Action: none', 'Actually, wait.', 'AC', 'It is done.']) {
      const answer = `Here it is.\n${line}`
      expect(readAction(answer, [], []).text, line).toBe(withoutAction(answer))
    }
    expect(withoutAction('Here it is.\nACTION: none')).toBe('Here it is.')
    expect(withoutAction('Here it is.\nActually, wait.')).toBe('Here it is.\nActually, wait.')
  })

  it('leaves the words of anyone who is not Sparky as they are', () => {
    const history = [{ role: 'user', content: 'ACTION: open Cafe site' }, { role: 'assistant', content: 'Done.\nACTION: open Cafe site' }]
    expect(withoutActions(true, history)).toEqual([{ role: 'user', content: 'ACTION: open Cafe site' }, { role: 'assistant', content: 'Done.' }])
    expect(withoutActions(false, history)).toBe(history)
  })

  it('drops what cannot be seen from a proposed name and goal', () => {
    const unseen = String.fromCodePoint(0x200b)
    const turned = String.fromCodePoint(0x202e)
    expect(read(`ACTION: start Development | Cafe${unseen} site | ${turned}Guests can book.${unseen}`).action).toEqual({ kind: 'start', deskId: 'development', deskName: 'Development', name: 'Cafe site', goal: 'Guests can book' })
    expect(read(`ACTION: open Cafe${unseen} site`).action).toMatchObject({ projectId: 'p1' })
  })

  it('starts a project from a desk, with the name and the goal that were talked through', () => {
    expect(read('Good. I will set it up.\nACTION: start Development | Table booking | Guests can book a table online.')).toEqual({
      text: 'Good. I will set it up.',
      action: { kind: 'start', deskId: 'development', deskName: 'Development', name: 'Table booking', goal: 'Guests can book a table online' },
    })
    // The desk alone is enough: the wizard asks the rest. A goal may hold the separator.
    expect(read('ACTION: start development').action).toEqual({ kind: 'start', deskId: 'development', deskName: 'Development' })
    expect(read('ACTION: start Development | Site | Fast | and small').action).toMatchObject({ name: 'Site', goal: 'Fast | and small' })
  })

  it('recovers the goal when a setup reply omitted the folder separator before its seat suggestions', () => {
    const catalogue = [{ ...desks[0]!, id: 'theme-studio', name: 'Theme Studio' }]
    const goal = 'Create a portable dark theme template for a calm work board and chat, verify readable contrast, and review separate previews without logos or marks.'
    const line = 'ACTION: start Theme Studio | Theme Studio Portable Dark | ' + goal + ' /Users/theme-studio/test'
      + ' | seats: {"Theme Builder":"Sparky", "Contrast Reviewer":"Sparky"}'
    expect(readAction(line, projects, catalogue).action).toEqual({
      kind: 'start', deskId: 'theme-studio', deskName: 'Theme Studio', name: 'Theme Studio Portable Dark', goal,
    })
    const incomplete = 'ACTION: start Theme Studio | Studio | Review the example in /tmp/brief | seats: {}'
    expect(readAction(incomplete, projects, catalogue).action).toMatchObject({
      kind: 'start', deskId: 'theme-studio', goal: 'Review the example in /tmp/brief',
    })
    const authored = 'ACTION: start Theme Studio | Studio | Review the palette | /tmp/theme | seats: {"Theme designer":"Design agent"}'
    expect(readAction(authored, projects, catalogue).action).toMatchObject({
      kind: 'create', deskId: 'theme-studio',
      seed: { goal: 'Review the palette', folder: '/tmp/theme', seats: { 'Theme designer': 'Design agent' } },
    })
  })

  it('leaves a Desk selection open when its name identifies more than one template', () => {
    const ambiguous = desks.concat({ ...desks[0]!, id: 'local-development' })
    const proposed = 'ACTION: start Development | Booking | Help guests book a table'
    expect(readAction(proposed, projects, ambiguous)).toEqual({ text: '' })
    expect(readAction(proposed + ' | | seats: {}', projects, ambiguous).action).toMatchObject({ kind: 'create', deskName: '', seed: { name: 'Booking' } })
    expect(readAction(proposed.replace('start Development', 'start local-development'), projects, ambiguous).action)
      .toMatchObject({ kind: 'start', deskId: 'local-development' })
  })

  it('proposes nothing from the form repeated with its blanks, and never shows the line', () => {
    // As a small model answered "What can you do?": the form it was shown, not a project anyone agreed on.
    const forms = [
      'ACTION: start Development | <name> | <goal>',
      'ACTION: start Development | <Project Name> | <Goal>',
      'ACTION: start Development | [name] | [the goal in one sentence]',
      // One blank is enough, whichever it is, and so is the form cut short.
      'ACTION: start Development | Table booking | <the goal in one sentence>',
      'ACTION: start Development | <name> | Guests can book a table online',
      'ACTION: start Development | <the project\'s name>',
      'ACTION: start Development | <> | <>',
      // The blanks in other marks, or as bare words.
      'ACTION: start Development | `<name>` | `<goal>`',
      'ACTION: start Development | **<name>** | {goal}',
      'ACTION: start Development | (your project name) | \\<goal\\>',
      'ACTION: start Development | the project\'s name | the goal in one sentence',
      'ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>',
      'ACTION: open <the project\'s name>',
      // Without the capitals it is still his form: it is not left in the answer as something to type.
      'Action: start Development | <name> | <goal>',
      'action: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>',
      'action: open <the project\'s name>',
      'Action: start <desk> | <name> | <goal>',
      'action: open <the project>',
      'action: open <project>',
      // The blanks reworded, as models do: other joins, a full stop inside, a curly apostrophe.
      'ACTION: start Development | <project_name> | Sell bread',
      'ACTION: start Development | <project-name> | Sell bread',
      'ACTION: start Development | <name of the project> | Sell bread',
      'ACTION: start Development | <name here> | Sell bread',
      'ACTION: start Development | <project> | Sell bread',
      `ACTION: start Development | <the project${String.fromCharCode(0x2019)}s name> | Sell bread`,
      'ACTION: start Development | Bakery | <the goal in one sentence.>',
      'ACTION: start Development | Bakery | <one sentence goal>',
    ]
    for (const line of forms) expect(read(`I can help you start one.\n${line}`), line).toEqual({ text: 'I can help you start one.' })
    // A blank the model filled in and left inside the form's brackets is a real proposal, without the brackets.
    expect(read('ACTION: start Development | <Bakery site> | <Take orders for a bakery online>.').action).toEqual({ kind: 'start', deskId: 'development', deskName: 'Development', name: 'Bakery site', goal: 'Take orders for a bakery online' })
    expect(read('ACTION: start Development | [Acme] | Sell anvils').action).toMatchObject({ name: 'Acme', goal: 'Sell anvils' })
    // The same for the desk and for the project to open: the form shows all of them in brackets.
    expect(read('ACTION: start <Development> | <Bakery site> | <Take orders online>').action).toEqual({ kind: 'start', deskId: 'development', deskName: 'Development', name: 'Bakery site', goal: 'Take orders online' })
    expect(read('ACTION: start [development] | Site | Fast').action).toMatchObject({ deskId: 'development', name: 'Site' })
    for (const line of ['ACTION: open <Cafe site>', 'ACTION: open [Cafe site]', 'ACTION: open `Cafe site`', 'ACTION: open **Cafe site**', 'action: open <cafe site>.']) expect(read(`Opening it.\n${line}`), line).toEqual({ text: 'Opening it.', action: { kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' } })
    // However many layers the model kept around what it filled in, and whichever marks.
    for (const line of ['ACTION: open **<Cafe site>**', 'ACTION: open `<Cafe site>`', 'ACTION: open _Cafe site_', 'ACTION: open __Cafe site__', 'ACTION: open \\<Cafe site\\>', 'ACTION: open ***Cafe site***']) expect(read(`Opening it.\n${line}`).action, line).toMatchObject({ kind: 'open', projectId: 'p1' })
    expect(read('ACTION: start Development | `<Bakery site>` | `<Take orders online>`').action).toMatchObject({ name: 'Bakery site', goal: 'Take orders online' })
    expect(read('ACTION: start **<Development>** | _Bakery site_ | Sell bread').action).toMatchObject({ deskId: 'development', name: 'Bakery site', goal: 'Sell bread' })
    // A mark at one edge wraps nothing: the goal is the person's own words, emoticon and all.
    expect(read('ACTION: start Development | Shop | A short name for your project :)').action).toMatchObject({ name: 'Shop', goal: 'A short name for your project :)' })
    expect(read('ACTION: start Development | The New One* | Sell shoes').action).toMatchObject({ name: 'The New One*' })
    // A project may really be called by a word of the form: it opens, and it can be started and be a goal.
    const plain = [{ projectId: 'g', orgId: 'o1', name: 'Goal' }, { projectId: 'n', orgId: 'o1', name: '<name>' }]
    expect(readAction('Opening it.\nACTION: open Goal', plain, desks)).toEqual({ text: 'Opening it.', action: { kind: 'open', projectId: 'g', orgId: 'o1', name: 'Goal' } })
    expect(readAction('ACTION: open <Goal>', plain, desks).action).toMatchObject({ projectId: 'g' })
    expect(readAction('ACTION: open <name>', plain, desks).action).toMatchObject({ projectId: 'n' })
    expect(read('ACTION: start Development | Goal | Track football scores').action).toMatchObject({ name: 'Goal', goal: 'Track football scores' })
    expect(read('ACTION: start Development | The Title | Goal').action).toMatchObject({ name: 'The Title', goal: 'Goal' })
    // Brackets inside a real name or goal are the person's own words, and so are names that only hold a blank's word.
    expect(read('ACTION: start Development | Shop | Show a <video> on the first page').action).toMatchObject({ name: 'Shop', goal: 'Show a <video> on the first page' })
    expect(read('ACTION: start Development | <3 Cafe | Sell coffee').action).toMatchObject({ name: '<3 Cafe' })
    expect(read('ACTION: start Development | Goal tracker | Track the goal of every week').action).toMatchObject({ name: 'Goal tracker', goal: 'Track the goal of every week' })
    // Advice that only looks like the form stays in the answer, as before.
    for (const line of ['Action: start with the name of the project, then the goal.', 'Action: open the goal.', 'Action: start a goal', 'Action: open a title', 'Action: start name', 'Action: start a new project :)', 'Action: open your project ;)', 'Action: start here -->', 'Action: open the project in a new desk*']) expect(read(`Do this.\n${line}`), line).toEqual({ text: `Do this.\n${line}` })
  })

  it('proposes nothing for what this computer does not have, and never shows the line', () => {
    // A project that does not exist, one of two with the same name, a desk that is not here, a verb it does not know.
    for (const line of ['ACTION: open Payroll', 'ACTION: open Launch day', 'ACTION: start Trading | Fund | Get rich', 'ACTION: open', 'ACTION: start']) {
      expect(read(`Sure.\n${line}`), line).toEqual({ text: 'Sure.' })
    }
    // In capitals the line is his, whatever it says: a verb he was never given is not shown either.
    expect(read('Sure.\nACTION: delete Cafe site')).toEqual({ text: 'Sure.' })
    // Only the last line counts: one quoted in the middle of an answer is text.
    expect(read('You could say:\nACTION: open Cafe site\nbut I would wait.')).toEqual({ text: 'You could say:\nACTION: open Cafe site\nbut I would wait.' })
    expect(read('No proposal here.')).toEqual({ text: 'No proposal here.' })
    expect(read('')).toEqual({ text: '' })
    // It names a project by an id or a path: neither is a name this computer has.
    expect(read('ACTION: open p1').action).toBeUndefined()
    expect(read('ACTION: open ../../etc').action).toBeUndefined()
  })

  it('keeps a proposal out of sight while the answer is still arriving', () => {
    expect(withoutAction('It is nearly done.\nACT')).toBe('It is nearly done.')
    expect(withoutAction('It is nearly done.\nACTION: op')).toBe('It is nearly done.')
    expect(withoutAction('It is nearly done.\nACTION: open Cafe si')).toBe('It is nearly done.')
    expect(withoutAction('It is nearly done.\nActually, wait.')).toBe('It is nearly done.\nActually, wait.')
    expect(withoutAction('AC')).toBe('AC')
    expect(withoutAction('')).toBe('')
  })

  it('words the button and the brief', () => {
    expect(actionLabel({ kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' })).toBe('Open Cafe site')
    expect(actionLabel({ kind: 'start', deskId: 'development', deskName: 'Development', name: 'Table booking' })).toBe('Start Table booking on a Development desk')
    expect(actionLabel({ kind: 'start', deskId: 'development', deskName: 'Development' })).toBe('Start a Development desk')
    const brief = actionBrief(desks)
    expect(brief).toContain('- Development: Build software in a repository.')
    expect(brief).toContain('You cannot open, create, move or start anything yourself. You propose it, and the person presses a button.')
    expect(brief).toContain('ACTION: open <the project\'s name>')
    expect(brief).toContain('ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>')
    expect(brief).toContain('For that setup form, leave out the folder and seats.')
    expect(brief).toContain('Use the longer form only if they ask to create the project and give you a folder')
    // With no desk here, Sparky is not told how to start one.
    expect(actionBrief([])).toContain('No desks are on this computer.')
    expect(actionBrief([])).not.toContain('ACTION: start')
  })
})
