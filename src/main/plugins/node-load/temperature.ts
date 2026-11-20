import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { NodeLoadSample } from '../../../shared/contract'

export type Temperature = Required<Pick<NodeLoadSample, 'tempC'>> & Pick<NodeLoadSample, 'tempCriticalC'>

// Silent: sysfs entries can be absent, unreadable, or disappear while sampling.
const filesIn = (folder: string): Promise<string[]> => readdir(folder).catch(() => [])
// Silent: an unreadable attribute is treated as missing.
const attribute = (folder: string, file: string): Promise<string> => readFile(join(folder, file), 'utf8').then(text => text.trim()).catch(() => '')

function milliCelsius(value: string): number | undefined {
  const parsed = Number(value)
  return /^-?\d+$/.test(value) && Number.isSafeInteger(parsed) ? parsed / 1000 : undefined
}

export function isHot(reading: Temperature): boolean {
  return reading.tempCriticalC !== undefined && reading.tempC >= reading.tempCriticalC - 5
}

async function hwmon(folder: string): Promise<Temperature[]> {
  const name = await attribute(folder, 'name')
  if (name !== 'coretemp' && name !== 'k10temp') return []
  const files = await filesIn(folder)
  const readings = await Promise.all(files.filter(file => /^temp\d+_input$/.test(file)).map(async file => {
    const prefix = file.slice(0, -'_input'.length)
    const label = await attribute(folder, prefix + '_label')
    const packageSensor = name === 'coretemp' ? /^Package id \d+$/.test(label) : label === 'Tctl'
    if (!packageSensor && (label !== '' || prefix !== 'temp1')) return undefined
    const [input, critical] = await Promise.all([
      attribute(folder, file),
      attribute(folder, prefix + '_crit'),
    ])
    return temperature(input, milliCelsius(critical))
  }))
  return readings.filter(reading => reading !== undefined)
}

function temperature(input: string, critical: number | undefined): Temperature | undefined {
  const tempC = milliCelsius(input)
  if (tempC === undefined) return undefined
  return { tempC, ...(critical === undefined ? {} : { tempCriticalC: critical }) }
}

async function thermalZone(folder: string): Promise<Temperature[]> {
  const type = await attribute(folder, 'type')
  if (!/^(?:x86_pkg_temp|cpu(?:[-_]?\d+)?(?:[-_](?:thermal|temp|therm))?|soc_thermal)$/i.test(type)) return []
  const files = await filesIn(folder)
  const trips = await Promise.all(files.filter(file => /^trip_point_\d+_type$/.test(file)).map(async file => {
    const kind = await attribute(folder, file)
    if (kind !== 'critical') return undefined
    return milliCelsius(await attribute(folder, file.replace(/_type$/, '_temp')))
  }))
  const critical = trips.filter(trip => trip !== undefined)
  const input = await attribute(folder, 'temp')
  const reading = temperature(input, critical.length ? Math.min(...critical) : undefined)
  return reading === undefined ? [] : [reading]
}

export async function readCpuTemperature(sysRoot = '/sys'): Promise<Temperature | undefined> {
  const read = async (path: string, pattern: RegExp, sensor: (folder: string) => Promise<Temperature[]>) => {
    const root = join(sysRoot, 'class', path)
    const names = await filesIn(root)
    return (await Promise.all(names.filter(name => pattern.test(name)).map(name => sensor(join(root, name))))).flat()
  }
  const packages = await read('hwmon', /^hwmon\d+$/, hwmon)
  const readings = packages.length ? packages : await read('thermal', /^thermal_zone\d+$/, thermalZone)
  return readings.sort((a, b) => Number(isHot(b)) - Number(isHot(a)) || b.tempC - a.tempC)[0]
}
