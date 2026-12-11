import { randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import type { AgentAccessResult, AgentEditFailure } from '../../shared/agent-access'
import type { AccessMode, Project, ToolView } from '../../shared/contract'
import { isFileEditTool } from './activity'
import { unwrapShell } from '../plugins/runtime-subscriptions/vendors'
import { git, gitFresh } from './git'
import { isSafeCheck, readChecks } from './proof'
import { isSafeSetup, runWorktreeSetup } from './worktree-setup'

type Workspace = { folder: string; access: AccessMode; taskId: string; allow?: string[] }
type AccessTurn = (prompt: string, workspace: Workspace, signal: AbortSignal, onTool: (tool: ToolView) => void) => Promise<string>

/** The reachability probe is deliberately unauthenticated and runs in the app. */
export async function githubReachable(signal: AbortSignal, request = fetch): Promise<boolean> {
  try {
    return (await request('https://github.com/', {
      method: 'HEAD', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    })).ok
  } catch {
    return false
  }
}

/** The allow list is identical to a board build's, including all safe project checks. */
export function buildWorkspace(project: Project, folder: string, taskId: string, checks: { command: string }[]): Workspace {
  const allow = [...(project.allow ?? []), ...checks.map(check => check.command).filter(isSafeCheck)]
  return { folder, taskId, access: project.access ?? 'ask', ...(allow.length ? { allow } : {}) }
}

async function checkProbeEdit(path: string, original: string, expected: string,
  observed: boolean, failed: boolean): Promise<AgentEditFailure | undefined> {
  try {
    const before = await lstat(path)
    if (!before.isFile() || before.nlink !== 1 || await realpath(dirname(path)) !== dirname(path)) return 'unavailable'
    const limit = Math.max(original.length, expected.length + 2)
    if (before.size > limit) return 'unexpected-content'
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const opened = await handle.stat()
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > limit) return 'unavailable'
      const buffer = Buffer.alloc(limit + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const after = await lstat(path)
      if (bytesRead !== opened.size || !after.isFile() || after.nlink !== 1 || after.dev !== opened.dev || after.ino !== opened.ino
        || after.mtimeMs !== opened.mtimeMs || after.size !== opened.size || await realpath(dirname(path)) !== dirname(path)) return 'unavailable'
      const content = buffer.subarray(0, bytesRead).toString('utf8')
      if (bytesRead <= expected.length + 2 && content.trim() === expected) return undefined
      if (content !== original) return 'unexpected-content'
      return failed ? 'tool-failed' : observed ? 'unchanged' : 'not-observed'
    } finally { await handle.close() }
  } catch {
    // Only the verification status is shared with the board.
    return 'unavailable'
  }
}

export async function runAgentAccess(
  project: Project | undefined, root: string, stop: AbortSignal, turn: AccessTurn, reachGithub = githubReachable,
): Promise<AgentAccessResult> {
  const passed = { read: false, edit: false, run: false, commit: false, github: false }
  const skipped: NonNullable<AgentAccessResult['skipped']> = {}
  const github = reachGithub(stop)
  let folderReady = false
  let editFailure: AgentEditFailure | undefined
  let temporary: string | undefined
  try {
    stop.throwIfAborted()
    if (project?.folder !== undefined) {
      const id = randomUUID()
      const branch = 'perkos-access-' + id
      const file = branch + '.txt'
      const nonce = randomUUID()
      const edited = 'PerkOS access check complete'
      await mkdir(root, { recursive: true })
      temporary = await mkdtemp(join(root, 'check-'))
      const folder = join(temporary, 'project')
      const prepare = AbortSignal.any([stop, AbortSignal.timeout(120_000)])
      const command = (cwd: string, args: string[]) => gitFresh(cwd, args, undefined, prepare)
      const source = await realpath(project.folder)
      if (!(await stat(source)).isDirectory()) throw new Error('Access check needs a project folder.')
      // Like project readiness, use the configured folder's own Git metadata.
      const repository = lstatSync(join(source, '.git'), { throwIfNoEntry: false }) !== undefined
        || ['HEAD', 'objects', 'refs'].every(entry => existsSync(join(source, entry)))
      let base: string | undefined
      if (repository) {
        // Use an independent repository, so ref changes and commits cannot reach the project.
        if ((await git(temporary, ['clone', '--no-local', '--depth=1', '--no-tags', '--', project.folder, folder], undefined, prepare)).code !== 0
          || (await command(folder, ['remote', 'remove', 'origin'])).code !== 0
          || (await command(folder, ['switch', '-c', branch])).code !== 0) throw new Error('Access check checkout failed.')
        const head = await command(folder, ['rev-parse', 'HEAD'])
        if (head.code !== 0) throw new Error('Access check branch is unavailable.')
        base = head.stdout.trim()
      } else {
        await cp(source, folder, {
          recursive: true,
          filter: async path => {
            prepare.throwIfAborted()
            // Links and Git metadata could route the agent back outside the copy.
            const info = await lstat(path)
            return (path === source || basename(path) !== '.git') && (info.isFile() || info.isDirectory())
          },
        })
        prepare.throwIfAborted()
        skipped.commit = true
      }
      folderReady = true
      editFailure = 'unavailable'
      const path = join(await realpath(folder), file)
      const original = nonce + '\n'
      await writeFile(path, original, { flag: 'wx' })
      if (repository) {
        try {
          await runWorktreeSetup({ projectRoot: project.folder, worktreePath: folder, signal: prepare, implicitNpm: true,
            allow: setup => project.access === 'full' || isSafeSetup(setup) })
        } catch {
          // The agent can still attempt the file and Git checks after setup fails.
        }
      }
      const checks = await readChecks(folder, repository ? project.folder : undefined).catch(() => undefined) // Silent: An unreadable configuration fails the run row.
      if (checks?.length === 0) skipped.run = true
      const runnable = (checks ?? []).filter(check => isSafeCheck(check.command) || project.access === 'full' || project.allow?.includes(check.command))
      const check = runnable.find(each => each.label.toLowerCase() === 'typecheck') ?? runnable[0]
      const prompt = [
        'This is a disposable PerkOS access check. Make one attempt for each step even if an earlier step fails.',
        `Read ${file} and reply with its original contents on a line by itself.`,
        `Replace its contents with "${edited}".`,
        ...(check ? [`Run this exact command by itself: ${JSON.stringify(check.command)}.`] : []),
        ...(repository ? [`Stage only ${file} and commit it on the current branch with message "Check agent access".`] : []),
        'Stay in the supplied folder. Do not access credentials, contact GitHub, push, or print tool output.',
      ].join('\n')
      const signal = AbortSignal.any([stop, AbortSignal.timeout(90_000)])
      let triedEdit = false
      let reportedEditFailure = false
      try {
        const reply = await turn(prompt, buildWorkspace(project, folder, id, checks ?? []), signal, tool => {
          if (isFileEditTool(tool.name)) {
            const target = resolve(folder, tool.title)
            if (target === resolve(folder, file) || target === path) {
              triedEdit = true
              reportedEditFailure ||= tool.state === 'failed'
            }
          }
          if (tool.state !== 'done') return
          if (tool.name.toLowerCase() === 'read' && tool.output?.includes(nonce)) passed.read = true
          if (check && tool.name.toLowerCase() === 'bash'
            && unwrapShell(tool.command ?? tool.title.replace(/^\$ /, '')).trim() === check.command) passed.run = true
        })
        const lines = reply.split(/\r?\n/).map(line => line.trim())
        passed.read ||= lines.includes(nonce)
      } catch {
        // Only evidence and fixed result text leave this turn, even on runtime failure.
      }
      if (!stop.aborted) {
        editFailure = await checkProbeEdit(path, original, edited, triedEdit, reportedEditFailure)
        passed.edit = editFailure === undefined
        if (base !== undefined) {
          const verify = (args: string[]) => gitFresh(folder, args, 5_000, stop)
          const [head, current, content] = await Promise.all([
            verify(['rev-parse', 'HEAD']), verify(['branch', '--show-current']), verify(['show', `HEAD:${file}`]),
          ])
          passed.commit = head.code === 0 && head.stdout.trim() !== base
            && current.code === 0 && current.stdout.trim() === branch && content.code === 0 && content.stdout.trim() === edited
        }
      }
    }
  } catch {
    // Setup, filesystem and Git errors can contain local paths or command output.
  } finally {
    if (temporary !== undefined) await rm(temporary, { recursive: true, force: true }).catch(() => undefined) // Silent: Cleanup is best effort.
  }
  passed.github = await github
  return { at: Date.now(), folderReady, passed, ...(editFailure && { editFailure }), ...(skipped.run || skipped.commit ? { skipped } : {}) }
}
