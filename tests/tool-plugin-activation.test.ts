import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import { expect, test, vi } from 'vitest'
import { PluginActivations, type PluginExecutor } from '../src/main/plugins/tool-plugins/activation'
import { parsePluginManifest } from '../src/shared/plugin-api'
import sdk from './fixtures/tool-plugins/sdk-required-tools.json'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const manifest = parsePluginManifest(JSON.stringify(sdk.cases[0]!.manifest))

function options(projectId: string, version: string, execute: PluginExecutor, use = manifest.use) {
  return {
    key: projectId,
    projectId,
    pluginId: manifest.id,
    current: () => true,
    ready: async () => ({
      token: projectId + version,
      release: { status: 'available' as const, id: manifest.id, version, sha256: 'a'.repeat(64),
        directory: 'cache/' + version, manifest: { ...manifest, version, use, settings: { env: { VERSION: version } } } },
    }),
    invalidate: vi.fn(),
    executionFailed: vi.fn(),
    execute,
  }
}

test('rolls back a duplicate registration midway and can activate again', async () => {
  const ctx = new Context()
  const adapters = new PluginActivations(ctx)
  const execute = vi.fn(async () => 'done')
  try {
    const duplicate = options('project', '0.1.0', execute, [...manifest.use, ...manifest.use])
    const scope = vi.spyOn(ctx, 'plugin')
    await expect(adapters.activate(duplicate)).rejects.toThrow('Duplicate plugin command')
    expect(scope.mock.results[0]?.value.uid).toBeNull()
    expect(execute).not.toHaveBeenCalled()
    const retry = await adapters.activate(options('project', '0.1.0', execute))
    expect(retry.commands).toEqual(['version'])
    await expect(retry.invoke('version')).resolves.toBe('done')
    await retry.dispose()
    expect(scope.mock.results[1]?.value.uid).toBeNull()
  } finally {
    await ctx.fiber.dispose()
  }
})

test('scopes coexist across projects and disposal waits for the owned execution to stop', async () => {
  const ctx = new Context()
  const adapters = new PluginActivations(ctx)
  const start = deferred<void>()
  const stopped = vi.fn()
  const execute: PluginExecutor = async (_command, env, signal) => {
    if (env.VERSION === '0.2.0') return env.VERSION
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const kill = () => { child.kill('SIGKILL') }
    signal.addEventListener('abort', kill, { once: true })
    try {
      start.resolve()
      await once(child, 'close')
      stopped()
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', kill)
    }
  }
  try {
    const old = await adapters.activate(options('old', '0.1.0', execute))
    const recent = await adapters.activate(options('recent', '0.2.0', execute))
    const running = old.invoke('version')
    const cancelled = expect(running).rejects.toMatchObject({ name: 'AbortError' })
    await start.promise
    await expect(recent.invoke('version')).resolves.toBe('0.2.0')
    await adapters.revoke('old', manifest.id)
    expect(stopped).toHaveBeenCalledOnce()
    await cancelled
    await expect(old.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
    await expect(recent.invoke('version')).resolves.toBe('0.2.0')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('cancellation during readiness never publishes a scope', async () => {
  const ctx = new Context()
  const adapters = new PluginActivations(ctx)
  const execute = vi.fn(async () => 'done')
  const config = options('project', '0.1.0', execute)
  const controller = new AbortController()
  const probe = deferred<Awaited<ReturnType<typeof config.ready>>>()
  const scope = vi.spyOn(ctx, 'plugin')
  try {
    const activating = adapters.activate({ ...config, ready: () => probe.promise, signal: controller.signal })
    await Promise.resolve()
    controller.abort()
    await expect(activating).rejects.toMatchObject({ name: 'AbortError' })
    probe.resolve(await config.ready())
    expect(scope).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  } finally {
    await ctx.fiber.dispose()
  }
})
