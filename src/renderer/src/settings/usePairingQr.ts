import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { readTheme, hexColor, useThemeRevision } from '../theme'

export function usePairingQr(text: string | undefined): string | undefined {
  const revision = useThemeRevision()
  const [qr, setQr] = useState<{ text: string; url: string }>()
  useEffect(() => {
    if (text === undefined) return
    const color = readTheme()
    let current = true
    void QRCode.toDataURL(text, { margin: 4, width: 360, color: { dark: hexColor(color('--qr-dark')), light: hexColor(color('--qr-light')) } })
      .then(url => { if (current) setQr({ text, url }) }, () => { if (current) setQr(undefined) })
    return () => { current = false }
  }, [text, revision])
  return qr?.text === text ? qr?.url : undefined
}
