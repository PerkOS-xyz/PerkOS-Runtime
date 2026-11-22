export function parseHardwarePorts(text: string): Record<string, string> {
  const pairs = text.matchAll(/^Hardware Port:[ \t]*(\S[^\r\n]*)\r?\nDevice:[ \t]*(\S+)[ \t]*\r?$/gm)
  return Object.fromEntries(Array.from(pairs, ([, port, device]) => [device!, port!.trim()]))
}

export function networkLabel(interfaceName: string, address: string, ports?: Readonly<Record<string, string>>): string {
  const tailscale = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (tailscale) {
    const [, second, third, fourth] = tailscale
    if (Number(second) >= 64 && Number(second) <= 127 && Number(third) <= 255 && Number(fourth) <= 255) {
      return 'Tailscale'
    }
  }
  if (address.startsWith('169.254.')) return 'Direct cable, no network'
  if (ports && Object.hasOwn(ports, interfaceName)) {
    const port = ports[interfaceName]
    return port === 'Wi-Fi' ? port : `Wired: ${port}`
  }
  if (/^(bridge|vmnet|vnic|vboxnet|docker|br-|veth|virbr)/.test(interfaceName)) return 'Virtual machines on this computer'
  if (interfaceName.startsWith('wl')) return 'Wi-Fi'
  if (/^(eth|enp|eno|ens)/.test(interfaceName)) return 'Wired'
  return `Network (${interfaceName})`
}

export function networkRank(label: string): number {
  if (label === 'Wi-Fi') return 0
  if (label === 'Wired' || label.startsWith('Wired: ')) return 1
  if (label === 'Tailscale') return 2
  return 3
}
