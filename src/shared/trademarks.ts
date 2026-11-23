export const themeNotices: Record<string, readonly string[]> = {
  stellar: [
    '"Stellar" is a trademark of the Stellar Development Foundation. All rights reserved.',
    'This is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation.',
  ],
}

export const stellarNotices = themeNotices.stellar!

export function networkNotices(header?: { name: string; notices: readonly string[] }): readonly string[] {
  if (!header) return []
  const required = header.name.trim().toLowerCase() === 'stellar' ? stellarNotices : []
  return [...new Set([...header.notices, ...required])]
}
