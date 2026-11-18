/**
 * The environment a project's command or an agent starts with: the app's, without the app's own build mode.
 *
 * After an update the app restarts from its built files, and that run has NODE_ENV set to production. A command
 * that inherits it installs a project without its development dependencies (`npm ci` leaves out the type
 * checker and the test runner), so the typecheck and the tests of a fresh folder fail for a task that did
 * nothing wrong. How the app was built says nothing about the project it works on.
 */

/** NODE_ENV, and the npm settings that mean a production install. Compared without regard to case. */
const BUILD_MODE = /^(NODE_ENV|npm_config_(production|omit|only))$/i

/**
 * Whether a variable says how the app itself was built or installed.
 * @param name - the variable.
 */
export function saysBuildMode(name: string): boolean {
  return BUILD_MODE.test(name)
}

/**
 * A copy of an environment without the variables that say the app's build mode. A caller that wants one of
 * them for its command sets it on the copy.
 * @param source - the environment to start from: the app's own when not given.
 */
export function projectEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(source)) if (!saysBuildMode(name)) env[name] = value
  return env
}
