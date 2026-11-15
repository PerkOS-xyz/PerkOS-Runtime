import { describe, expect, it } from 'vitest'
import { actionBrief, actionLabel, readAction, withoutAction } from '../src/shared/sparky-actions'

const projects = [{ projectId: 'p1', orgId: 'o1', name: 'Cafe site' }, { projectId: 'p2', orgId: 'o1', name: 'Launch day' }, { projectId: 'p3', orgId: 'o2', name: 'Launch day' }]
const desks = [{ id: 'development', version: 1, tier: 'public' as const, name: 'Development', description: 'Build software in a repository.', seats: 3 }]
const read = (text: string) => readAction(text, projects, desks)

describe('what Sparky proposes from Home', () => {
  it('opens a project this computer has, by its name', () => {
    expect(read('It is two tasks from done.\n\nACTION: open Cafe site')).toEqual({ text: 'It is two tasks from done.', action: { kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' } })
    // As a model writes it: other case, quotes, a full stop, blank lines after.
    expect(read('Here it is.\naction:  OPEN  "cafe SITE".\n\n').action).toEqual({ kind: 'open', projectId: 'p1', orgId: 'o1', name: 'Cafe site' })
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

  it('proposes nothing for what this computer does not have, and never shows the line', () => {
    // A project that does not exist, one of two with the same name, a desk that is not here, a verb it does not know.
    for (const line of ['ACTION: open Payroll', 'ACTION: open Launch day', 'ACTION: start Trading | Fund | Get rich', 'ACTION: open', 'ACTION: start']) {
      expect(read(`Sure.\n${line}`), line).toEqual({ text: 'Sure.' })
    }
    expect(read('Sure.\nACTION: delete Cafe site')).toEqual({ text: 'Sure.\nACTION: delete Cafe site' })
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
    // With no desk here, Sparky is not told how to start one.
    expect(actionBrief([])).toContain('No desks are on this computer.')
    expect(actionBrief([])).not.toContain('ACTION: start')
  })
})
