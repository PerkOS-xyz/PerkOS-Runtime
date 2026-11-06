/**
 * Read a field from parsed JSON without trusting its shape.
 * @param value - parsed JSON.
 * @param key - field name.
 * @returns the field value, or undefined.
 */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
}
