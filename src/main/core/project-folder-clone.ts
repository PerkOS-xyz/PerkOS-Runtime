import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import type { ProjectFolderProposal } from '../../shared/contract'
import { findCli } from './cli'
import { projectEnvironment } from './project-env'

const phases = ['Enumerating objects', 'Counting objects', 'Compressing objects', 'Receiving objects', 'Resolving deltas', 'Updating files']

export class FolderCloneError extends Error {
  constructor(readonly reason: 'space' | 'sign-in' | 'clone') { super(reason) }
}

/** Clone from a clean directory so no project Git settings run with the host's credentials. */
export async function cloneProjectFolder(
  proposal: ProjectFolderProposal, staging: string, signal: AbortSignal, progress: (phase: string, percent?: number) => void,
): Promise<void> {
  const { owner, name } = proposal.repository
  const gh = findCli('gh')
  const env = projectEnvironment(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))))
  Object.assign(env, {
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes',
    GIT_CEILING_DIRECTORIES: dirname(staging), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  })
  const attempt = (url: string, settings: string[]) => new Promise<'ok' | 'sign-in' | 'clone'>((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(findCli('git') ?? 'git', [
      '-c', 'core.hooksPath=.git/perkos-disabled-hooks', '-c', 'protocol.allow=never',
      '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
      ...settings, 'clone', '--template=', '--progress', '--', url, 'checkout',
    ], { cwd: staging, env, detached: process.platform !== 'win32', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let tail = ''
    let space = false
    let denied = false
    let timedOut = false
    const stop = () => {
      if (process.platform === 'win32' || child.pid === undefined) {
        child.kill('SIGKILL')
        child.stderr.destroy()
        return
      }
      try { process.kill(-child.pid, 'SIGKILL') }
      catch { /* Silent: the process group may already have exited. */ }
    }
    const timer = setTimeout(() => { timedOut = true; stop() }, 30 * 60_000)
    signal.addEventListener('abort', stop, { once: true })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      tail = (tail + chunk).slice(-8192)
      space ||= /no space left|disk full|not enough space|disk quota exceeded|ENOSPC/i.test(tail)
      denied ||= /authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey\)|repository not found|returned error: (?:401|403)/i.test(tail)
      const matches = [...chunk.matchAll(/(?:^|[\r\n])(?:remote: )?([A-Za-z ]+):\s+(?:(\d{1,3})%)?/g)]
      const last = matches.at(-1)
      if (last?.[1] && phases.includes(last[1].trim())) progress(last[1].trim(), last[2] === undefined ? undefined : Math.min(100, Number(last[2])))
    })
    child.once('error', () => { /* The close event also follows a spawn failure. */ })
    child.once('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      if (signal.aborted) reject(signal.reason)
      else if (space) reject(new FolderCloneError('space'))
      else resolve(code === 0 && !timedOut ? 'ok' : denied && !timedOut ? 'sign-in' : 'clone')
    })
  })
  const repo = `${owner}/${name}.git`
  const https = await attempt(`https://github.com/${repo}`, gh === undefined ? [] : ['-c', `credential.helper=!"${gh.replaceAll('"', '\\"')}" auth git-credential`])
  if (https === 'ok') return
  if (https === 'clone') throw new FolderCloneError(https)
  progress('Connecting with SSH')
  if (await attempt(`git@github.com:${repo}`, []) !== 'ok') throw new FolderCloneError('sign-in')
}
