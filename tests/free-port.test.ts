import { createServer, type AddressInfo, type Server } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { freeHere, freePort } from './free-port'

describe('a port for a test server', () => {
  const open: Server[] = []
  const hold = async (host: string): Promise<number> => {
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, host, () => resolve()))
    open.push(server)
    return (server.address() as AddressInfo).port
  }
  afterEach(async () => { for (const server of open.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())) })

  // On macOS a port held on one of the two addresses can still be opened on the other, so each check below is
  // needed there. Other systems may refuse both with either check alone.
  it('is not one that another program holds on the loopback address alone', async () => {
    // What an editor's language server or a virtual machine does. A server may still open such a port on every
    // address, and what is sent to 127.0.0.1 then goes to that program.
    expect(await freeHere(await hold('127.0.0.1'))).toBe(false)
  })

  it('is not one that another program holds on every address', async () => {
    expect(await freeHere(await hold('0.0.0.0'))).toBe(false)
  })

  it('is free on both, and each one asked for is a different one', async () => {
    const ports = [await freePort(), await freePort(), await freePort()]
    expect(new Set(ports).size).toBe(3)
    for (const port of ports) expect(await freeHere(port)).toBe(true)
  })
})
