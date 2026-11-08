/** FNV-1a, so a category keeps its colour in every scope and every view. */
export function categoryHue(category: string): number {
  let value = 0x811c9dc5
  for (const char of category.toLowerCase()) value = Math.imul(value ^ char.charCodeAt(0), 0x01000193)
  return (value >>> 0) % 360
}
