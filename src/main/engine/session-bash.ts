import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import SandboxBashExecutor from '@deepseek-ai/dsh-bash-sandbox'
import { currentRunTemp, runTempEnvironment } from '../core/run-temp'

type Request = Parameters<SandboxBashExecutor['resolve']>[0]

/** Give each live session its own command temporaries under the engine's scratch directory. */
export function sessionBash(scratch: string): typeof SandboxBashExecutor {
  return class SessionBash extends SandboxBashExecutor {
    private readonly temporaryFolders = new Map<string, string>()

    override resolve(request: Request): ReturnType<SandboxBashExecutor['resolve']> {
      const spec = super.resolve(request)
      const policy = spec.sandboxPolicy
      const temporary = currentRunTemp()
      if (temporary) {
        const confined = policy?.mode === 'workspace-write'
        return {
          ...spec,
          env: { ...spec.env, ...runTempEnvironment(temporary, !confined) },
          ...(confined ? { sandboxPolicy: { ...policy, additionalWritableRoots: [...(policy.additionalWritableRoots ?? []), temporary.path] } } : {}),
        }
      }
      // Preserve Full access, including its inherited temporary-directory environment.
      if (policy === undefined || policy.mode !== 'workspace-write' || policy.sessionId === undefined) return spec
      let folder = this.temporaryFolders.get(policy.sessionId)
      if (folder === undefined) {
        folder = mkdtempSync(join(scratch, 'session-'))
        this.temporaryFolders.set(policy.sessionId, folder)
      }
      return {
        ...spec,
        env: { ...spec.env, TMPDIR: folder, TMP: folder, TEMP: folder },
        sandboxPolicy: { ...policy, additionalWritableRoots: [...(policy.additionalWritableRoots ?? []), folder] },
      }
    }
  }
}
