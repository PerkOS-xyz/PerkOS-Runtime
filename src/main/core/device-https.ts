import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { join } from 'node:path'
import { nearby } from './link-requests'
import { readJson } from './store'

export function deviceHttps(dataDir: string, port: number) {
  const config = readJson(join(dataDir, 'web-https.json'), undefined)
  if (config === undefined) return undefined
  if (typeof config !== 'object' || config === null) throw new Error('Expected HTTPS device settings.')
  const { address, hostname } = config as Record<string, unknown>
  if (typeof address !== 'string' || !isIPv4(address) || address.startsWith('127.') || !nearby(address)) {
    throw new Error('Choose a private network IPv4 address for device HTTPS.')
  }
  if (typeof hostname !== 'string' || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(hostname) || isIPv4(hostname)) {
    throw new Error('Choose a DNS hostname for device HTTPS.')
  }
  const url = new URL(`https://${hostname}:${port}`).origin
  const cert = readFileSync(join(dataDir, 'web-https-cert.pem'))
  if (new X509Certificate(cert).checkHost(new URL(url).hostname, { subject: 'never' }) === undefined) {
    throw new Error('The device HTTPS certificate must include the configured DNS hostname.')
  }
  return { address, url, cert, key: readFileSync(join(dataDir, 'web-https-key.pem')) }
}
