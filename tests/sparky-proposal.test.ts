import { describe, expect, it } from 'vitest'
import { homeProposalBrief, parseHomeProposal, parseProposal } from '../src/shared/sparky-proposal'

describe('Home delegate proposals', () => {
  const admin = { project: 'console', kind: 'delegate', key: 'admin', brief: 'Publish desks.' }
  const api = { project: 'catalogue', kind: 'delegate', key: 'api', brief: 'Serve published desks.' }
  const parse = (...actions: unknown[]) => parseHomeProposal(JSON.stringify(actions))

  it('preserves proposal order and accepts a need on a later delegate', () => {
    expect(parse({ ...api, needs: ['@admin'] }, admin)).toEqual([
      { projectId: 'catalogue', delegate: { key: 'api', brief: api.brief, needs: ['@admin'] } },
      { projectId: 'console', delegate: { key: 'admin', brief: admin.brief, needs: [] } },
    ])
    expect(homeProposalBrief).toContain('its Sparky PM writes them')
    expect(homeProposalBrief).toContain('"needs":["@admin"]')
  })

  it('keeps only a stated result dependency when checking Home block order against a request', () => {
    const need = 'The catalogue needs the published desks from the console.'
    const json = JSON.stringify([
      { ...admin, needs: ['@api'] },
      { ...api, needs: ['@admin'], waitReasons: { '@admin': need } },
    ])
    expect(parseHomeProposal(json, `Block 1. Publish desks. Block 2. Serve desks. ${need}`)
      .map(entry => entry.delegate?.needs)).toEqual([[], ['@admin']])
  })

  it.each([
    [[{ ...admin, mode: 'other' }], 'The delegate mode must be "existing" or omitted.'],
    [[{ ...admin, mode: 'existing', needs: ['@api'] }, api], 'Existing-task delegates cannot have prerequisites.'],
    [[{ ...admin, needs: ['@api'] }, { ...api, mode: 'existing' }], 'A delegate cannot wait on an existing-task delegate.'],
    [[{ ...admin, key: undefined }], 'Use 1 to 30 lowercase letters, digits or dashes for the delegate key.'],
    [[{ ...admin, key: 'Ad_min' }], 'Use 1 to 30 lowercase letters, digits or dashes for the delegate key.'],
    [[{ ...admin, key: 'a'.repeat(31) }], 'Use 1 to 30 lowercase letters, digits or dashes for the delegate key.'],
    [[{ ...admin, brief: undefined }], 'The delegate brief must be text.'],
    [[{ ...admin, brief: ' ' }], 'The delegate brief is empty.'],
    [[{ ...admin, brief: 'a'.repeat(2001) }], 'The delegate brief is too long. Use at most 2000 characters.'],
    [[{ ...admin, needs: '@api' }], 'Delegate needs must be a list of @key references.'],
    [[{ ...admin, needs: ['api'] }], 'Write each delegate need as an @key reference.'],
    [[{ ...admin, needs: ['@api'] }], 'Delegate "admin" needs @api, which is missing from the proposal.'],
    [[{ ...admin, needs: ['@api', '@api'] }, api], 'Delegate "admin" repeats a need.'],
    [[{ ...admin, needs: ['@admin'] }], 'Delegate "admin" cannot need itself.'],
    [[{ ...admin, needs: ['@api'] }, { ...api, needs: ['@admin'] }], 'Delegate needs form a circle.'],
    [[admin, { ...api, key: 'admin' }], 'The delegate key "admin" is repeated.'],
    [[admin, { project: 'catalogue', kind: 'create', key: 'admin', name: 'Create desks' }], 'The delegate key "admin" is repeated.'],
    [[admin, { ...api, project: 'console' }], 'Use only one delegate for project "console".'],
    [Array.from({ length: 6 }, (_, index) => ({ ...admin, key: `k-${index}`, project: `p-${index}` })), 'Use at most five delegates in one proposal.'],
  ])('refuses %j with a sentence', (actions, reason) => {
    expect(() => parse(...actions)).toThrow(new Error(reason))
  })

  it('preserves the existing Home action shapes', () => {
    const actions = [
      { kind: 'create', name: 'Build desk', key: 'desk' },
      { kind: 'update', task: 'TASK-1', waits: ['@desk'] },
      { kind: 'start', task: '@desk' },
      { kind: 'done', task: 'TASK-2', reason: 'Already merged' },
    ]
    expect(parse(...actions.map(action => ({ ...action, project: 'console' })))).toEqual(
      parseProposal(JSON.stringify(actions)).map(action => ({ projectId: 'console', action })),
    )
  })
})
