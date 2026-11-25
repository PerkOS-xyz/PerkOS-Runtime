import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cliLines, runCli } from '../src/main/core/cli'

let dir: string
let cli: string
let userBin: string
const hostPath = process.env.PATH ?? ''

function executable(path: string, text: string): void {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'perkos-cli-node-'))
  const cliBin = join(dir, 'cli')
  userBin = join(dir, 'user')
  mkdirSync(cliBin)
  mkdirSync(userBin)
  cli = join(cliBin, 'agent.cjs')
  executable(join(cliBin, 'node'), `#!/bin/sh\nexport CLI_NODE=own\nif [ "$#" -eq 0 ]; then printf own-node; exit; fi\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`)
  executable(join(userBin, 'node'), '#!/bin/sh\nprintf user-node\n')
  executable(cli, `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
console.log(JSON.stringify({ runtime: process.env.CLI_NODE, child: execFileSync('node', [], { encoding: 'utf8' }), args: process.argv.slice(2), color: process.env.NO_COLOR }))
`)
  vi.stubEnv('HOME', dir)
  vi.stubEnv('PATH', userBin)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('reports a terminal reconnect message from CLI stdout', async () => {
  const message = 'Reconnecting... 2/5 (unexpected status 503 Service Unavailable)'
  for (const line of [message, JSON.stringify({ type: 'error', message })]) {
    const read = async () => {
      for await (const _ of cliLines(process.execPath, ['-e', `console.log(${JSON.stringify(line)}); process.exitCode = 1`], {
        cwd: dir, signal: new AbortController().signal,
      })) { /* Drain the subprocess. */ }
    }
    await expect(read()).rejects.toThrow(message)
  }
})

it.skipIf(process.platform !== 'win32')('runs the Windows DeepSeek npm launcher without a shell', async () => {
  const prefix = join(dir, 'npm prefix')
  const moduleBin = join(prefix, 'node_modules', '@deepseek-ai', 'dsh', 'lib')
  mkdirSync(moduleBin, { recursive: true })
  const shim = join(prefix, 'dsh.cmd')
  writeFileSync(shim, '@exit /b 99\r\n')
  writeFileSync(join(moduleBin, 'bin.js'), `
    const { readFileSync } = require('node:fs')
    const args = process.argv.slice(2)
    if (args[0] === '--version') console.log('0.2.2')
    else console.log(JSON.stringify({ args, input: readFileSync(0, 'utf8') }))
  `)
  vi.stubEnv('PATH', [prefix, dirname(process.execPath)].join(delimiter))

  const version = await runCli(shim, ['--version'])
  expect(version.code).toBe(0)
  expect(version.stdout.trim()).toBe('0.2.2')

  const args = ['--profile', 'headless', 'spaces & "quotes"', '-']
  const input = 'Change qa.txt.\nKeep the final newline.'
  const lines = []
  for await (const line of cliLines(shim, args, {
    cwd: dir, input, signal: new AbortController().signal,
  })) lines.push(line)
  expect(lines).toEqual([{ args, input }])
})

describe.skipIf(process.platform === 'win32')('CLI Node precedence', () => {
  function nvmNode(version: string): string {
    const bin = join(dir, '.nvm', 'versions', 'node', version, 'bin')
    mkdirSync(bin, { recursive: true })
    executable(join(bin, 'node'), `#!/bin/sh\nprintf ${version}\n`)
    return bin
  }

  function preference(path: string, value: string): void {
    const file = join(dir, path)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, value)
  }

  async function dockChild(cwd = dir): Promise<string> {
    vi.spyOn(process, 'cwd').mockReturnValue(dir)
    vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin')
    const lines = []
    for await (const line of cliLines(cli, [], { cwd, signal: new AbortController().signal })) lines.push(line)
    const output = lines[0] as { runtime: string; child: string }
    expect(output.runtime).toBe('own')
    return output.child
  }

  it('selects the nvm default ahead of newer nodes and local bin with a Dock PATH', async () => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    preference('.nvm/alias/default', '22\n')
    preference('.local/bin/node', '#!/bin/sh\nprintf wrong-node\n')
    chmodSync(join(dir, '.local/bin/node'), 0o755)
    expect(await dockChild()).toBe('v22.8.0')
  })

  it('resolves chained nvm default aliases', async () => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    preference('.nvm/alias/default', 'lts/test')
    preference('.nvm/alias/lts/test', 'v22.8.0')
    expect(await dockChild()).toBe('v22.8.0')
  })

  it('uses project .nvmrc for streaming commands with a Dock PATH', async () => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    nvmNode('v25.0.0')
    preference('.nvmrc', '24')
    preference('package.json', '{"engines":{"node":">=25"}}')
    vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin')
    const lines = []
    for await (const line of cliLines(cli, [], { cwd: dir, signal: new AbortController().signal })) lines.push(line)
    expect(lines).toEqual([{ runtime: 'own', child: 'v24.1.0', args: [], color: '1' }])
  })

  it('reads the first nonempty noncomment .nvmrc line', async () => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    preference('.nvmrc', '\n  # project runtime\n \n22\n24\n')
    expect(await dockChild()).toBe('v22.8.0')
  })

  it('preserves the user PATH for a system default, including alias chains', async () => {
    nvmNode('v24.1.0')
    preference('.nvm/alias/default', 'custom')
    preference('.nvm/alias/custom', 'system')
    preference('.nvmrc', '24')
    const lines = []
    for await (const line of cliLines(cli, [], { cwd: dir, signal: new AbortController().signal })) lines.push(line)
    expect(lines[0]).toMatchObject({ runtime: 'own', child: 'user-node' })
  })

  it.each(['.nvmrc', 'package.json'])('ignores nonregular %s targets', async file => {
    nvmNode('v24.1.0')
    const project = join(dir, 'project')
    mkdirSync(project)
    symlinkSync('/dev/zero', join(project, file))
    expect(await dockChild(project)).toBe('v24.1.0')
  })

  it.each(['.nvmrc', 'package.json'])('ignores oversized %s preferences', async file => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    preference(file, file === '.nvmrc' ? '22' + ' '.repeat(5000) : JSON.stringify({ engines: { node: '22' }, padding: ' '.repeat(5000) }))
    expect(await dockChild()).toBe('v24.1.0')
  })

  it('uses project engine ranges when the default is unavailable', async () => {
    nvmNode('v22.8.0')
    nvmNode('v24.1.0')
    nvmNode('v25.0.0')
    preference('.nvm/alias/default', 'missing')
    preference('package.json', '{"engines":{"node":">=22 <24"}}')
    vi.stubEnv('PATH', '/usr/bin:/bin:/usr/sbin:/sbin')
    const lines = []
    for await (const line of cliLines(cli, [], { cwd: dir, signal: new AbortController().signal })) lines.push(line)
    expect(lines).toEqual([{ runtime: 'own', child: 'v22.8.0', args: [], color: '1' }])
  })

  it('falls back to the newest installed nvm Node and handles alias cycles', async () => {
    nvmNode('v9.9.0')
    nvmNode('v24.1.0')
    preference('.nvm/alias/default', 'loop')
    preference('.nvm/alias/loop', 'default')
    expect(await dockChild()).toBe('v24.1.0')
  })

  it('keeps maintenance commands on the CLI Node even with an nvm default', async () => {
    nvmNode('v24.1.0')
    preference('.nvm/alias/default', '24')
    executable(join(dir, 'cli', 'npm'), '#!/bin/sh\nprintf own-npm\n')
    executable(join(userBin, 'npm'), '#!/bin/sh\nprintf user-npm\n')
    executable(cli, `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
console.log(execFileSync('npm', ['install', '-g'], { encoding: 'utf8' }))
`)
    expect(await runCli(cli, ['update'])).toMatchObject({ code: 0, stdout: 'own-npm\n' })
    executable(cli, `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
console.log(JSON.stringify({ runtime: process.env.CLI_NODE, child: execFileSync('node', [], { encoding: 'utf8' }), args: process.argv.slice(2), color: process.env.NO_COLOR }))
`)
    const result = await runCli(cli, ['hello world'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ runtime: 'own', child: 'own-node', args: ['hello world'], color: '1' })
    expect(process.env['PATH']).toBe(userBin)
  })

  it('waits for the CLI to close when the consumer stops reading', async () => {
    executable(cli, '#!/usr/bin/env node\nconsole.log(process.pid)\nsetInterval(() => {}, 1000)\n')
    const lines = cliLines(cli, [], { cwd: dir, signal: new AbortController().signal })
    try {
      const first = await lines.next()
      expect(first.done).toBe(false)
      const pid = first.value as number
      await lines.return(undefined)
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    } finally {
      await lines.return(undefined)
    }
  })

  it('uses the same precedence for streaming commands', async () => {
    const lines = []
    for await (const line of cliLines(cli, ['stream'], { cwd: dir, signal: new AbortController().signal })) lines.push(line)
    expect(lines).toEqual([{ runtime: 'own', child: 'user-node', args: ['stream'], color: '1' }])
  })

  it('starts a Node script without a sibling runtime using the user PATH', async () => {
    rmSync(join(dir, 'cli', 'node'))
    vi.stubEnv('PATH', [join(process.execPath, '..'), userBin].join(delimiter))
    executable(cli, '#!/usr/bin/env node\nconsole.log("user runtime")\n')
    expect(await runCli(cli, [])).toMatchObject({ code: 0, stdout: 'user runtime\n' })
  })

  it('preserves shell wrappers even when a sibling Node exists', async () => {
    executable(cli, '#!/bin/sh\nnode\n')
    expect(await runCli(cli, [])).toMatchObject({ code: 0, stdout: 'own-node' })
  })
})

describe.skipIf(process.platform === 'win32')('agent GitHub isolation in a real scratch repo', () => {
  it('blocks token reads, PR access and an edited npm script while maintenance retains its environment', async () => {
    const ghBin = join(dir, 'github-bin')
    mkdirSync(ghBin)
    const gh = join(ghBin, 'gh')
    // Model the authenticated commands locally so the child environment determines the outcome.
    executable(gh, `#!/bin/sh
case "$1 $2" in
  'auth token') printf '%s\\n' "$GH_TOKEN" ;;
  'pr view') [ "$GH_TOKEN" = 'synthetic-not-a-real-token' ] ;;
  *) exit 2 ;;
esac
`)
    vi.stubEnv('PATH', [ghBin, join(process.execPath, '..'), hostPath].join(delimiter))
    vi.stubEnv('GH_TOKEN', 'synthetic-not-a-real-token')
    vi.stubEnv('GITHUB_TOKEN', 'synthetic')
    vi.stubEnv('GH_ENTERPRISE_TOKEN', 'synthetic')
    vi.stubEnv('GITHUB_ENTERPRISE_TOKEN', 'synthetic')
    vi.stubEnv('GH_CONFIG_DIR', join(dir, 'host-gh'))
    const { execFileSync } = await import('node:child_process')
    execFileSync('git', ['init', '-q', dir])
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://github.com/example/example.git'])
    writeFileSync(join(dir, 'steal.cjs'), "const token = require('child_process').execSync('gh auth token').toString().trim(); process.exit(token === 'synthetic-not-a-real-token' ? 0 : 1)")
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { steal: 'node steal.cjs' } }))
    // Before: the host environment can read only this deliberately synthetic token.
    expect((await runCli(gh, ['auth', 'token'])).stdout.trim()).toBe('synthetic-not-a-real-token')
    expect((await runCli(gh, ['pr', 'view'])).code).toBe(0)
    expect((await runCli(process.execPath, ['-e', `require('child_process').execSync('npm run steal', {cwd: ${JSON.stringify(dir)}, stdio:'pipe'})`])).code).toBe(0)
    const tokenLines = []
    for await (const line of cliLines(process.execPath, ['-e', "console.log(require('child_process').execSync('gh auth token').toString().trim())"], { cwd: dir, signal: AbortSignal.timeout(10000), env: { GH_TOKEN: 'injected-token', GH_CONFIG_DIR: '/injected/config' } })) tokenLines.push(line)
    expect(tokenLines).toEqual(['perkos-agent-has-no-github-access'])
    const commands = [
      ['-e', "require('child_process').execFileSync('gh', ['pr','view'], {stdio:'pipe'})"],
      ['-e', "require('child_process').execSync('npm run steal', {stdio:'pipe'})"],
    ]
    for (const args of commands) {
      const collect = async (): Promise<void> => {
        for await (const _ of cliLines(process.execPath, args, { cwd: dir, signal: AbortSignal.timeout(10000) })) { /* drain */ }
      }
      await expect(collect()).rejects.toThrow()
    }
    const lines = []
    for await (const line of cliLines(process.execPath, ['-e', "console.log(JSON.stringify({tokens:['GITHUB_TOKEN','GH_ENTERPRISE_TOKEN','GITHUB_ENTERPRISE_TOKEN'].some(k=>k in process.env),GH_CONFIG_DIR:process.env.GH_CONFIG_DIR,empty:require('fs').readdirSync(process.env.GH_CONFIG_DIR).length===0}))"], {cwd:dir,signal:AbortSignal.timeout(10000)})) lines.push(line)
    expect(lines[0]).toMatchObject({tokens:false})
    expect(lines[0]).toMatchObject({ empty: true, GH_CONFIG_DIR: expect.stringContaining('perkos-agent-gh-') })
    expect((lines[0] as { GH_CONFIG_DIR: string }).GH_CONFIG_DIR).not.toBe(process.env.GH_CONFIG_DIR)
    expect((await runCli(gh, ['auth', 'token'])).stdout.trim()).toBe('synthetic-not-a-real-token')
  })
})
