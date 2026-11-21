import { execFileSync } from 'node:child_process'
import { X509Certificate, generateKeyPairSync } from 'node:crypto'
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { linkCertificate } from '../src/main/core/link-certificate'

const key = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey

it('writes the validity as two UTC times with no separator', () => {
  const { cert } = linkCertificate(key())
  const der = Buffer.from(cert.replace(/-----[A-Z ]+-----|\s/g, ''), 'base64')
  // Each time is tag 0x17, length 13, then YYMMDDHHMMSSZ.
  const times = [...der.toString('latin1').matchAll(/\x17\x0d(\d{12}Z)/g)].map(match => match[1])
  expect(times).toHaveLength(2)
  const read = new X509Certificate(cert)
  const day = 86_400_000
  expect(Math.abs(read.validFromDate.getTime() - (Date.now() - day))).toBeLessThan(60_000)
  expect(Math.abs(read.validToDate.getTime() - (Date.now() + 366 * day))).toBeLessThan(60_000)
})

it('is accepted by the app\'s own TLS, which is stricter than the one the tests run on', () => {
  // The app runs on Electron. Its TLS refused a certificate that Node accepted, and no link server started.
  const electron = createRequire(import.meta.url)('electron') as unknown as string
  const script = `
    const tls = require('node:tls'), https = require('node:https')
    let text = ''
    process.stdin.on('data', chunk => { text += chunk }).on('end', () => {
      const pairs = JSON.parse(text)
      for (const pair of pairs) {
        tls.createSecureContext({ ...pair, minVersion: 'TLSv1.2' })
        https.createServer({ ...pair, minVersion: 'TLSv1.2' }).close()
      }
      process.stdout.write('accepted ' + pairs.length + ' on electron ' + process.versions.electron)
    })`
  const pairs = Array.from({ length: 8 }, () => linkCertificate(key()))
  const answer = execFileSync(electron, ['-e', script], {
    input: JSON.stringify(pairs), encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  expect(answer).toMatch(/^accepted 8 on electron \d+/)
})
