import { describe, expect, it } from 'vitest'
import { networkLabel, networkRank, parseHardwarePorts } from '../src/shared/network-label'

describe('parseHardwarePorts', () => {
  it('reads device and port pairs from macOS output', () => {
    // Excerpt from CCN-STIC-458, figure 163, with Ethernet addresses redacted.
    const output = `
Hardware Port: Wi-Fi
Device: en0
Ethernet Address: <redacted>

Hardware Port: Bluetooth PAN
Device: en4
Ethernet Address: <redacted>

Hardware Port: Thunderbolt 1
Device: en1
Ethernet Address: <redacted>

Hardware Port: Thunderbolt 2
Device: en2
Ethernet Address: <redacted>

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: <redacted>

VLAN Configurations
===================
`
    expect(parseHardwarePorts(output)).toEqual({
      en0: 'Wi-Fi', en4: 'Bluetooth PAN', en1: 'Thunderbolt 1', en2: 'Thunderbolt 2', bridge0: 'Thunderbolt Bridge',
    })
  })

  it('ignores unrelated text and unpaired lines', () => {
    expect(parseHardwarePorts('Hardware Port: Wi-Fi\nSomething else\nDevice: en0')).toEqual({})
  })
})

describe('networkLabel', () => {
  const localAddress = '192.168.10.81'
  const ports = { en0: 'Wi-Fi', bridge0: 'Thunderbolt Bridge' }

  it.each(['100.64.0.0', '100.111.238.93', '100.127.255.255'])('labels %s as Tailscale ahead of the hardware port', address => {
    expect(networkLabel('en0', address, ports)).toBe('Tailscale')
  })

  it.each(['100.63.255.255', '100.128.0.0', '100.64.0.256'])('uses the hardware port for %s', address => {
    expect(networkLabel('en0', address, ports)).toBe('Wi-Fi')
  })

  it('labels a self-assigned address ahead of the hardware port', () => {
    expect(networkLabel('bridge0', '169.254.167.99', ports)).toBe('Direct cable, no network')
  })

  it('uses hardware port names ahead of interface prefixes', () => {
    expect(networkLabel('en0', localAddress, ports)).toBe('Wi-Fi')
    expect(networkLabel('bridge0', localAddress, ports)).toBe('Wired: Thunderbolt Bridge')
  })

  it.each(['bridge100', 'vmnet1', 'vnic0', 'vboxnet0', 'docker0', 'br-abc', 'veth0', 'virbr0'])(
    'labels %s as a virtual machine interface', name => {
      expect(networkLabel(name, '192.168.64.1', ports)).toBe('Virtual machines on this computer')
    },
  )

  it('recognizes the wireless interface prefix', () => {
    expect(networkLabel('wlp2s0', localAddress)).toBe('Wi-Fi')
  })

  it.each(['eth0', 'enp1s0', 'eno1', 'ens1'])('labels %s as Wired', name => {
    expect(networkLabel(name, localAddress)).toBe('Wired')
  })

  it('shows an unrecognized interface name', () => {
    expect(networkLabel('utun0', localAddress)).toBe('Network (utun0)')
    expect(networkLabel('constructor', localAddress, ports)).toBe('Network (constructor)')
  })
})

it('ranks Wi-Fi, wired, Tailscale, and other networks in order', () => {
  expect([
    'Wi-Fi', 'Wired', 'Wired: Thunderbolt Bridge', 'Tailscale', 'Direct cable, no network',
    'Virtual machines on this computer', 'Network (utun0)',
  ].map(networkRank)).toEqual([0, 1, 1, 2, 3, 3, 3])
})
