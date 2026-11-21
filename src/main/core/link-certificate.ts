import { randomBytes, sign, createPublicKey, type KeyObject } from 'node:crypto'

function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts)
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255]
  return Buffer.concat([Buffer.from([tag, ...length]), body])
}

/** A minimal self-signed X.509 certificate with the computer's P-256 public key. */
export function linkCertificate(key: KeyObject) {
  const algorithm = Buffer.from('300a06082a8648ce3d040302', 'hex') // ecdsa-with-SHA256
  const name = Buffer.from('3011310f300d06035504030c065065726b4f53', 'hex') // CN=PerkOS
  // UTCTime, YYMMDDHHMMSSZ: what X.509 asks for dates before 2050. The ISO form's "T" left in a time is refused by
  // Electron's TLS, though Node's accepts it, and then no link server starts.
  const time = (date: Date): Buffer => der(0x17, Buffer.from(date.toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, 'Z').slice(2)))
  const now = Date.now()
  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 127) || 1
  const body = der(0x30, der(2, serial), algorithm, name,
    der(0x30, time(new Date(now - 86_400_000)), time(new Date(now + 366 * 86_400_000))),
    name, createPublicKey(key).export({ type: 'spki', format: 'der' }))
  const signature = der(3, Buffer.from([0]), sign('sha256', body, key))
  const cert = der(0x30, body, algorithm, signature)
  return {
    key: key.export({ format: 'pem', type: 'pkcs8' }),
    cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/g)!.join('\n') + '\n-----END CERTIFICATE-----\n',
  }
}
