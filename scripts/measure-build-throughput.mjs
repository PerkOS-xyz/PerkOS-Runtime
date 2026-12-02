import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const help = `Usage: node scripts/measure-build-throughput.mjs --from <ISO time> --to <ISO time> <logs directory or JSONL file> [...]

Times require a timezone (for example, 2026-11-16T09:00:00-05:00).
The JSON report counts starts and finishes in [from, to) and measures peak overlap in that interval.
Supply all retained Runtime journal files through the interval, including earlier days for builds already active at from.
A directory supplies its YYYY-MM-DD.jsonl files. The script only reads the supplied journals.

Each task.started or task.run_finished is counted once per nodeId and runId, using its earliest timestamp.
A start without a finish stays active through the interval. A finish without a start counts only as a finish.
Malformed lines and events without a valid timestamp, nodeId or runId are ignored.
Zero-length or reversed runs count their recorded endpoints and contribute no overlap.`

function time(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value) : NaN
}

async function* journalPaths(paths) {
  for (const path of paths) {
    if (!(await stat(path)).isDirectory()) {
      yield path
      continue
    }
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)) yield join(path, entry.name)
    }
  }
}

// Work.startRun writes these endpoints in the Runtime LogEntry format.
function buildEvent(line) {
  try {
    const entry = /** @type {import('../src/shared/logs.ts').LogEntry | null} */ (JSON.parse(line))
    if (entry?.event !== 'task.started' && entry?.event !== 'task.run_finished') return
    const { ts, nodeId, runId } = entry
    const at = time(ts)
    if (!Number.isFinite(at) || typeof nodeId !== 'string' || !nodeId.trim() || typeof runId !== 'string' || !runId.trim()) return
    return { at, nodeId, runId, endpoint: entry.event === 'task.started' ? 'start' : 'finish' }
  } catch {
    // An incomplete journal line can occur while Runtime is writing the file.
  }
}

async function reportByNode(paths, from, to) {
  if (from === to) return []

  const nodes = new Map()
  for await (const path of journalPaths(paths)) {
    const file = await open(path, 'r')
    try {
      for await (const line of file.readLines()) {
        const event = buildEvent(line)
        if (!event || event.at >= to) continue
        const { at, nodeId, runId, endpoint } = event
        if (!nodes.has(nodeId)) nodes.set(nodeId, new Map())
        const runs = nodes.get(nodeId)
        if (!runs.has(runId)) runs.set(runId, {})
        const run = runs.get(runId)
        run[endpoint] = Math.min(run[endpoint] ?? at, at)
      }
    } finally {
      await file.close()
    }
  }

  const report = []
  for (const nodeId of [...nodes.keys()].sort()) {
    let started = 0
    let finished = 0
    const changes = new Map()
    for (const { start, finish } of nodes.get(nodeId).values()) {
      if (start !== undefined && start >= from) started++
      if (finish !== undefined && finish >= from) finished++
      if (start === undefined) continue

      const first = Math.max(start, from)
      const last = finish ?? to
      if (first >= last) continue
      changes.set(first, (changes.get(first) ?? 0) + 1)
      changes.set(last, (changes.get(last) ?? 0) - 1)
    }

    // Apply all changes at the same instant together, so a handoff has no overlap.
    let active = 0
    let peakConcurrent = 0
    for (const at of [...changes.keys()].sort((a, b) => a - b)) {
      active += changes.get(at)
      peakConcurrent = Math.max(peakConcurrent, active)
    }
    if (started || finished || peakConcurrent) report.push({ nodeId, started, finished, peakConcurrent })
  }
  return report
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { from: { type: 'string' }, to: { type: 'string' }, help: { type: 'boolean' } },
  })
  if (values.help) {
    console.log(help)
  } else {
    const from = time(values.from)
    const to = time(values.to)
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || !positionals.length) {
      throw new Error('Provide --from and --to in chronological order, and at least one journal path. See --help.')
    }
    const nodes = await reportByNode(positionals, from, to)
    console.log(JSON.stringify({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), nodes }, null, 2))
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
