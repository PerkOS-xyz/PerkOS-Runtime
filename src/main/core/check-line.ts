import { cpus, loadavg } from 'node:os'
import { join } from 'node:path'
import type { CheckSlotSetting, CheckSlots } from '../../shared/contract'
import type { Log, LogFields } from './log'
import { readJson, writeJson } from './store'

export const CHECK_SLOT_SETTINGS: readonly CheckSlotSetting[] = ['auto', 1, 2, 3, 4]

export interface CheckTurn {
  code: string
  /** Merge checks of approved work finish work, so they take the next free slot before build checks. */
  kind?: 'build' | 'merge'
  signal?: AbortSignal
  waiting?: (code: string) => void
  ready?: () => void
  log?: Log
  fields?: LogFields
}

/** What a turn is given with its slot: how many test workers its checks may use. */
export interface CheckSlot {
  workers: number
}

/** What the pool reads of this computer; tests give their own. */
export interface CheckMachine {
  cores(): number
  /** The 1-minute load average. */
  load(): number
}

const thisComputer: CheckMachine = { cores: () => cpus().length, load: () => loadavg()[0] ?? 0 }

/** Auto: 1 slot under 8 cores, 2 from 8, 3 from 14, one less while the load per core is above 0.8, never fewer than 1. */
export function autoSlots(cores: number, loadPerCore: number): number {
  const slots = cores >= 14 ? 3 : cores >= 8 ? 2 : 1
  return Math.max(1, loadPerCore > 0.8 ? slots - 1 : slots)
}

/** The test workers one check may use, so the slots do not fight over the CPU. */
export function testWorkers(cores: number, slots: number): number {
  return Math.max(1, Math.floor(cores / Math.max(1, slots)))
}

export function isCheckSlotSetting(value: unknown): value is CheckSlotSetting {
  return CHECK_SLOT_SETTINGS.includes(value as CheckSlotSetting)
}

interface Entry { turn: CheckTurn; start: (slot: CheckSlot) => void }

/**
 * The checks of this computer: a small pool shared by work and merge checks. Merge checks go
 * first; within each kind the order is first in, first out.
 */
export class CheckLine {
  setting: CheckSlotSetting = 'auto'
  private running: CheckTurn[] = []
  private pending: Entry[] = []

  constructor(private readonly machine: CheckMachine = thisComputer) {}

  /** The slots this computer has now. Auto reads the load each time. */
  slots(): number {
    if (this.setting !== 'auto') return this.setting
    const cores = Math.max(1, this.machine.cores())
    return autoSlots(cores, this.machine.load() / cores)
  }

  /** What Settings shows: the chosen setting and what it means here now. */
  status(): CheckSlots {
    const slots = this.slots(), cores = Math.max(1, this.machine.cores())
    return { setting: this.setting, slots, cores, workers: testWorkers(cores, slots) }
  }

  async run<T>(turn: CheckTurn, checks: (slot: CheckSlot) => Promise<T>): Promise<T> {
    turn.signal?.throwIfAborted()
    const since = performance.now()
    let waited = false
    const slot = await new Promise<CheckSlot>((resolve, reject) => {
      const entry: Entry = { turn, start: slot => {
        turn.signal?.removeEventListener('abort', abort)
        resolve(slot)
      } }
      const abort = () => {
        this.pending = this.pending.filter(item => item !== entry)
        reject(turn.signal?.reason ?? new Error('Stopped.'))
      }
      this.pending.push(entry)
      this.pump()
      if (this.pending.includes(entry)) {
        waited = true
        turn.signal?.addEventListener('abort', abort, { once: true })
        const holder = this.holder()
        turn.log?.write('info', 'check.waiting', { ...turn.fields, data: { runningTaskCode: holder, durationMs: 0 } })
        turn.waiting?.(holder)
      }
    })
    try {
      turn.signal?.throwIfAborted()
      if (waited) turn.log?.write('info', 'check.started', { ...turn.fields, data: { durationMs: Math.round(performance.now() - since) } })
      turn.ready?.()
      return await checks(slot)
    } finally {
      this.running = this.running.filter(item => item !== turn)
      if (this.pump() && this.pending.length > 0) {
        const holder = this.holder()
        for (const entry of this.pending) entry.turn.waiting?.(holder)
      }
    }
  }

  /** The task whose checks hold the slot a waiting turn waits for: the one running longest. */
  private holder(): string {
    return this.running[0]?.code ?? ''
  }

  /** Hand out free slots, merge checks first. Returns whether any turn started. */
  private pump(): boolean {
    let started = false
    while (this.pending.length > 0) {
      const slots = this.slots()
      if (this.running.length >= slots) break
      const index = Math.max(0, this.pending.findIndex(entry => entry.turn.kind === 'merge'))
      const [entry] = this.pending.splice(index, 1)
      this.running.push(entry!.turn)
      entry!.start({ workers: testWorkers(Math.max(1, this.machine.cores()), slots) })
      started = true
    }
    return started
  }
}

export const checkLine = new CheckLine()

const settingFile = (dataDir: string): string => join(dataDir, 'check-slots.json')

/** Read this computer's "Checks at once" setting into the line; Auto when missing or unreadable. */
export function loadCheckSlots(dataDir: string, line: CheckLine = checkLine): void {
  try {
    const stored = readJson(settingFile(dataDir), {}) as { setting?: unknown }
    line.setting = isCheckSlotSetting(stored?.setting) ? stored.setting : 'auto'
  } catch {
    line.setting = 'auto'
  }
}

export function saveCheckSlots(dataDir: string, setting: CheckSlotSetting, line: CheckLine = checkLine): CheckSlots {
  writeJson(settingFile(dataDir), { setting })
  line.setting = setting
  return line.status()
}
