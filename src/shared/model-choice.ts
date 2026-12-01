/**
 * The models an agent can think with, as a list a person picks from: the ones on this computer first, then the ones
 * online. Only what the computer really has is offered, and one that is not ready is shown but cannot be picked.
 */
import type { RouteClass, RuntimeState, RuntimeStatus } from './contract'

export const ROUTE_CLASS_LABELS = {
  local: 'Local',
  'own-vendor': 'Own subscription',
  'paid-api': 'Paid API',
  free: 'Free provider',
} satisfies Record<RouteClass, string>

export const ROUTE_CLASSES = Object.keys(ROUTE_CLASS_LABELS) as RouteClass[]
export const DEFAULT_TRUSTED_ROUTES: readonly RouteClass[] = ['local', 'own-vendor']

/** Unknown routes are never trusted. Later privacy filters must use only this helper to decide route trust. */
export function isTrustedRoute(routeClass: RouteClass | undefined, trusted: readonly RouteClass[]): boolean {
  return routeClass !== undefined && trusted.includes(routeClass)
}

/** The only route class for the selected model or runtime default, including fallbacks. */
export function modelRouteClass(runtime: RuntimeStatus | undefined, model = ''): RouteClass | undefined {
  const models = runtime?.modelRouteClasses
  if (models !== undefined && model !== '') return Object.hasOwn(models, model) ? models[model] : undefined
  const providers = runtime?.providerRouteClasses
  if (providers === undefined) return runtime?.routeClass
  const slash = model.indexOf('/')
  const provider = slash < 0 ? '' : model.slice(0, slash)
  return Object.hasOwn(providers, provider) ? providers[provider] : runtime?.routeClass
}

export interface ModelOption {
  /** What a list keeps for this choice. */
  value: string
  label: string
  runtime: string
  model: string
  /** False when it cannot be picked now. */
  ready: boolean
}

export interface ModelGroup {
  label: string
  options: ModelOption[]
}

/** What a runtime that is not ready says after its name. */
const NOT_READY: Record<Exclude<RuntimeState, 'ready'>, string> = { 'needs-setup': 'needs setup', unavailable: 'not available', busy: 'getting ready' }

/** A runtime and a model as one value; an empty model is the runtime's own default. */
export const modelValue = (runtime: string, model: string): string => `${runtime}\n${model}`

/** @returns the runtime and the model of a value made by `modelValue`. */
export function readModelValue(value: string): { runtime: string; model: string } {
  const cut = value.indexOf('\n')
  return cut < 0 ? { runtime: value, model: '' } : { runtime: value.slice(0, cut), model: value.slice(cut + 1) }
}

/** Where answers come from, in two words a person reads at a glance. */
export function modelPlace(runtime: Pick<RuntimeStatus, 'local'> | undefined): 'Local' | 'Online' | 'Not available' {
  return runtime === undefined ? 'Not available' : runtime.local ? 'Local' : 'Online'
}

/** What an agent thinks with, in one line: the runtime's name, then the model. */
export function modelName(runtime: Pick<RuntimeStatus, 'label' | 'defaultModel'> | undefined, runtimeId: string, model: string): string {
  const name = runtime?.label ?? runtimeId
  const used = model !== '' ? model : runtime?.defaultModel ?? ''
  return used === '' ? name : `${name} · ${used}`
}

/**
 * The choices, grouped by where answers come from.
 * @param current - what the agent uses now; it is always in the list, even when the computer no longer offers it.
 */
export function modelGroups(runtimes: readonly RuntimeStatus[], current: { runtime: string; model: string }): ModelGroup[] {
  const optionsOf = (runtime: RuntimeStatus): ModelOption[] => {
    const option = (model: string, label: string): ModelOption => ({ value: modelValue(runtime.id, model), label, runtime: runtime.id, model, ready: runtime.state === 'ready' })
    if (runtime.state !== 'ready') {
      // Not ready: one line that says so. What is in use stays in the list under its own name.
      const stopped = option('', `${runtime.label} · ${NOT_READY[runtime.state]}`)
      return current.runtime === runtime.id && current.model !== '' ? [stopped, option(current.model, `${runtime.label} · ${current.model}`)] : [stopped]
    }
    const models = [...new Set(runtime.models.filter(model => model !== ''))]
    if (current.runtime === runtime.id && current.model !== '' && !models.includes(current.model)) models.push(current.model)
    return [option('', `${runtime.label} · Default${runtime.defaultModel === '' ? '' : ` (${runtime.defaultModel})`}`), ...models.map(model => option(model, `${runtime.label} · ${model}`))]
  }
  const groups: ModelGroup[] = [
    { label: 'On this computer', options: runtimes.filter(runtime => runtime.local).flatMap(optionsOf) },
    { label: 'Online', options: runtimes.filter(runtime => !runtime.local).flatMap(optionsOf) },
  ].filter(group => group.options.length > 0)
  if (!runtimes.some(runtime => runtime.id === current.runtime)) groups.push({ label: 'In use', options: [{ value: modelValue(current.runtime, current.model), label: `${current.runtime}${current.model === '' ? '' : ` · ${current.model}`} · not available`, runtime: current.runtime, model: current.model, ready: false }] })
  return groups
}
