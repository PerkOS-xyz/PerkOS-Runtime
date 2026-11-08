/**
 * Running the person's own command-line agents (Claude Code, Codex, Grok) as
 * they installed and signed in to them. The app only starts the vendor's
 * binary; it never reads or copies the vendor's login.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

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
  const exe = process.platform === 'win32' ? [`${name}.cmd`, `${name}.exe`] : [name]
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

/** The environment a CLI runs with: its own folder first on PATH, so a Node-based CLI finds its Node. */
function envFor(binary: string): NodeJS.ProcessEnv {
  return { ...process.env, PATH: [dirname(binary), process.env['PATH'] ?? ''].filter(Boolean).join(delimiter), NO_COLOR: '1' }
}

export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

/**
 * Run a CLI to completion and collect what it printed.
 * @param binary - path to the CLI.
 * @param args - its arguments.
 * @param timeoutMs - how long it may run before it is stopped.
 * @returns exit code and output.
 */
export async function runCli(binary: string, args: readonly string[], timeoutMs = 15_000): Promise<CliResult> {
  return new Promise(resolve => {
    const child = spawn(binary, args, { env: envFor(binary), stdio: ['ignore', 'pipe', 'pipe'], signal: AbortSignal.timeout(timeoutMs) })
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
 * @param options - working folder, abort signal, and text to send on stdin.
 * @returns parsed lines; lines that are not JSON come back as strings.
 */
export async function* cliLines(binary: string, args: readonly string[], options: { cwd: string; signal: AbortSignal; input?: string }): AsyncGenerator<unknown> {
  const child = spawn(binary, args, { cwd: options.cwd, env: envFor(binary), stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], signal: options.signal })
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
  const exited = new Promise<number | null>(resolve => {
    child.on('error', () => resolve(null))
    child.on('close', code => resolve(code))
  })
  let buffer = ''
  for await (const chunk of stdout) {
    buffer += (chunk as Buffer).toString('utf8')
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line !== '') yield parse(line)
      newline = buffer.indexOf('\n')
    }
  }
  if (buffer.trim() !== '') yield parse(buffer.trim())
  const code = await exited
  if (options.signal.aborted) return
  if (code !== 0) throw new Error(lastLine(stderr) ?? `The command stopped with code ${code ?? 'unknown'}.`)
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
