import type { Context } from '@deepseek-ai/cordis'
import type { DeviceView, RuntimeStatus } from '../../../shared/contract'
import type { BotRuntime, RuntimeChatRequest, RuntimeChunk } from '../../core/runtime'
import { WorkOrders } from '../../core/work-orders'

declare module '@deepseek-ai/cordis' {
  interface Context {
    workOrders: WorkOrders
  }
}

export const name = 'runtime-session'
export const inject = ['runtimes']

class SessionRuntime implements BotRuntime {
  readonly id = 'session'
  readonly worksInFolders = true

  constructor(private readonly devices: () => DeviceView[], private readonly orders: WorkOrders) {}

  private builders(): DeviceView[] {
    return this.devices().filter(device => device.mcp === true && device.buildTasks === true)
  }

  async status(): Promise<RuntimeStatus> {
    const devices = this.builders()
    const models = devices.map(device => device.id)
    return {
      id: this.id,
      label: 'Outside session',
      where: 'On this computer',
      local: true,
      state: models.length ? 'ready' : 'needs-setup',
      detail: models.length ? 'Available for board tasks.' : 'Pair an MCP device and allow it to build tasks.',
      models,
      modelCatalog: devices.map(device => ({
        slug: device.id,
        displayName: device.online ? device.name : `${device.name} (not connected)`,
        contextWindow: 0,
      })),
      defaultModel: models[0] ?? '',
      actions: [],
    }
  }

  async *chat({ bot, model, workspace, messages, signal, taskWorkerRun }: RuntimeChatRequest): AsyncIterable<RuntimeChunk> {
    if (!workspace?.folder) {
      yield { type: 'text', delta: 'Outside sessions only work on board tasks.' }
      return
    }
    const device = this.builders().find(device => device.id === model)
    if (device === undefined) {
      throw new Error('The selected outside session must be paired and allowed to build tasks.')
    }
    if (!device.online) {
      throw new Error(`The outside session ${device.name} is not connected. Open it and connect it to PerkOS Runtime, then start the task again.`)
    }
    const prompt = messages.map(message => message.content).join('\n\n')
    const assignment = taskWorkerRun === undefined ? undefined : { ...taskWorkerRun, deviceId: device.id }
    const delta = await this.orders.offer({ agentId: bot.id, folder: workspace.folder, prompt }, { signal, assignment })
    yield { type: 'text', delta }
  }
}

export function apply(ctx: Context, config: { devices: () => DeviceView[] }): void {
  const orders = new WorkOrders()
  ctx.provide('workOrders', orders)
  const runtime = new SessionRuntime(config.devices, orders)
  ctx.effect(() => ctx.runtimes.add(runtime))
  ctx.on('remote/changed', () => { void ctx.runtimes.refresh(runtime.id) })
}
