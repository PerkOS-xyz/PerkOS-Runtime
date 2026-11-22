export function fileWaits(
  files: readonly string[], others: readonly { id: string; files?: readonly string[] }[],
): { id: string; file: string }[] {
  const paths = files.map(file => file.trim())
  return others.flatMap(other => {
    const keys = new Set(other.files?.map(file => file.trim().toLowerCase()))
    const file = paths.find(path => keys.has(path.toLowerCase()))
    return file === undefined ? [] : [{ id: other.id, file }]
  })
}
