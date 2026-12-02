import { cpus, loadavg } from 'node:os'
import { join } from 'node:path'
import type { CheckSlotSetting, CheckSlots } from '../../shared/contract'
import type { Log, LogFields } from './log'
import { readJson, writeJson } from './store'

export const CHECK_SLOT_SETTINGS: readonly CheckSlotSetting[] = ['auto', 1, 2, 3, 4]
const MERGE_SLOTS = 2

export type CheckPhase = 'setup' | 'work' | 'proof' | 'merge'

export interface CheckTurn {
  code: string
  /** Merge checks of approved work finish work, so they take the next free slot before build checks. */
  kind?: 'build' | 'merge'
  mergeTrain?: boolean
  phase?: CheckPhase
  /** Deferred retries wait for all running and ordinary queued checks to finish. */
  whenIdle?: boolean
  /** A disconnected work disk keeps the check queued until the computer can use it again. */
  canStart?: () => boolean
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

/** A waiting turn, and the task it was last told holds the slot. */
interface Entry {
  turn: CheckTurn
  start: (slot: CheckSlot) => void
  fail: (reason: unknown) => void
  settled: boolean
  told?: string
}

function notice(send: () => void): void {
  try { send() } catch { /* Notice failures must not affect checks. */ }
}

/**
 * The checks of this computer: a small pool shared by work and merge checks. Merge checks go
 * first; within each kind the order is first in, first out.
 */
export class CheckLine {
  setting: CheckSlotSetting = 'auto'
  private active: { turn: CheckTurn; slot: CheckSlot }[] = []
  private holdBuilders = false
  private holdMerges = false

  holdForUpdate(hold: boolean): void {
    this.holdBuilders = hold
    if (!hold) this.pump()
  }

  holdMergesForDisk(hold: boolean): void {
    this.holdMerges = hold
    if (!hold) this.pump()
  }
  private pending: Entry[] = []

  private readonly finished = new Set<() => void>()

  onFinished(listener: () => void): () => void {
    this.finished.add(listener)
    return () => { this.finished.delete(listener) }
  }

  runningCodes(): string[] { return this.active.map(({ turn }) => turn.code) }

  get running(): number { return this.active.length }
  get depth(): number { return this.pending.length }

  get mergeWaitingOrRunning(): boolean {
    return this.active.some(({ turn }) => turn.kind === 'merge') || this.pending.some(entry => entry.turn.kind === 'merge')
  }

  constructor(
    private readonly machine: CheckMachine = thisComputer,
    private readonly workerBudget = 4,
  ) {}

  /** The slots this computer has now. Auto reads the load each time. */
  slots(): number {
    if (this.setting !== 'auto') return this.setting
    const cores = Math.max(1, this.machine.cores())
    return autoSlots(cores, this.machine.load() / cores)
  }

  private activeMerges(): number {
    return this.active.filter(({ turn }) => turn.kind === 'merge').length
  }

  freeMergeSlots(): number {
    if (this.holdMerges || this.pending.length || this.workers(Math.max(1, this.machine.cores()), this.active) <= 0) return 0
    return Math.max(0, Math.min(MERGE_SLOTS - this.activeMerges(), this.slots() - this.running))
  }

  private workers(cores: number, active: readonly { slot: CheckSlot }[] = []): number {
    const slots = this.setting === 'auto' ? autoSlots(cores, 0) : this.setting
    // A check can still make progress with one worker when the machine is saturated.
    const free = Math.max(1, Math.floor(cores - this.machine.load()))
    // Reserve these workers until the check exits, even if load or the slot setting changes.
    const remaining = this.workerBudget - active.reduce((used, { slot }) => used + slot.workers, 0)
    return Math.min(testWorkers(free, slots), Math.ceil(remaining / Math.max(1, slots - active.length)))
  }

  /** What Settings shows: the chosen setting and what it means here now. */
  status(): CheckSlots {
    const slots = this.slots(), cores = Math.max(1, this.machine.cores())
    return { setting: this.setting, slots, cores, workers: this.workers(cores) }
  }

  /** Change how many checks run at once: waiting checks take a slot this opens at once. */
  choose(setting: CheckSlotSetting): void {
    this.setting = setting
    this.recheck()
  }

  recheck(): void {
    this.pump()
    this.tell()
  }

  async run<T>(turn: CheckTurn, checks: (slot: CheckSlot) => Promise<T>): Promise<T> {
    turn.signal?.throwIfAborted()
    const since = performance.now()
    let tasksAhead = 0
    let waited = false
    const queueFields = () => ({
      phase: turn.phase ?? (turn.kind === 'merge' ? 'merge' : 'work'),
      kind: turn.kind ?? 'build', tasksAhead,
      ...(turn.kind === 'merge' ? { whenIdle: turn.whenIdle === true, active: this.running, pending: this.depth } : {}),
    })
    const waitMs = () => waited ? Math.round(performance.now() - since) : 0
    const abandoned = () => notice(() => turn.log?.write('info', 'check.abandoned', { ...turn.fields, data: { ...queueFields(), waitMs: waitMs() } }))
    const slot = await new Promise<CheckSlot>((resolve, reject) => {
      const settle = () => {
        entry.settled = true
        turn.signal?.removeEventListener('abort', abort)
      }
      const entry: Entry = {
        turn,
        settled: false,
        start: slot => { settle(); resolve(slot) },
        fail: reason => {
          if (entry.settled) return
          settle()
          const index = this.pending.indexOf(entry)
          if (index !== -1) this.pending.splice(index, 1)
          if (waited) abandoned()
          reject(reason)
        },
      }
      const abort = () => entry.fail(turn.signal!.reason)
      this.pending.push(entry)
      turn.signal?.addEventListener('abort', abort, { once: true })
      this.pump()
      if (!entry.settled) {
        waited = true
        const priority = (item: CheckTurn): number => item.whenIdle ? 2 : item.kind === 'merge' ? 0 : 1
        tasksAhead = this.active.length + this.pending.filter(other => other !== entry && priority(other.turn) <= priority(turn)).length
        const holder = this.holder()
        notice(() => turn.log?.write('info', 'check.waiting', { ...turn.fields, data: { ...queueFields(), runningTaskCode: holder } }))
        this.tellWaiting(entry, holder)
      }
    })
    try {
      if (turn.signal?.aborted && waited) abandoned()
      turn.signal?.throwIfAborted()
      const durationMs = waitMs()
      notice(() => turn.log?.write('info', 'check.started', { ...turn.fields, data: { ...queueFields(), waitMs: durationMs, durationMs, waited, startLoad: this.machine.load(),
        ...(turn.kind === 'merge' ? { workerCap: slot.workers, slots: this.slots(), processors: this.machine.cores() } : {}), } }))
      turn.signal?.throwIfAborted()
      notice(() => turn.ready?.())
      turn.signal?.throwIfAborted()
      return await checks(slot)
    } finally {
      this.active = this.active.filter(item => item.slot !== slot)
      this.pump()
      this.tell()
      for (const listener of this.finished) notice(listener)
    }
  }

  /** The task whose checks hold the slot a waiting turn waits for: the one running longest. */
  private holder(): string {
    return this.active[0]?.turn.code ?? ''
  }

  /**
   * Tell each waiting turn when the task it waits for changed: a check that ends without freeing a slot for it
   * (the computer got busy) leaves another task holding the slot.
   */
  private tell(): void {
    const holder = this.holder()
    for (const entry of [...this.pending]) this.tellWaiting(entry, holder)
  }

  private tellWaiting(entry: Entry, holder: string): void {
    if (entry.settled || entry.turn.signal?.aborted || entry.told === holder) return
    entry.told = holder
    try { entry.turn.waiting?.(holder) } catch (error) { entry.fail(error) }
  }

  /** Hand out free slots, merge checks first. */
  private pump(): void {
    while (this.pending.length > 0) {
      const slots = this.slots()
      if (this.active.length >= slots) break
      const workers = this.workers(Math.max(1, this.machine.cores()), this.active)
      if (workers === 0) break
      const trainRunning = this.active.some(({ turn }) => turn.mergeTrain)
      const mergeSlotsFull = this.activeMerges() >= MERGE_SLOTS
      const mayStart = ({ turn }: Entry): boolean => (turn.kind === 'merge'
        ? !this.holdMerges && (!(turn.mergeTrain || trainRunning) || !mergeSlotsFull) : !this.holdBuilders)
        && turn.canStart?.() !== false
      let index = this.pending.findIndex(entry => !entry.turn.whenIdle && entry.turn.kind === 'merge' && mayStart(entry))
      if (index === -1) index = this.pending.findIndex(entry => !entry.turn.whenIdle && mayStart(entry))
      if (index === -1) {
        if (this.active.length > 0) break
        // A held builder cannot make progress. Let queued merge retries finish
        // so their merge operations can release the update drain.
        index = this.pending.findIndex(mayStart)
        if (index === -1) break
      }
      const entry = this.pending.splice(index, 1)[0]!
      if (entry.settled) continue
      if (entry.turn.signal?.aborted) {
        entry.fail(entry.turn.signal.reason)
        continue
      }
      const slot = { workers }
      this.active.push({ turn: entry.turn, slot })
      entry.start(slot)
    }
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
  line.choose(setting)
  return line.status()
}
