import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { linkCertificate } from '../src/main/core/link-certificate'

it('listens on both encrypted and plain link ports inside Electron', () => {
  const electron = createRequire(import.meta.url)('electron') as unknown as string
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const script = `
    const { once } = require('node:events')
    const http = require('node:http')
    const https = require('node:https')

    async function main() {
      if (!process.versions.electron) throw new Error('Expected the Electron runtime')
      process.stdin.setEncoding('utf8')
      let input = ''
      for await (const chunk of process.stdin) input += chunk
      const certificate = JSON.parse(input)
      const encrypted = https.createServer({ ...certificate, minVersion: 'TLSv1.2' })
      const plain = http.createServer()

      try {
        await once(encrypted.listen(0, '127.0.0.1'), 'listening')
        await once(plain.listen(0, '127.0.0.1'), 'listening')
        console.log(JSON.stringify({ encrypted: encrypted.address().port, plain: plain.address().port }))
      } finally {
        encrypted.close()
        plain.close()
      }
    }

    main().catch(error => {
      console.error(error)
      process.exitCode = 1
    })`
  const output = execFileSync(electron, ['-e', script], {
    input: JSON.stringify(linkCertificate(privateKey)), encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  const { encrypted, plain } = JSON.parse(output)
  expect(encrypted).toBeGreaterThan(0)
  expect(plain).toBeGreaterThan(0)
})
