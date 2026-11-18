// Run: node scripts/measure-node-load.cjs (macOS, no other checks running).
// Add --electron in a desktop session to include real app.getAppMetrics().
// time includes startup and waited-for children, including real sysctl calls.
const path = require('node:path')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const proof = path.resolve('.perkos/proof/node-load-cost')
fs.mkdirSync(proof, { recursive: true })

if (!process.argv.includes('--worker')) {
  if (process.platform !== 'darwin') throw new Error('This measurement uses macOS /usr/bin/time child-process accounting')
  const runs = []
  for (const mode of ['baseline', 'sampler']) {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const executable = process.argv.includes('--electron') ? require('electron') : process.execPath
    const result = spawnSync('/usr/bin/time', ['-p', executable, __filename, '--worker', mode], { env, encoding: 'utf8', timeout: 60_000 })
    fs.writeFileSync(path.join(proof, `${mode}.log`), result.stdout + result.stderr)
    if (result.status !== 0) throw new Error(`${mode} failed (signal ${result.signal || 'none'}): ${result.error || result.stderr}`)
    const timings = Object.fromEntries([...result.stderr.matchAll(/^(real|user|sys)\s+(\d+(?:\.\d+)?)/gm)].map(match => [match[1], Number(match[2])]))
    if (!timings.real || timings.user === undefined || timings.sys === undefined) throw new Error('Missing time output')
    const details = JSON.parse(result.stdout.trim().split('\n').find(line => line.startsWith('{')))
    // Include startup CPU but divide by only the sampling interval, so even the
    // active run alone is a conservative upper bound, independent of baseline.
    runs.push({ ...details, ...timings, cpuPercent: 100 * (timings.user + timings.sys) / 32 })
  }
  const complete = process.argv.includes('--electron') && runs[1].sysctlFailures === 0
    && runs[1].hostCpuBusyPercent !== null && runs[1].hostCpuBusyPercent < 10
  const report = {
    measuredAt: new Date().toISOString(), platform: process.platform, arch: process.arch,
    cores: require('node:os').cpus().length,
    method: '32s each, real os calls and cached sysctl; time user+sys includes startup and waited-for children. Percent of one core.',
    appMetrics: process.argv.includes('--electron'),
    runs, addedCpuPercent: Math.max(0, runs[1].cpuPercent - runs[0].cpuPercent),
    complete,
    samplerBelowOnePercent: runs[1].cpuPercent < 1,
    passed: complete && runs[1].cpuPercent < 1,
  }
  fs.writeFileSync(path.join(proof, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  process.exitCode = report.passed ? 0 : 1
} else {
  const app = process.versions.electron ? require('electron').app : {
    setPath() {}, whenReady: () => Promise.resolve(), exit: code => process.exit(code),
  }
  app.setPath('userData', path.join(proof, 'electron-data'))
  let sysctlCalls = 0
  let sysctlFailures = 0
  const childProcess = require('node:child_process')
  const originalExecFile = childProcess.execFile
  childProcess.execFile = function (file, ...args) {
    if (file === '/usr/sbin/sysctl') {
      sysctlCalls++
      const callback = args.pop()
      args.push((error, ...output) => {
        if (error) sysctlFailures++
        callback(error, ...output)
      })
    }
    return originalExecFile.call(this, file, ...args)
  }
  require('node:module').syncBuiltinESMExports()
  require('tsx/cjs')
  const { Context } = require('@deepseek-ai/cordis')
  const { NodeLoadSampler } = require('../src/main/plugins/node-load/sampler.ts')
  app.whenReady().then(async () => {
    const ctx = new Context()
    const active = process.argv.includes('sampler')
    let metricsCalls = 0
    if (active) await ctx.plugin(NodeLoadSampler, { appLoad: !process.versions.electron ? undefined : () => {
      metricsCalls++
      let cpuPercent = 0
      let memoryBytes = 0
      for (const metric of app.getAppMetrics()) {
        cpuPercent += metric.cpu.percentCPUUsage
        memoryBytes += metric.memory.workingSetSize * 1024
      }
      return { cpuPercent, memoryBytes }
    } })
    await new Promise(resolve => setTimeout(resolve, 32_100))
    const series = active ? ctx.nodeLoad.read().series : []
    const samples = series.length
    await ctx.fiber.dispose()
    console.log(JSON.stringify({ mode: active ? 'sampler' : 'baseline', node: process.versions.node, electron: process.versions.electron, samples, metricsCalls, sysctlCalls, sysctlFailures,
      hostCpuBusyPercent: samples ? series.reduce((sum, sample) => sum + sample.cpuBusy, 0) / samples : null }))
    app.exit(active && (samples < 16 || (process.versions.electron && metricsCalls < 16) || sysctlCalls < 4) ? 1 : 0)
  }).catch(error => { console.error(error); app.exit(1) })
}
