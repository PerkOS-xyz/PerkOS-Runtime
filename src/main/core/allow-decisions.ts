/**
 * What this computer's person decided about each command a project's shared list allows. The list is shared by
 * every computer on the project, but a command takes effect here only once it is approved here: one written on this
 * computer is, and one written on another computer waits for this computer's person. A Decline is kept, so the same
 * command is not asked about again, and Project settings shows it with Approve and Remove. Kept on this computer
 * only; it never syncs.
 */
import { existsSync } from 'node:fs'
import { readJson, writeJson } from './store'

export type AllowDecision = 'approved' | 'declined'

type Saved = Record<string, Record<string, AllowDecision>>

function readSaved(value: unknown): Saved {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const saved: Saved = {}
  for (const [projectId, commands] of Object.entries(value)) {
    if (typeof commands !== 'object' || commands === null || Array.isArray(commands)) continue
    const decided: Record<string, AllowDecision> = {}
    for (const [command, decision] of Object.entries(commands)) {
      if (decision === 'approved' || decision === 'declined') decided[command] = decision
    }
    saved[projectId] = decided
  }
  return saved
}

export class AllowDecisions {
  private readonly saved: Saved
  /** True before the first save: a computer updated from a version that did not keep decisions. */
  readonly fresh: boolean

  constructor(private readonly file: string, private readonly readOnly: boolean) {
    this.fresh = !existsSync(file)
    let saved: Saved = {}
    // An unreadable file leaves every command waiting for this computer's person again.
    try { saved = this.fresh ? {} : readSaved(readJson(file, {})) } catch { saved = {} }
    this.saved = saved
  }

  /** @returns the commands of `shared` in effect on this computer. */
  inEffect(projectId: string, shared: readonly string[]): string[] {
    const decided = this.saved[projectId]
    return shared.filter(command => decided?.[command] === 'approved')
  }

  /** @returns the commands of `shared` this computer's person has not decided on yet. */
  undecided(projectId: string, shared: readonly string[]): string[] {
    const decided = this.saved[projectId]
    return shared.filter(command => decided?.[command] === undefined)
  }

  /** @returns the commands of `shared` this computer's person declined. */
  declined(projectId: string, shared: readonly string[]): string[] {
    const decided = this.saved[projectId]
    return shared.filter(command => decided?.[command] === 'declined')
  }

  /** Forget the decisions about these commands, so they are asked about again if they come back. */
  forget(projectId: string, commands: readonly string[]): void {
    const decided = this.saved[projectId]
    if (decided === undefined || !commands.some(command => decided[command] !== undefined)) return
    for (const command of commands) delete decided[command]
    this.save()
  }

  /** Remember a decision about these commands; a later decision replaces an earlier one. */
  decide(projectId: string, commands: readonly string[], decision: AllowDecision): boolean {
    const decided = this.saved[projectId] ?? {}
    const changed = commands.filter(command => decided[command] !== decision)
    if (changed.length === 0 && this.saved[projectId] !== undefined) return false
    for (const command of changed) decided[command] = decision
    this.saved[projectId] = decided
    this.save()
    return changed.length > 0
  }

  save(): void {
    if (!this.readOnly) writeJson(this.file, this.saved)
  }
}
