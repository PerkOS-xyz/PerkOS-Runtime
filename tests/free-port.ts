/**
 * A port nothing listens on, asked from the system.
 *
 * Suites run side by side. A number made up inside a fixed range may be another suite's, or one this computer
 * already uses (macOS answers on 5000, adb listens on 5037), and a test then talks to something that is not
 * its own server and fails for no reason of its own.
 *
 * The port is checked on the loopback address and on every address. A program that holds a port on 127.0.0.1
 * alone (an editor's language server, a virtual machine) does not stop a server from opening the same port on
 * every address, and what a test then sends to 127.0.0.1 is answered by that program, not by the test's server.
 */
import { createServer, type AddressInfo, type Server } from 'node:net'

const held = async (port: number, host: string): Promise<Server> => new Promise((resolve, reject) => {
  const probe = createServer()
  probe.once('error', reject)
  probe.listen(port, host, () => resolve(probe))
})
const closed = async (probe: Server): Promise<void> => new Promise(resolve => probe.close(() => resolve()))

/**
 * @returns whether nothing on this computer listens on the port: neither on the loopback address nor on every
 * address. One after the other, never both at once: some systems refuse the second while the first is held.
 */
export async function freeHere(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    const probe = await held(port, host).catch(() => undefined)
    if (probe === undefined) return false
    await closed(probe)
  }
  return true
}

export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = await held(0, '127.0.0.1')
    const { port } = probe.address() as AddressInfo
    await closed(probe)
    if (await freeHere(port)) return port
  }
  throw new Error('No free port on this computer.')
}
