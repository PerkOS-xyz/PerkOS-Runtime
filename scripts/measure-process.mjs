import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import { promisify } from 'node:util'

const run = promisify(execFile)
const positiveInteger = value => Number.isSafeInteger(value) && value > 0 ? value : null
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0

function durationMs(value) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):([0-5]\d)(?:\.(\d{1,3}))?$/.exec(value)
  if (!match) return null
  const [, days = '0', hours = '0', minutes, seconds, fraction = '0'] = match
  const ms = ((Number(days) * 24 + Number(hours)) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000
    + Number(fraction.padEnd(3, '0'))
  return nonnegativeInteger(ms) ? ms : null
}

export function darwinProcessSample(output) {
  const row = /^(\S+ \S+\s+\d+ \d\d:\d\d:\d\d \d{4})\s+(\S+)\s+(\S+)\s+(\d+)$/.exec(output.trim())
  if (!row) return null
  // ps renders the start time in whole seconds. An older baseline excludes a PID
  // replacement within that printed second, including when elapsed time is rounded.
  const age = durationMs(row[2])
  return {
    identity: row[1], cpuMs: age !== null && age >= 2000 ? durationMs(row[3]) : null,
    rssKiB: positiveInteger(Number(row[4])),
  }
}

export function linuxProcessSample(stat, pid, ticksPerSecond, pageSize) {
  const end = stat.lastIndexOf(') ')
  if (!stat.startsWith(pid + ' (') || end === -1) return null
  // After the command, state is field 3. CPU is fields 14–15, birth 22 and RSS 24.
  const fields = stat.slice(end + 2).trim().split(/\s+/)
  const state = fields[0]
  const userTicks = Number(fields[11])
  const systemTicks = Number(fields[12])
  const identity = fields[19]
  const residentPages = Number(fields[21])
  if (state === 'Z' || state === 'X' || !/^\d+$/.test(identity ?? '')) return null
  const cpuTicks = userTicks + systemTicks
  return {
    identity,
    cpuMs: nonnegativeInteger(userTicks) && nonnegativeInteger(systemTicks) && nonnegativeInteger(cpuTicks)
      ? cpuTicks * 1000 / ticksPerSecond : null,
    rssKiB: positiveInteger(residentPages * pageSize / 1024),
  }
}

async function linuxSource(pid) {
  const setting = async name => Number((await run('getconf', [name], { timeout: 1000 })).stdout.trim())
  const [ticks, pageSize] = await Promise.all([setting('CLK_TCK'), setting('PAGESIZE')])
  if (!positiveInteger(ticks) || !positiveInteger(pageSize)) throw new Error('Process accounting units are unavailable.')
  // This descriptor continues to refer to the original process if its PID is reused.
  const stat = await open('/proc/' + pid + '/stat', 'r')
  const buffer = Buffer.alloc(4096)
  return {
    async sample() {
      const { bytesRead } = await stat.read(buffer, 0, buffer.byteLength, 0)
      return linuxProcessSample(buffer.toString('utf8', 0, bytesRead), pid, ticks, pageSize)
    },
    close: () => stat.close(),
  }
}

async function processSource(pid) {
  if (process.platform === 'win32') return { sample: async () => null }
  if (process.platform === 'linux') {
    try { return await linuxSource(pid) } catch { /* A restricted procfs can still allow an RSS reading through ps. */ }
  }
  const options = { timeout: 1000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }
  if (process.platform === 'darwin') {
    return {
      async sample() {
        const { stdout } = await run('ps', ['-p', pid, '-o', 'lstart=', '-o', 'etime=', '-o', 'time=', '-o', 'rss='], options)
        return darwinProcessSample(stdout)
      },
    }
  }
  return {
    async sample() {
      const { stdout } = await run('ps', ['-p', pid, '-o', 'rss='], options)
      return { identity: null, cpuMs: null, rssKiB: positiveInteger(Number(stdout.trim())) }
    },
  }
}

export async function startProcessMonitor(pid, source) {
  source ??= await processSource(pid)
  const read = async () => source.sample().catch(() => null)
  const baseline = await read()
  let latestCpu = baseline?.cpuMs ?? null
  let peakRss = baseline?.rssKiB ?? null
  let cpuKnown = baseline?.identity != null && latestCpu !== null
  let pending
  const sample = async () => {
    const current = await read()
    if (current === null || (baseline?.identity != null && current.identity !== baseline.identity)) {
      cpuKnown = false
      return
    }
    if (current.rssKiB !== null) peakRss = Math.max(peakRss ?? 0, current.rssKiB)
    if (current.cpuMs === null || (latestCpu !== null && current.cpuMs < latestCpu)) cpuKnown = false
    latestCpu = current.cpuMs
  }
  const timer = setInterval(() => {
    pending ??= sample().finally(() => { pending = undefined })
  }, 200)
  return async () => {
    clearInterval(timer)
    try {
      await pending
      await sample()
      return {
        processRssKiB: { before: baseline?.rssKiB ?? null, peakObserved: peakRss },
        processCpuTimeMs: cpuKnown ? Math.round((latestCpu - baseline.cpuMs) * 1000) / 1000 : null,
      }
    } finally {
      await source.close?.().catch(() => undefined)
    }
  }
}
