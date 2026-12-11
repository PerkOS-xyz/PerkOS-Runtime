export const PRICE_SCALE = 1_000_000n
export const MAX_RATE_LENGTH = 16

export function scaledRate(value: string): bigint | undefined {
  const text = value.trim()
  if (!/^(?:[0-9]{1,9}(?:\.[0-9]{1,6})?|\.[0-9]{1,6})$/.test(text)) return
  const [whole = '', fraction = ''] = text.split('.')
  return BigInt(whole || '0') * PRICE_SCALE + BigInt(fraction.padEnd(6, '0'))
}

function minorAmount(amount: bigint, digits: number): string {
  if (digits === 0) return String(amount)
  const text = String(amount).padStart(digits + 1, '0')
  return text.slice(0, -digits) + '.' + text.slice(-digits)
}

/** Round the ratio to the currency's minor unit only after computing the whole estimate. */
export function costLabel(numerator: bigint, denominator: bigint, currencyCode: string): string | undefined {
  const currency = currencyCode.trim().toUpperCase()
  if (!Intl.supportedValuesOf('currency').includes(currency)) return
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits
  if (digits === undefined) return
  const minor = (numerator * (10n ** BigInt(digits)) + denominator / 2n) / denominator
  if (numerator > 0n && minor === 0n) return 'Less than ' + currency + ' ' + minorAmount(1n, digits)
  return currency + ' ' + minorAmount(minor, digits)
}
