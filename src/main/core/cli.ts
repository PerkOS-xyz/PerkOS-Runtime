/**
 * Running the person's own command-line agents (Claude Code, Codex, Grok) as
 * they installed and signed in to them. The app only starts the vendor's
 * binary; it never reads or copies the vendor's login.
 */
import { connectionDrop } from '../../shared/runtime-exits'
import { field } from './json'
import { agentEnvironment } from './agent-env'
import { projectEnvironment } from './project-env'
import { launchCli } from './perf'
import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, fstatSync, constants, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { rcompare, satisfies, valid } from 'semver'

/**
 * Folders a CLI installer or a Node version manager usually puts binaries in.
 * An app opened from the Dock starts with a short PATH, so these are searched too.
 * @param home - the person's home folder.
 * @param platform - the operating system.
 * @returns candidate folders, most specific first.
 */
export function binaryDirs(home = homedir(), platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') {
    const appData = process.env['APPDATA'] ?? join(home, 'AppData', 'Roaming')
    return [join(appData, 'npm'), join(home, '.local', 'bin')]
  }
  const nvm = join(home, '.nvm', 'versions', 'node')
  const nvmBins = existsSync(nvm)
    ? readdirSync(nvm).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(version => join(nvm, version, 'bin'))
    : []
  return [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.grok', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.volta', 'bin'),
    ...nvmBins,
    // The ChatGPT desktop app on macOS ships the Codex CLI inside its bundle.
    ...(platform === 'darwin'
      ? ['/Applications', join(home, 'Applications')].map(apps => join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin'))
      : []),
  ]
}

/**
 * @param name - the binary's name, such as `claude`.
 * @param env - the environment whose PATH is searched first.
 * @returns the binary's path, or undefined when it is not installed.
 */
export function findCli(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exe = process.platform === 'win32'
    ? name === 'dsh' ? ['dsh.exe', 'dsh.cmd'] : [`${name}.cmd`, `${name}.exe`]
    : [name]
  // npm puts every parent folder's `node_modules/.bin` on PATH for its scripts; those hold project tools, not the person's CLI.
  const fromPath = (env['PATH'] ?? '').split(delimiter).filter(dir => dir !== '' && !/node_modules[\\/]\.bin[\\/]?$/.test(dir))
  const dirs = [...fromPath, ...binaryDirs()]
  for (const dir of dirs) {
    for (const file of exe) {
      const candidate = join(dir, file)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** Missing or unreadable preferences fall through to the next available runtime. */
function readPreference(path: string): string | undefined {
  let fd: number | undefined
  try {
    // Nonblocking open also prevents a FIFO from hanging before the file check.
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return undefined
    const buffer = Buffer.alloc(4097)
    const length = readSync(fd, buffer, 0, buffer.length, 0)
    if (length > 4096) return undefined
    return buffer.toString('utf8', 0, length).trim()
  } catch { return undefined }
  finally { if (fd !== undefined) closeSync(fd) }
}

/** Resolve nvm aliases and version ranges against installed, usable versions. */
function preferredNodeBin(cwd: string): string | undefined {
  const nvm = join(homedir(), '.nvm')
  const root = join(nvm, 'versions', 'node')
  let versions: string[]
  try {
    versions = readdirSync(root).filter(version => valid(version) && existsSync(join(root, version, 'bin', 'node'))).sort(rcompare)
  } catch { return undefined }
  const resolve = (preference: string | undefined, seen = new Set<string>()): string | undefined => {
    if (preference === 'system') return 'system'
    if (!preference || seen.has(preference)) return undefined
    seen.add(preference)
    // Alias names are relative to nvm's alias directory, including lts/*.
    if (!preference.includes('..') && !preference.startsWith('/')) {
      const alias = readPreference(join(nvm, 'alias', preference))
      if (alias) return resolve(alias, seen)
    }
    if (preference === 'node' || preference === 'stable' || preference === '*') return versions[0]
    return versions.find(version => satisfies(version, preference))
  }
  let selected = resolve(readPreference(join(nvm, 'alias', 'default')))
  // Walk up from the command's working folder, as project tools do.
  for (let folder = cwd; !selected; folder = dirname(folder)) {
    selected = resolve(readPreference(join(folder, '.nvmrc'))?.split(/\r?\n/).map(line => line.trim()).find(line => line !== '' && !line.startsWith('#')))
    if (!selected) {
      try {
        const pkg = JSON.parse(readPreference(join(folder, 'package.json')) ?? '{}') as { engines?: { node?: string } }
        selected = resolve(pkg.engines?.node)
      } catch { /* Invalid project metadata does not prevent launching the agent. */ }
    }
    if (folder === dirname(folder)) break
  }
  const version = selected ?? versions[0]
  return version && version !== 'system' ? join(root, version, 'bin') : undefined
}

/**
 * Agent work prefers the user Node; maintenance keeps the CLI runtime first. Neither carries the app's own
 * build mode: a vendor's program runs as it would from the person's terminal.
 */
function envFor(binary: string, cwd?: string): NodeJS.ProcessEnv {
  const nodeBin = cwd === undefined ? dirname(binary) : preferredNodeBin(cwd)
  const env = projectEnvironment()
  return { ...env, PATH: [nodeBin, process.env['PATH'] ?? '', ...binaryDirs(), dirname(binary)].filter(Boolean).join(delimiter), NO_COLOR: '1' }
}

/** Use a Node script's sibling runtime without putting it first on child commands' PATH. */
function commandFor(binary: string, args: readonly string[]): { command: string; args: readonly string[] } {
  const node = join(dirname(binary), process.platform === 'win32' ? 'node.exe' : 'node')
  if (process.platform === 'win32' && basename(binary).toLowerCase() === 'dsh.cmd') {
    // npm's global batch shim cannot be spawned directly. Run its JavaScript entry point without cmd.exe.
    const entry = join(dirname(binary), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    const nodeExe = [dirname(binary), ...(process.env['PATH'] ?? '').split(delimiter)]
      .filter(isAbsolute)
      .map(folder => join(folder, 'node.exe'))
      .find(existsSync)
    if (nodeExe !== undefined && isAbsolute(entry) && existsSync(entry)) {
      return { command: nodeExe, args: [entry, ...args] }
    }
  }
  if (existsSync(node)) {
    let fd: number | undefined
    try {
      fd = openSync(binary, 'r')
      const header = Buffer.alloc(256)
      const length = readSync(fd, header, 0, header.length, 0)
      if (/^#![^\r\n]*\bnode(?:[ \t]*)(?:\r?\n|$)/.test(header.toString('utf8', 0, length))) {
        return { command: node, args: [binary, ...args] }
      }
    } catch {
      // Let spawn report missing or unreadable commands as before.
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  return { command: binary, args }
}

export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

const cliRuntimes = new Map([['claude', 'claude-code'], ['codex', 'codex'], ['grok', 'grok'], ['dsh', 'dsh'], ['gemini', 'gemini-cli']])
const cliCommands = new Map([
  ['--version', 'version'], ['--help', 'help'], ['auth status', 'auth.status'], ['auth logout', 'logout'],
  ['login status', 'login.status'], ['debug models', 'debug.models'], ['models', 'models'], ['logout', 'logout'], ['update', 'update'],
])

function trackedLaunch<T extends ChildProcess>(binary: string, args: readonly string[], spawn: () => T, completionSignal?: AbortSignal): T {
  const runtime = cliRuntimes.get(basename(binary).replace(/\.(?:exe|cmd|bat)$/i, ''))
  if (runtime === undefined) return spawn()
  const command = cliCommands.get(args.slice(0, 2).join(' ')) ?? cliCommands.get(args[0] ?? '') ?? 'turn'
  return launchCli(runtime, command, spawn, completionSignal)
}

/**
 * Run a CLI to completion and collect what it printed.
 * @param binary - path to the CLI.
 * @param args - its arguments.
 * @param timeoutMs - how long it may run before it is stopped.
 * @param env - variables set for this run on top of the usual ones.
 * @returns exit code and output.
 */
export async function runCli(binary: string, args: readonly string[], timeoutMs = 15_000, env: NodeJS.ProcessEnv = {}): Promise<CliResult> {
  return new Promise(resolve => {
    const invocation = commandFor(binary, args)
    const signal = AbortSignal.timeout(timeoutMs)
    const child = trackedLaunch(binary, args, () => spawn(invocation.command, invocation.args, { env: { ...envFor(binary), ...env }, stdio: ['ignore', 'pipe', 'pipe'], signal }), signal)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.on('error', error => resolve({ code: null, stdout, stderr: stderr || error.message }))
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

/**
 * Run a CLI and yield each line it prints, parsed as JSON when it is JSON.
 * The process stops when `signal` aborts. Throws after the last line when it exits with an error.
 * @param binary - path to the CLI.
 * @param args - its arguments.
 * @param options - working folder, abort signal, and text to send on stdin. `env` is what the caller gives this
 * run itself, such as the key of a local server made for the turn: it is added as it is. `keep` names the secrets
 * of the app's environment this program may still have: its own sign-in. Every other one is kept from it.
 * @returns parsed lines; lines that are not JSON come back as strings.
 */
export async function* cliLines(binary: string, args: readonly string[], options: { cwd: string; signal: AbortSignal; input?: string; env?: NodeJS.ProcessEnv; keep?: readonly string[] }): AsyncGenerator<unknown> {
  const isolated = agentEnvironment(envFor(binary, options.cwd), options.keep)
  try {
    const invocation = commandFor(binary, args)
    const child = trackedLaunch(binary, args, () => spawn(invocation.command, invocation.args, { cwd: options.cwd, env: { ...isolated.env, ...options.env, GH_TOKEN: isolated.env.GH_TOKEN, GH_CONFIG_DIR: isolated.env.GH_CONFIG_DIR }, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], signal: options.signal, killSignal: 'SIGKILL' }))
    let closed = false
    let launchError: Error | undefined
    child.on('error', error => { launchError = error })
    const exited = new Promise<number | null>(resolve => {
      child.once('close', code => { closed = true; resolve(code) })
    })
    try {
      if (options.input !== undefined && child.stdin !== null) {
        // A CLI that exits before reading its input closes the pipe; its exit code says why.
        child.stdin.on('error', () => undefined)
        child.stdin.end(options.input)
      }
      const { stdout, stderr: errors } = child
      // Both are pipes by the stdio option above; the check only narrows the type.
      if (stdout === null || errors === null) throw new Error('The command has no output to read.')
      let stderr = ''
      errors.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000) })
      let buffer = ''
      let lastOutput: unknown
      for await (const chunk of stdout) {
        buffer += (chunk as Buffer).toString('utf8')
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line !== '') {
            lastOutput = parse(line)
            yield lastOutput
          }
          newline = buffer.indexOf('\n')
        }
      }
      if (buffer.trim() !== '') {
        lastOutput = parse(buffer.trim())
        yield lastOutput
      }
      const code = await exited
      if (options.signal.aborted) return
      if (code !== 0) {
        const lastError = lastLine(stderr)
        const message = typeof lastOutput === 'string' ? lastOutput : field(lastOutput, 'type') === 'error' ? field(lastOutput, 'message') : undefined
        const dropped = code !== null && lastError === undefined && typeof message === 'string'
          && connectionDrop(message) !== undefined ? message : undefined
        throw new Error(lastError ?? launchError?.message ?? dropped ?? `The command stopped with code ${code ?? 'unknown'}.`)
      }
    } finally {
      if (!closed) child.kill('SIGKILL')
      await exited
    }
  } finally { isolated.dispose() }
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line) as unknown
  } catch {
    // Some CLIs print a plain progress line between JSON events.
    return line
  }
}

/** The last non-empty line of a CLI's error output, which is usually the reason. */
function lastLine(text: string): string | undefined {
  return text.split('\n').map(line => line.trim()).filter(Boolean).at(-1)
}
