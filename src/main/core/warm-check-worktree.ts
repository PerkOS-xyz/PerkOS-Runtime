import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, readlink, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { agentEnvironment } from './agent-env'
import { git, gitFresh } from './git'
import { folderBytes } from './run-temp'
import { IMPLICIT_NPM_SETUP, isSafeSetup, readSetupCommand } from './worktree-setup'

const exec = promisify(execFile)
const npmCi = /^npm ci(?:\s+--(?:ignore-scripts|no-audit|no-fund|include=dev))*$/
const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']
const caches = ['.vite', '.vite-temp', '.cache']
const preserveModules = ['-e', '/node_modules/']
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

async function optionalFile(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile()) throw new Error('Expected a regular file')
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

interface SetupIdentity {
  command: string
  key: string
}

/** Warm setup is limited to locked registry installs with no project lifecycle scripts. */
export async function warmSetupIdentity(path: string, root: string, full: boolean, signal?: AbortSignal): Promise<SetupIdentity | undefined> {
  try {
    const configured = await readSetupCommand(path, root)
    const command = configured?.trim() ?? IMPLICIT_NPM_SETUP
    if (!npmCi.test(command) || (configured !== undefined && !full && !isSafeSetup(configured))) return undefined
    const [manifest, lock, shrinkwrap, config] = await Promise.all(
      ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc'].map(file => optionalFile(join(path, file))),
    )
    if (!manifest || !lock) return undefined
    const pkg = JSON.parse(manifest)
    const locked = JSON.parse(shrinkwrap ?? lock)
    if (pkg.workspaces || pkg.gypfile || lifecycle.some(name => pkg.scripts?.[name]) ||
      !locked.packages || Object.values(locked.packages).some(entry => {
        const dependency = entry as { link?: boolean; resolved?: string }
        return dependency.link || (dependency.resolved !== undefined && !/^https?:\/\//.test(dependency.resolved))
      }) || await optionalFile(join(path, 'binding.gyp')) !== undefined) return undefined

    const isolated = agentEnvironment()
    try {
      const { stdout } = await exec('/bin/sh', ['-ec', [
        'node -p \'JSON.stringify([process.execPath, process.versions, process.platform, process.arch])\'',
        'command -v npm',
        'npm --version',
        'npm config list --json',
      ].join('\n')], { cwd: path, env: isolated.env, timeout: 5_000, signal })
      const [node, npm] = stdout.split('\n')
      const [nodePath] = JSON.parse(node!)
      const runtimes = await Promise.all([nodePath, npm].map(async file => {
        if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('Runtime path is unavailable')
        const path = await realpath(file)
        const info = await lstat(path, { bigint: true })
        return [path, String(info.dev), String(info.ino), String(info.ctimeNs)]
      }))
      const inputs = Object.entries(isolated.env).filter(([name]) => /^(PATH|NODE_|NPM_|CC$|CXX$|CFLAGS$|CXXFLAGS$|PYTHON$)/i.test(name)).sort()
      const canonical = await realpath(path)
      const runtimeConfig = stdout.replaceAll(canonical, '<worktree>').replaceAll(path, '<worktree>')
      return { command, key: digest([command, manifest, lock, shrinkwrap, config, runtimeConfig, runtimes, inputs]) }
    } finally { isolated.dispose() }
  } catch { // Missing identity keeps the ordinary disposable setup path available.
    return undefined
  }
}

interface Dependencies {
  key: string
  fingerprint: string
  absentCaches: string[]
}

/** Detect writes, replacements and links outside this checkout without reading every package file. */
async function fingerprintModules(path: string): Promise<string> {
  const modules = join(path, 'node_modules')
  const root = await realpath(modules)
  const hash = createHash('sha256')
  const visit = async (path: string, name: string): Promise<void> => {
    const info = await lstat(path, { bigint: true })
    if (name === '' && !info.isDirectory()) throw new Error('Invalid node_modules')
    const stamp = [name, info.dev, info.ino, info.mode]
    // Root directory timestamps also change when a disposable runner cache is removed.
    if (name !== '') stamp.push(info.size, info.mtimeNs, info.ctimeNs)
    hash.update(JSON.stringify(stamp.map(String)))
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await visit(join(path, entry), join(name, entry))
    } else if (info.isSymbolicLink()) {
      const target = await readlink(path)
      const location = relative(root, await realpath(path))
      if (isAbsolute(target) || isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) {
        throw new Error('Dependency link escapes node_modules')
      }
      hash.update(JSON.stringify(target))
    } else if (!info.isFile() || info.nlink !== 1n) {
      throw new Error('Dependency is shared or is not a regular file')
    }
  }
  await visit(modules, '')
  return hash.digest('hex')
}

export interface CheckWorktreeLease {
  path: string
  project: string
  owner: string
  key: string
  pointer: string
  base: string
  dependencies?: Dependencies
}

export class WarmCheckWorktrees {
  private idle?: CheckWorktreeLease

  async take(owner: string, project: string, root: string, full: boolean, base: string, head: string, discard: (lease: CheckWorktreeLease) => Promise<void>, signal?: AbortSignal): Promise<CheckWorktreeLease | undefined> {
    if (!this.idle) return undefined
    const key = await this.key(owner, project, root, full, signal)
    const lease = this.idle
    if (!lease || lease.key !== key) return undefined
    // Claim synchronously before inspecting or changing the checkout.
    this.idle = undefined
    try {
      await this.verify(lease)
      const baseChanged = base !== lease.base
      if (await this.command(lease, ['ls-tree', head, '--', 'node_modules'], signal) ||
        (baseChanged && await this.command(lease, ['ls-tree', base, '--', 'node_modules'], signal))) {
        if (this.idle === undefined) this.idle = lease
        else await discard(lease)
        return undefined
      }
      if (baseChanged) {
        await this.command(lease, ['checkout', '--detach', '--force', base], signal)
        lease.base = base
        await this.verify(lease)
      }
      signal?.throwIfAborted()
      lease.owner = owner
      return lease
    } catch {
      await discard(lease)
      signal?.throwIfAborted()
      return undefined
    }
  }

  async identify(path: string, owner: string, project: string, root: string, full: boolean, base: string, signal?: AbortSignal): Promise<CheckWorktreeLease | undefined> {
    const key = await this.key(owner, project, root, full, signal)
    const pointer = await optionalFile(join(path, '.git'))
    return key && pointer ? { path, project, owner, key, pointer, base } : undefined
  }

  /**
   * Reclaim only an idle, unmodified checkout belonging to the finished project. `current` is asked with the
   * checkout's path, so the caller can keep a copy whose disk is missing.
   */
  async tidy(project: string, repo: string, current: (path: string) => boolean, dryRun: boolean): Promise<{ path: string; bytes: number } | undefined> {
    const lease = this.idle
    if (!lease || lease.project !== project || !current(lease.path)) return
    try {
      const common = await gitFresh(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
      if (common.code !== 0 || common.stdout.trim() !== JSON.parse(lease.key)[0]) return
      await this.verify(lease)
      if (!lease.dependencies || await fingerprintModules(lease.path) !== lease.dependencies.fingerprint) return
      const bytes = await folderBytes(lease.path)
      if (this.idle !== lease || !current(lease.path)) return
      if (!dryRun) {
        await this.verifyPointer(lease)
        if (this.idle !== lease || !current(lease.path)) return
        // Claim before calling Git so a check starting during removal takes a fresh checkout.
        this.idle = undefined
        try {
          if ((await git(repo, ['worktree', 'remove', '--force', '--', lease.path])).code !== 0) return
        } finally {
          if (await lstat(lease.path).then(() => true, () => false)) this.idle ??= lease // Silent: a checkout that is gone is not kept.
        }
      }
      return { path: lease.path, bytes }
    } catch { // Silent: a checkout that cannot be verified stays in place.
      return undefined
    }
  }

  async useDependencies(lease: CheckWorktreeLease, identity: SetupIdentity | undefined): Promise<boolean> {
    const dependencies = lease.dependencies
    if (!dependencies) return false
    try {
      if (identity?.key === dependencies.key && await fingerprintModules(lease.path) === dependencies.fingerprint) return true
    } catch { // An unreadable dependency cannot be reused.
    }
    delete lease.dependencies
    await rm(join(lease.path, 'node_modules'), { recursive: true, force: true })
    return false
  }

  async rememberDependencies(lease: CheckWorktreeLease, identity: SetupIdentity, tree: string): Promise<void> {
    try {
      if (await this.command(lease, ['ls-files', '--', 'node_modules'])) return
      if (await this.command(lease, ['write-tree']) !== tree || await this.command(lease, ['diff', '--name-only']) !== '') return
      // Setup can create files that a later check needs. Only dependency-only installs can stay warm.
      if (await this.command(lease, ['clean', '-nffdx', ...preserveModules, '-e', '/.perkos/setup-done', '-e', '/.perkos/setup-lock'])) return
      const names = await readdir(join(lease.path, 'node_modules'))
      lease.dependencies = {
        key: identity.key, fingerprint: await fingerprintModules(lease.path), absentCaches: caches.filter(name => !names.includes(name)),
      }
    } catch { // An unsupported dependency layout still works for this check.
    }
  }

  async release(lease: CheckWorktreeLease, discard: (lease: CheckWorktreeLease) => Promise<void>): Promise<boolean> {
    let retained = false
    try {
      const dependencies = lease.dependencies
      if (!dependencies || this.idle?.key === lease.key) return false
      await this.verifyPointer(lease)
      if (!await this.detached(lease)) return false
      await this.command(lease, ['reset', '--hard', lease.base])
      await this.command(lease, ['clean', '-ffdx', ...preserveModules])
      const modules = join(lease.path, 'node_modules')
      if (!(await lstat(modules)).isDirectory()) return false
      for (const name of dependencies.absentCaches) await rm(join(modules, name), { recursive: true, force: true })
      await this.verify(lease)
      if (this.idle?.key === lease.key) return false
      const previous = this.idle
      this.idle = lease
      retained = true
      if (previous) await discard(previous)
      return true
    } catch { // A failed cleanup permanently disqualifies this checkout.
      return false
    } finally {
      if (!retained) await discard(lease)
    }
  }

  async unregister(lease: CheckWorktreeLease): Promise<void> {
    // Git can resolve a replaced path to a different registered worktree.
    await this.verifyPointer(lease)
    await git(lease.owner, ['worktree', 'remove', '--force', lease.path])
  }

  private async key(owner: string, project: string, root: string, full: boolean, signal?: AbortSignal): Promise<string | undefined> {
    const common = await gitFresh(owner, ['rev-parse', '--path-format=absolute', '--git-common-dir'], undefined, signal)
    if (common.code === 0) return JSON.stringify([common.stdout.trim(), project, resolve(root), full])
    return undefined
  }

  private async verifyPointer(lease: CheckWorktreeLease): Promise<void> {
    if (!(await lstat(lease.path)).isDirectory() || await optionalFile(join(lease.path, '.git')) !== lease.pointer) {
      throw new Error('Check worktree identity changed')
    }
  }

  private async verify(lease: CheckWorktreeLease): Promise<void> {
    await this.verifyPointer(lease)
    const head = await gitFresh(lease.path, ['rev-parse', 'HEAD'])
    if (head.code !== 0 || head.stdout.trim() !== lease.base || !await this.detached(lease) ||
      await this.command(lease, ['status', '--porcelain', '--untracked-files=no', '--ignore-submodules=none']) ||
      await this.command(lease, ['clean', '-nffdx', ...preserveModules])) throw new Error('Check worktree is dirty')
    const indexed = await this.command(lease, ['ls-files', '-v', '--stage', '-z'])
    if (indexed.split('\0').some(line => line && (!line.startsWith('H ') || line.startsWith('H 160000 ') || /\tnode_modules(?:\/|$)/.test(line)))) {
      throw new Error('Unsupported check worktree index')
    }
  }

  private async detached(lease: CheckWorktreeLease): Promise<boolean> {
    return (await gitFresh(lease.path, ['symbolic-ref', '-q', 'HEAD'])).code === 1
  }

  private async command(lease: CheckWorktreeLease, args: string[], signal?: AbortSignal): Promise<string> {
    const result = await git(lease.path, args, undefined, signal)
    if (result.code !== 0) throw new Error('Could not ' + args[0] + ' the check worktree')
    return result.stdout.trim()
  }
}
