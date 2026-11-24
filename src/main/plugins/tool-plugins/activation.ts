import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Command } from '../../../shared/plugin-api'
import type { PluginReadiness } from './readiness'

type Ready = Awaited<ReturnType<PluginReadiness['requireReady']>>

/** The seat's executor owns its sandbox and must stop its process tree on abort. */
export type PluginExecutor = (command: Command, env: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<unknown>

interface Activation {
  projectId: string
  pluginId: string
  current(): boolean
  stop(): Promise<void>
  invalidate(): void
}

export class PluginActivations {
  private readonly active = new Map<string, Activation>()

  constructor(private readonly ctx: Context) {}

  async activate(options: {
    key: string
    projectId: string
    pluginId: string
    current(): boolean
    ready(): Promise<Ready>
    invalidate(token: string): void
    executionFailed(token: string): void
    execute: PluginExecutor
    signal?: AbortSignal
    shell?: (id: string, command: Command) => boolean
    stage?: (approved: Ready, signal: AbortSignal) => Promise<void>
    onStop?: () => void
    cleanup?: () => Promise<void>
  }) {
    const { key, projectId, pluginId, current, ready, invalidate, executionFailed, execute, signal } = options
    const previous = this.active.get(key)
    const commands = new Map<string, Command>()
    const running = new Set<Promise<unknown>>()
    const controller = new AbortController()
    let fiber: Fiber | undefined
    let approved: Ready | undefined
    let stopped: Promise<void> | undefined
    let staging: Promise<void> | undefined

    const stop = () => {
      if (stopped) return stopped
      if (this.active.get(key) === activation) this.active.delete(key)
      stopped = Promise.resolve().then(async () => {
        await Promise.allSettled([fiber?.dispose(), previous?.stop(), staging])
        await options.cleanup?.()
      })
      signal?.removeEventListener('abort', cancel)
      controller.abort()
      options.onStop?.()
      return stopped
    }
    const cancel = () => { void stop() }
    const activation = { projectId, pluginId, current, stop, invalidate: () => { if (approved) invalidate(approved.token) } }
    const assertCurrent = () => {
      controller.signal.throwIfAborted()
      if (!current()) {
        activation.invalidate()
        cancel()
        throw new Error('The plugin activation changed. Review the plugin on the project board.')
      }
    }

    const checkReady = async () => {
      let onAbort!: () => void
      const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(controller.signal.reason)
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([cancelled, ready()])
      } finally {
        controller.signal.removeEventListener('abort', onAbort)
      }
    }

    signal?.throwIfAborted()
    signal?.addEventListener('abort', cancel, { once: true })
    this.active.set(key, activation)
    try {
      await previous?.stop()
      assertCurrent()
      approved = await checkReady()
      assertCurrent()
      const { manifest } = approved.release
      let registrationError: unknown
      const scope = this.ctx.plugin((ctx: Context) => {
        ctx.effect(() => async () => {
          cancel()
          await Promise.allSettled(running)
        })
        try {
          for (const use of manifest.use) {
            if (use.kind !== 'shell' || options.shell?.(use.id, use.command) === false) continue
            if (commands.has(use.id)) throw new Error(`Duplicate plugin command ${use.id}.`)
            ctx.effect(() => {
              commands.set(use.id, use.command)
              return () => { commands.delete(use.id) }
            })
          }
          if (!commands.size && !options.stage) throw new Error('This plugin has no Runtime shell commands.')
        } catch (error) {
          registrationError = error
        }
      })
      fiber = scope
      await scope
      assertCurrent()
      if (registrationError) throw registrationError
      staging = options.stage?.(approved, controller.signal)
      await staging
      assertCurrent()

      const { token } = approved
      const env = Object.freeze({ ...manifest.settings.env })
      return {
        commands: [...commands.keys()],
        dispose: stop,
        invoke: async (id: string, callSignal?: AbortSignal) => {
          callSignal?.throwIfAborted()
          assertCurrent()
          const command = commands.get(id)
          if (!command) throw new Error(`Unknown plugin command ${id}.`)
          const checked = await checkReady().catch(async error => {
            if (options.stage) await stop()
            throw error
          })
          assertCurrent()
          if (checked.token !== token) {
            invalidate(token)
            await stop()
            throw new Error('The plugin configuration changed. Review the plugin on the project board.')
          }
          const call = Promise.resolve().then(() => {
            assertCurrent()
            return execute(structuredClone(command), env, callSignal ? AbortSignal.any([callSignal, controller.signal]) : controller.signal)
          })
          running.add(call)
          try {
            const result = await call
            controller.signal.throwIfAborted()
            return result
          } catch (error) {
            if (!controller.signal.aborted) {
              executionFailed(token)
              if (options.stage) await stop()
              throw new Error(`${pluginId} command ${id} failed. Recheck its tool requirements on the project board.`, { cause: error })
            }
            throw error
          } finally {
            running.delete(call)
          }
        },
      }
    } catch (error) {
      await stop()
      throw error
    }
  }

  discardChanged(): void {
    for (const activation of this.active.values()) {
      if (!activation.current()) {
        activation.invalidate()
        void activation.stop()
      }
    }
  }

  async revoke(projectId: string, pluginId: string): Promise<void> {
    await Promise.all([...this.active.values()].filter(activation =>
      activation.projectId === projectId && activation.pluginId === pluginId).map(activation => activation.stop()))
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.active.values()].map(activation => activation.stop()))
  }
}
