import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cliLines, runCli } from '../src/main/core/cli'

let dir: string
let cli: string
let userBin: string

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
  cli = join(cliBin, 'agent')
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
