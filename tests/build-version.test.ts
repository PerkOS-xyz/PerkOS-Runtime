import { expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(() => { throw new Error('git unavailable') }),
}))

it('loads build configuration with an unknown version when git is unavailable', async () => {
  const { default: config } = await import('../electron.vite.config')
  expect(config).toMatchObject({ main: { define: { __PERKOS_VERSION__: '"unknown"' } } })
})
