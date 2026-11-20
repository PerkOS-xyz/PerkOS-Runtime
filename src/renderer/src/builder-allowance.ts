import type { BuilderLimit } from '../../shared/contract'

export function builderAllowance(allowed: number | null | undefined, setting: BuilderLimit | null | undefined): string | undefined {
  if (allowed == null || setting == null) return undefined
  const mode = setting === 'auto' ? 'Auto' : setting === allowed ? 'set here' : `${setting} set here`
  return `${allowed} allowed (${mode})`
}
