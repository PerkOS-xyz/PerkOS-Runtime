/** Whether a proposed part names code it can change in the task folder. */
export function partBuilds(part: { files?: readonly string[] }, exists: (path: string) => boolean): boolean {
  return (part.files ?? []).some(file => {
    const path = file.replaceAll('\\', '/').replace(/^\.\//, '')
    if (!path || path.startsWith('/') || path.split('/').includes('..') || path.startsWith('tests/') || /\.md$/i.test(path)) return false
    const slash = path.lastIndexOf('/')
    return exists(path) || exists(slash < 0 ? '.' : path.slice(0, slash))
  })
}
