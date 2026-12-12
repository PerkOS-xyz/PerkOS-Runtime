const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { readFileSync, readdirSync } = require('node:fs')
const { cpus, freemem, release, totalmem } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { startMacosGpuSampling } = require('./shot-macos-gpu.cjs')

const states = ['visible', 'minimized', 'hidden']
const activities = ['idle', 'synthetic']
const settleMs = 1200
const hostOtherCpuLimit = 10
const stateEvents = ['show', 'hide', 'minimize', 'restore', 'focus', 'blur']

function rendererDigest(directory) {
  const digest = createHash('sha256')
  function visit(folder, prefix) {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      const relative = prefix + entry.name
      const path = join(folder, entry.name)
      if (entry.isDirectory()) visit(path, relative + '/')
      else if (entry.isFile() && /\.(html|css|js)$/.test(entry.name)) {
        digest.update(relative + '\0').update(createHash('sha256').update(readFileSync(path)).digest())
      }
    }
  }
  visit(directory, '')
  return digest.digest('hex')
}

function identifyBuild() {
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim()
  return {
    packageVersion: require('../package.json').version,
    checkoutCommit: git(['rev-parse', 'HEAD']),
    checkoutHasTrackedEdits: Boolean(git(['status', '--porcelain', '--untracked-files=no'])),
    rendererSha256: rendererDigest('out/renderer'),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    osRelease: release(),
    arch: process.arch,
    logicalCores: cpus().length,
  }
}

function hostCpu() {
  const cores = cpus()
  const idle = cores.reduce((sum, cpu) => sum + cpu.times.idle, 0)
  const total = cores.reduce((sum, cpu) => sum + Object.values(cpu.times).reduce((all, value) => all + value, 0), 0)
  return { cores: cores.length, idle, total, freeMemoryKiB: Math.trunc(freemem() / 1024) }
}

function hostBusyPercent(before, after) {
  const total = after.total - before.total
  const idle = after.idle - before.idle
  return before.cores > 0 && before.cores === after.cores && total > 0 && idle >= 0 && idle <= total
    ? 100 * (total - idle) / total : null
}

const round = value => value === null ? null : Number(value.toFixed(3))

async function sampleBeforeLaunch({ seconds, contention, sampleMacosGpu }) {
  const beganAt = new Date().toISOString()
  const durationMs = seconds * 1000
  const before = hostCpu()
  const start = performance.now()
  const finishGpu = sampleMacosGpu ? startMacosGpuSampling(durationMs) : undefined
  await delay(durationMs)
  const elapsedMs = performance.now() - start
  const gpuHardware = finishGpu?.()
  const after = hostCpu()
  const busy = hostBusyPercent(before, after)
  const invalid = []
  if (contention) invalid.push(contention)
  if (busy === null) invalid.push('Host CPU could not be checked for contention.')
  else if (busy >= hostOtherCpuLimit) invalid.push('Host CPU reached the contention limit before launch.')
  return {
    beganAt, elapsedMs: round(elapsedMs), cpuComparable: invalid.length === 0, invalid,
    hostBusyCpuPercent: round(busy), hostTotalMemoryKiB: Math.trunc(totalmem() / 1024),
    hostFreeMemoryKiB: { start: before.freeMemoryKiB, end: after.freeMemoryKiB },
    gpuHardwareUtilizationPercent: round(gpuHardware?.percent ?? null),
    ...(gpuHardware && { gpuHardwareReadingCount: gpuHardware.count }),
  }
}

function workingSetKiB(metrics, includes) {
  const values = metrics.filter(includes).map(metric => metric.memory?.workingSetSize)
  return values.length > 0 && values.every(value => Number.isFinite(value) && value > 0)
    ? values.reduce((sum, value) => sum + value, 0) : null
}

function cpuPercent(before, after, elapsedMs, includes) {
  const prior = before.filter(includes)
  const current = after.filter(includes)
  if (!prior.length || prior.length !== current.length || elapsedMs <= 0) return null
  let cpuSeconds = 0
  for (const metric of current) {
    const from = prior.find(item => item.pid === metric.pid && item.type === metric.type)?.cpu?.cumulativeCPUUsage
    const to = metric.cpu?.cumulativeCPUUsage
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return null
    cpuSeconds += to - from
  }
  return 100 * cpuSeconds / (elapsedMs / 1000)
}

function observedState(expected, state) {
  if (expected === 'visible') return state.visible && !state.minimized
  if (expected === 'minimized') return state.minimized
  return !state.visible && !state.minimized
}

function summarizeSample({ expected, activity, begin, end, nativeChanges, elapsedMs, contention, gpuHardware }) {
  const appCpu = cpuPercent(begin.metrics, end.metrics, elapsedMs, () => true)
  const rendererCpu = cpuPercent(begin.metrics, end.metrics, elapsedMs, metric => metric.pid === begin.rendererPid)
  const gpuProcessCpu = cpuPercent(begin.metrics, end.metrics, elapsedMs, metric => metric.type === 'GPU')
  const hostBusy = hostBusyPercent(begin.host, end.host)
  const hostOther = hostBusy === null || appCpu === null ? null : Math.max(0, hostBusy - appCpu / begin.host.cores)
  const frameDelta = end.visibility.frames - begin.visibility.frames
  const expectedDocumentVisibility = expected === 'visible' ? 'visible' : 'hidden'
  const documentVisibilityMatchedState = begin.visibility.visibility === expectedDocumentVisibility && end.visibility.visibility === expectedDocumentVisibility
  const invalid = []
  if (contention) invalid.push(contention)
  if (hostOther === null) invalid.push('Host CPU could not be checked for contention.')
  else if (hostOther >= hostOtherCpuLimit) invalid.push('Other host CPU reached the contention limit.')
  if (!observedState(expected, begin.visibility) || !observedState(expected, end.visibility)
    || begin.visibility.changes !== end.visibility.changes || nativeChanges.length) invalid.push('Window state did not stay as requested.')
  if (expected === 'visible' && (!documentVisibilityMatchedState
    || ![begin.visibility, end.visibility].every(state => state.nativeFocused && state.focused))) {
    invalid.push('Visible window and document focus could not be confirmed.')
  }
  if (begin.rendererPid !== end.rendererPid || rendererCpu === null) invalid.push('Renderer CPU is unavailable for this interval.')
  if (expected === 'visible' && activity === 'synthetic' && frameDelta <= 0) invalid.push('The visible synthetic animation produced no frames.')
  const memory = includes => ({
    start: workingSetKiB(begin.metrics, includes),
    end: workingSetKiB(end.metrics, includes),
  })
  const rendererMemoryKiB = { start: workingSetKiB(begin.metrics, metric => metric.pid === begin.rendererPid),
    end: workingSetKiB(end.metrics, metric => metric.pid === end.rendererPid) }
  return {
    state: expected, activity, cpuComparable: invalid.length === 0, invalid, elapsedMs: round(elapsedMs),
    start: begin.visibility, end: end.visibility, documentVisibilityMatchedState, nativeChanges, syntheticFrames: frameDelta,
    appCpuPercentOfOneCore: round(appCpu), rendererCpuPercentOfOneCore: round(rendererCpu),
    gpuProcessCpuPercentOfOneCore: round(gpuProcessCpu), hostBusyCpuPercent: round(hostBusy), otherHostCpuPercent: round(hostOther),
    memoryKiB: { application: memory(() => true), renderer: rendererMemoryKiB, gpuProcess: memory(metric => metric.type === 'GPU'),
      hostFree: { start: begin.host.freeMemoryKiB ?? null, end: end.host.freeMemoryKiB ?? null } },
    gpuHardwareUtilizationPercent: round(gpuHardware?.percent ?? null),
    ...(gpuHardware && { gpuHardwareReadingCount: gpuHardware.count }),
  }
}

function installStimulus() {
  let frames = 0
  let changes = 0
  let animationFrame
  let marker
  document.addEventListener('visibilitychange', () => { changes++ })
  const frame = time => {
    frames++
    marker.style.transform = 'translateX(' + Math.sin(time / 120) * 30 + 'px)'
    animationFrame = requestAnimationFrame(frame)
  }
  globalThis.perkosWindowLoadFixture = {
    set(synthetic) {
      if (!synthetic) {
        cancelAnimationFrame(animationFrame)
        marker?.remove()
        marker = undefined
        return
      }
      if (marker) return
      marker = document.createElement('div')
      marker.setAttribute('aria-hidden', 'true')
      marker.style.cssText = 'pointer-events:none;position:fixed;z-index:10000;right:45px;bottom:14px;width:24px;height:24px;border-radius:50%;background:#e78e42'
      document.body.append(marker)
      animationFrame = requestAnimationFrame(frame)
    },
    read() {
      return { frames, changes, visibility: document.visibilityState, focused: document.hasFocus() }
    },
  }
}

async function compareWindowLoad({ window, app, seconds, contention, sampleMacosGpu, beforeLaunch, fixture }) {
  const build = identifyBuild()
  const measuredAt = new Date().toISOString()
  const contents = window.webContents
  await contents.executeJavaScript('(' + installStimulus.toString() + ')()')
  const glimpse = async () => ({
    ...await contents.executeJavaScript('globalThis.perkosWindowLoadFixture.read()'),
    visible: window.isVisible(),
    minimized: window.isMinimized(),
    nativeFocused: window.isFocused(),
  })
  const samples = []
  for (const activity of activities) {
    if (window.isMinimized()) window.restore()
    window.show()
    if (process.platform === 'darwin') app.focus({ steal: true })
    window.focus()
    await contents.executeJavaScript('globalThis.perkosWindowLoadFixture.set(' + (activity === 'synthetic') + ')')
    for (const expected of states) {
      if (expected === 'minimized') window.minimize()
      if (expected === 'hidden') {
        if (window.isMinimized()) {
          window.restore()
          // macOS can finish restoring after hide() and make the window visible again.
          await delay(settleMs)
        }
        window.hide()
      }
      await delay(settleMs)
      const nativeChanges = []
      const listeners = stateEvents.map(event => {
        const listen = () => nativeChanges.push(event)
        window.on(event, listen)
        return [event, listen]
      })
      try {
        const startVisibility = await glimpse()
        const begin = { visibility: startVisibility, rendererPid: contents.getOSProcessId(), metrics: app.getAppMetrics(), host: hostCpu() }
        const start = performance.now()
        const finishGpu = sampleMacosGpu ? startMacosGpuSampling(seconds * 1000) : undefined
        await delay(seconds * 1000)
        const elapsedMs = performance.now() - start
        const gpuHardware = finishGpu?.()
        const end = { metrics: app.getAppMetrics(), host: hostCpu(), rendererPid: contents.getOSProcessId(), visibility: await glimpse() }
        samples.push(summarizeSample({ expected, activity, begin, end, nativeChanges, elapsedMs, contention, gpuHardware }))
      } finally {
        for (const [event, listen] of listeners) window.removeListener(event, listen)
      }
    }
  }
  const backgroundDifferences = samples.filter(sample => sample.state !== 'visible').map(sample => {
    const visible = samples.find(candidate => candidate.state === 'visible' && candidate.activity === sample.activity)
    const difference = metric => sample.cpuComparable && visible?.cpuComparable && sample[metric] !== null && visible[metric] !== null
      ? Number((sample[metric] - visible[metric]).toFixed(3)) : null
    return {
      state: sample.state, activity: sample.activity,
      rendererCpuPercentagePoints: difference('rendererCpuPercentOfOneCore'),
      gpuProcessCpuPercentagePoints: difference('gpuProcessCpuPercentOfOneCore'),
    }
  })
  return {
    measuredAt, build, fixture, requestedSecondsPerSample: seconds, settleMs, hostOtherCpuLimit,
    beforeLaunch: beforeLaunch ?? null, backgroundDifferences,
    gpuHardwareMetric: samples.some(sample => sample.gpuHardwareUtilizationPercent !== null)
      ? 'macos-system-ioaccelerator-device-utilization' : 'unavailable',
    cpuComparable: samples.every(sample => sample.cpuComparable),
    samples,
  }
}

module.exports = { compareWindowLoad, sampleBeforeLaunch, summarizeSample }
