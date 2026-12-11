const { execFile } = require('node:child_process')
const { promisify } = require('node:util')

const run = promisify(execFile)
const probeTimeoutMs = 200
const samplePositions = [0.25, 0.5, 0.75]

function parseMacosGpuPercent(output) {
  const keys = [...output.matchAll(/"Device Utilization %"/g)]
  if (keys.length !== 1) return null
  const [key] = keys
  const token = /^[ \t]*=[ \t]*(\d+(?:\.\d+)?)(?=[ \t]*(?:[,}\r\n]|$))/.exec(output.slice(key.index + key[0].length))
  if (token === null) return null
  const value = Number(token[1])
  return value <= 100 ? value : null
}

async function readMacosGpuPercent(signal) {
  const { stdout } = await run('/usr/sbin/ioreg', ['-r', '-d', '1', '-w0', '-c', 'IOAccelerator'], {
    encoding: 'utf8', maxBuffer: 512 * 1024, timeout: probeTimeoutMs, signal,
  })
  return parseMacosGpuPercent(stdout)
}

// Schedule a fixed number of probes within the CPU interval. The driver counter
// describes the entire GPU, including desktop compositing and other applications.
function startMacosGpuSampling(durationMs, { platform = process.platform, read = readMacosGpuPercent } = {}) {
  if (platform !== 'darwin') return undefined
  const deadline = performance.now() + durationMs
  const controller = new AbortController()
  const readings = []
  let pending = false
  const timers = samplePositions.map(position => setTimeout(async () => {
    if (pending || performance.now() + probeTimeoutMs >= deadline) return
    pending = true
    try {
      const value = await read(controller.signal)
      if (!controller.signal.aborted && performance.now() < deadline && Number.isFinite(value) && value >= 0 && value <= 100) {
        readings.push(value)
      }
    } catch {
      // Driver support and read failures are reflected in the valid reading count.
    } finally {
      pending = false
    }
  }, durationMs * position))

  return () => {
    for (const timer of timers) clearTimeout(timer)
    controller.abort()
    const count = readings.length
    return { count, percent: count < 2 ? null : readings.reduce((sum, value) => sum + value, 0) / count }
  }
}

module.exports = { parseMacosGpuPercent, startMacosGpuSampling }
