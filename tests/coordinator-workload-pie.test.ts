import { expect, it, vi } from 'vitest'
import { Coordinator } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'

function fixture({ unreachable = false, doneOnly = false } = {}) {
  const client = new Coordinator()
  const call = vi.spyOn(client, 'call').mockImplementation(async (method, args = []) => {
    switch (method) {
      case 'nodes.self':
        return { id: 'local', name: 'Laptop' }
      case 'nodes.list':
        return [
          { id: 'studio', name: 'Studio', state: 'online' },
          { id: 'office', name: 'Office', state: 'online' },
        ]
      case 'tasks.list':
        return [
          { id: '1', status: 'Backlog', createdOn: 'local' },
          { id: '2', status: 'In progress', ownerNode: 'local' },
          { id: '3', status: 'Review', ownerNode: 'studio' },
          { id: '4', status: 'Done', ownerNode: 'office' },
        ].filter(task => !doneOnly || task.status === 'Done')
      case 'nodes.call':
        if (unreachable && args[0] === 'studio') throw new Error('Computer did not answer.')
        return args[1] === 'tasks.work' ? [] : undefined
      case 'tasks.work':
        return []
      case 'nodes.load':
      case 'nodes.builderStatus':
      case 'router.status':
      case 'bots.list':
        return undefined
      default:
        throw new Error(`Unexpected call ${method}`)
    }
  })
  return { client, call }
}

const openTasksPie = {
  title: 'Open tasks by computer',
  kind: 'pie',
  slices: [
    { label: 'Laptop', value: 2, percent: 67 },
    { label: 'Studio', value: 1, percent: 33 },
    { label: 'Office', value: 0, percent: 0 },
  ],
}

it('includes an online computer with zero open tasks in the pie', async () => {
  const { client } = fixture()
  expect(await callTool(client, 'workload', { project: 'project' })).toMatchObject({
    charts: expect.arrayContaining([openTasksPie]),
  })
})

it('uses board counts and preserves the other shares when a computer cannot answer', async () => {
  const { client, call } = fixture({ unreachable: true })
  expect(await callTool(client, 'workload', { project: 'project' })).toMatchObject({
    computers: expect.arrayContaining([
      expect.objectContaining({ id: 'studio', online: false, reason: 'Computer did not answer.' }),
    ]),
    charts: expect.arrayContaining([openTasksPie]),
  })
  expect(call).toHaveBeenCalledWith('nodes.call', ['studio', 'nodes.load', [expect.any(Number)]])
})

it('returns zero shares for every computer when all tasks are done', async () => {
  const { client } = fixture({ doneOnly: true })
  expect(await callTool(client, 'workload', { project: 'project' })).toMatchObject({
    charts: expect.arrayContaining([{
      title: 'Open tasks by computer',
      kind: 'pie',
      slices: ['Laptop', 'Studio', 'Office'].map(label => ({ label, value: 0, percent: 0 })),
    }]),
  })
})

it('returns zero percentages when there are no agents', async () => {
  const { client } = fixture()
  expect(await callTool(client, 'workload', { project: 'project' })).toMatchObject({
    charts: expect.arrayContaining([
      { title: 'Agent status across computers', kind: 'pie', slices: [
        { label: 'Busy', value: 0, percent: 0 },
        { label: 'Idle', value: 0, percent: 0 },
      ] },
    ]),
  })
})
