/**
 * The engine's subprocess service, with the app's rule for what a program started for an agent may read of the
 * app's environment.
 *
 * The built-in engine starts its shell and its other tools through this service. The one it ships with removes
 * variables by name only, and knows nothing of GitHub: a database address with its password went through, and
 * `gh` in an agent's shell used the person's own sign-in. Here every spawn is given the same rule the turns of a
 * subscription and a project's commands have (`core/agent-env`): the variables that hold a secret are taken out,
 * and GitHub's token is replaced by a word that opens nothing, with `gh` pointed at an empty folder.
 */
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { withheldFrom } from '../core/agent-env'
import { saysBuildMode } from '../core/project-env'

type Spawn = Parameters<LocalSubprocessRuntime['spawn']>[0]
type Terminal = Parameters<LocalSubprocessRuntime['spawnTerminal']>[0]

/** What `gh` and git find where the person's token would be. */
const NO_GITHUB = 'perkos-agent-has-no-github-access'
const GITHUB_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']

/**
 * The environment entries a spawn is given on top of what its caller gave it: a mark that takes out each variable
 * of the app's environment that holds a secret or says the app's own build mode, and GitHub's placeholders. An
 * entry left undefined takes the inherited variable out.
 *
 * What it covers is the environment handed to the program. A program the agent runs with access to the computer
 * can still ask the system for the environment the app itself was started with: that is the access the person
 * gave the agent, not something this rule decides.
 * @param given - what the caller of the spawn gave. Its own entries stay: they are the engine's to give.
 * @param githubFolder - an empty folder for `gh` to find no sign-in in.
 * @param source - the app's environment.
 */
export function heldEnvironment(given: NodeJS.ProcessEnv | undefined, githubFolder: string, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const name of withheldFrom(source)) out[name] = undefined
  // The app's own build mode is not the project's: an agent's install keeps the development dependencies.
  for (const name of Object.keys(source)) if (saysBuildMode(name)) out[name] = undefined
  Object.assign(out, given)
  // GitHub's go last and in one spelling, so that nothing the caller gave puts a token back: on Windows a name
  // in another case is the same variable, and the one that comes later wins.
  const github = new Set([...GITHUB_NAMES, 'GH_CONFIG_DIR'])
  for (const name of Object.keys(out)) if (github.has(name.toUpperCase())) Reflect.deleteProperty(out, name)
  for (const name of GITHUB_NAMES) out[name] = undefined
  out['GH_TOKEN'] = NO_GITHUB
  out['GH_CONFIG_DIR'] = githubFolder
  return out
}

/**
 * The engine's subprocess service with that rule.
 * @param githubFolder - an empty folder of the app's, for `gh` to find no sign-in in.
 */
export function heldSubprocess(githubFolder: string): typeof LocalSubprocessRuntime {
  return class HeldSubprocess extends LocalSubprocessRuntime {
    override spawn(spec: Spawn): ReturnType<LocalSubprocessRuntime['spawn']> {
      return super.spawn({ ...spec, env: heldEnvironment(spec.env, githubFolder, process.env) })
    }

    override async spawnTerminal(spec: Terminal): ReturnType<LocalSubprocessRuntime['spawnTerminal']> {
      // The type of a terminal's environment says text only; the service takes out an entry left undefined there
      // as it does for any other program, so a secret is removed and not left set and empty.
      return super.spawnTerminal({ ...spec, env: heldEnvironment(spec.env, githubFolder, process.env) as Record<string, string> })
    }
  }
}
