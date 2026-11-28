import { spawn, type ChildProcess } from 'node:child_process'
import { openSync, closeSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, writeJson } from './core/store'
import { restartScript } from './update-restart'

interface Heartbeat {
  pid: number
  port: number
  at: number
  hidden?: boolean
  stopping?: boolean
}

export interface WatchdogEvent {
  at: number
  kind: 'hung' | 'ended' | 'gave_up'
  silentMs?: number
}

interface WatchdogIO {
  now(): number
  read(): Heartbeat | undefined
  enabled(): boolean
  alive(): boolean
  probe(port: number): Promise<boolean>
  wait(ms: number): Promise<void>
  signal(signal: 'SIGTERM' | 'SIGKILL'): void
  events(): WatchdogEvent[]
  append(event: WatchdogEvent): void
  launch(hidden: boolean): Promise<void>
}

// Embedded in the detached script. All dependencies are supplied by io.
export async function watch(parent: number, io: WatchdogIO): Promise<void> {
  let checked = io.now()
  let awakeSince = checked
  let failedProbeAt: number | undefined
  while (true) {
    await io.wait(failedProbeAt === undefined ? 30_000 : Math.max(0, failedProbeAt + 10_000 - io.now()))
    const now = io.now()
    if (now - checked > 60_000 || now < checked) {
      awakeSince = now
      failedProbeAt = undefined
    }
    checked = now
    const heartbeat = io.read()
    if (heartbeat && (heartbeat.pid !== parent || heartbeat.stopping)) return
    const alive = io.alive()
    if (!io.enabled()) {
      if (!alive) return
      awakeSince = now
      failedProbeAt = undefined
      continue
    }
    if (!heartbeat) {
      if (!alive) return
      continue
    }
    if (alive) {
      if (now - Math.max(heartbeat.at, awakeSince) < 180_000 || await io.probe(heartbeat.port)) {
        failedProbeAt = undefined
        continue
      }
      if (io.now() - now > 60_000 || io.now() < now) {
        awakeSince = checked = io.now()
        failedProbeAt = undefined
        continue
      }
      if (failedProbeAt === undefined) {
        failedProbeAt = now
        continue
      }
    }
    // A quit, new heartbeat, or change to the switch can race the HTTP request.
    const latest = io.read()
    if (!latest || latest.pid !== parent || latest.stopping) return
    if (!io.enabled() || (alive && latest.at !== heartbeat.at)) {
      failedProbeAt = undefined
      continue
    }
    const at = io.now()
    if (io.events().filter(event => event.kind !== 'gave_up' && at - event.at < 3_600_000).length >= 2) {
      io.append({ at, kind: 'gave_up' })
      return
    }
    if (alive && io.alive()) {
      io.append({ at, kind: 'hung', silentMs: at - Math.max(heartbeat.at, awakeSince) })
      io.signal('SIGTERM')
      await io.wait(20_000)
      if (io.alive()) io.signal('SIGKILL')
    } else {
      io.append({ at, kind: 'ended' })
    }
    await io.launch(latest.hidden === true)
    return
  }
}

function parseEvents(contents: string): WatchdogEvent[] {
  return contents.split('\n').flatMap(line => {
    try {
      const event = JSON.parse(line) as WatchdogEvent
      if (Number.isFinite(event.at) && ['hung', 'ended', 'gave_up'].includes(event.kind)) return [event]
    } catch { /* An incomplete event is ignored. */ }
    return []
  })
}

export function watchdogEvents(dataDir: string): WatchdogEvent[] {
  try { return parseEvents(readFileSync(join(dataDir, 'watchdog', 'events.jsonl'), 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function watchdogEnabled(dataDir: string): boolean {
  return (readJson(join(dataDir, 'watchdog.json'), {}) as { enabled?: boolean } | null)?.enabled !== false
}

export function setWatchdogEnabled(dataDir: string, enabled: boolean): void {
  writeJson(join(dataDir, 'watchdog.json'), { enabled })
}

export function startWatchdog(options: {
  dataDir: string
  root: string
  port: number
  hidden: () => boolean
  quit: () => void
  failed: (error: unknown) => void
  executable?: string
}): { stop(): void; refresh(): void } {
  const { dataDir, root, port, hidden, quit, failed, executable } = options
  const dir = join(dataDir, 'watchdog')
  const path = join(dir, 'heartbeat.json')
  const parent = process.pid
  let stopping = false
  let helper: ChildProcess | undefined
  const heartbeat = (): void => {
    try { writeJson(path, { pid: parent, port, at: Date.now(), hidden: hidden(), ...(stopping ? { stopping } : {}) }) }
    catch (error) { failed(error) }
  }
  heartbeat()
  const timer = setInterval(heartbeat, 10_000)
  timer.unref()
  const stop = (): void => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    heartbeat()
    // The packaged helper holds the same .exe open on Windows until it exits.
    if (process.platform === 'win32') helper?.kill()
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.once(signal, () => {
      stop()
      quit()
    })
  }
  try {
    const log = openSync(join(dir, 'helper.log'), 'a', 0o600)
    try {
      const script = `
const { parent, dir, dataDir } = ${JSON.stringify({ parent, dir, dataDir })};
const { join } = require('node:path');
const fs = require('node:fs');
const read = file => {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
};
const alive = () => {
  // A detached child is still reparented when its original parent dies.
  if (process.ppid !== parent) return false;
  try { process.kill(parent, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};
const signal = name => {
  if (!alive()) return;
  try { process.kill(parent, name); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
};
const events = (${parseEvents.toString()});
const run = (${watch.toString()});
run(parent, {
  now: Date.now,
  read: () => JSON.parse(read(join(dir, 'heartbeat.json')) ?? 'null'),
  enabled: () => JSON.parse(read(join(dataDir, 'watchdog.json')) ?? 'null')?.enabled !== false,
  alive,
  probe: port => new Promise(resolve => {
    const request = require('node:http').get({ host: '127.0.0.1', port, path: '/', agent: false }, response => {
      resolve(true);
      response.destroy();
    });
    const timeout = setTimeout(() => request.destroy(), 3000);
    request.once('close', () => { clearTimeout(timeout); resolve(false); });
    request.once('error', () => resolve(false));
  }),
  wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
  signal,
  events: () => events(read(join(dir, 'events.jsonl')) ?? ''),
  append: event => fs.appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(event) + '\\n', { mode: 0o600 }),
  launch: async hidden => {
    const windowFile = join(dir, 'restart-window.json');
    fs.writeFileSync(windowFile + '.tmp', JSON.stringify({ hidden }), { mode: 0o600 });
    fs.renameSync(windowFile + '.tmp', windowFile);
    (() => { ${restartScript({ parent, dataDir, root, port, executable })} })();
  },
}).catch(error => { console.error(error); process.exitCode = 1; });
`
      helper = spawn(executable ?? 'node', ['-e', script], {
        cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log, log],
        env: { ...process.env, ELECTRON_RENDERER_URL: undefined, ELECTRON_RUN_AS_NODE: executable === undefined ? undefined : '1' },
      })
      helper.once('error', failed)
      helper.unref()
    } finally {
      closeSync(log)
    }
  } catch (error) { failed(error) }
  return { stop, refresh: heartbeat }
}
