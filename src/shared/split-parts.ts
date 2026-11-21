/** Whether a proposed part names code it can change in the task folder. */
export function partBuilds(part: { files?: readonly string[] }, exists: (path: string) => boolean): boolean {
  return (part.files ?? []).some(file => {
    const path = file.replaceAll('\\', '/').replace(/^\.\//, '')
    if (!path || path.startsWith('/') || path.split('/').includes('..') || path.startsWith('tests/') || /\.md$/i.test(path)) return false
    const slash = path.lastIndexOf('/')
    return exists(path) || exists(slash < 0 ? '.' : path.slice(0, slash))
  })
}

export const SPLIT_REQUIREMENTS = 'Copy each requirement in the parts’ prompt and acceptance verbatim from the original task’s prompt or acceptance. Keep each complete sentence or list item, including its conditions. Use reviewer notes and builder proposals only to decide how to group the original requirements.'

function requirements(text: string): string[] {
  return text.split(/(?=\r\n|(?<!\r)\n)/).flatMap(line => {
    const marker = line.match(/^\s*(?:[-*•]|\d+[.)])[ \t]+/)?.[0]
    if (marker !== undefined) return [line]
    return line.split(/(?<=[.!?])(?=[ \t]+)/)
  })
}

function requirementText(text: string): string {
  return text.trim().replace(/^(?:[-*•]|\d+[.)])[ \t]+/, '')
}

export function originalSplitRequirements(original: { prompt: string; acceptance: string }): Set<string> {
  return new Set([original.prompt, original.acceptance].flatMap(requirements).map(requirementText).filter(Boolean))
}

export function keepSplitRequirements(
  part: { name: string; prompt: string; acceptance: string }, original: ReadonlySet<string>, removals: string[],
): typeof part {
  const keep = (text: string): string => requirements(text).filter(requirement => {
    const key = requirementText(requirement)
    if (key === '' || original.has(key)) return true
    removals.push(`From “${part.name}”, Sparky removed “${requirement.trim()}” because it was not found in the original task.`)
    return false
  }).join('').trim()
  return { name: part.name, prompt: keep(part.prompt), acceptance: keep(part.acceptance) }
}

export function restoreSplitRequirements(
  parts: readonly { name: string; prompt: string; acceptance: string }[], original: ReadonlySet<string>, changes: string[],
): void {
  const last = parts.at(-1)
  if (last === undefined) return
  const missing = new Set(original)
  for (const part of parts) {
    for (const requirement of originalSplitRequirements(part)) missing.delete(requirement)
  }
  if (missing.size === 0) return
  last.acceptance = [last.acceptance, ...Array.from(missing, requirement => `- ${requirement}`)].filter(Boolean).join('\n')
  for (const requirement of missing) {
    changes.push(`Sparky added “${requirement}” to “${last.name}” because the proposed parts did not cover it.`)
  }
}
