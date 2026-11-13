/**
 * A port nothing listens on, asked from the system.
 *
 * Suites run side by side. A number made up inside a fixed range may be another suite's, or one this computer
 * already uses (macOS answers on 5000, adb listens on 5037), and a test then talks to something that is not
 * its own server and fails for no reason of its own.
 */
import { createServer, type AddressInfo } from 'node:net'

export async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(0, () => resolve())
  })
  const { port } = probe.address() as AddressInfo
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}
