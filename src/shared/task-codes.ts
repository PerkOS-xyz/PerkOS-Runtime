/** Allocation seeds stay immutable so concurrent repairs converge after oplog replay. */
export function projectKey(_name: string): string {
  return 'TASK'
}

/** The automatic prefix used before TASK became the default. Migration only. */
export function legacyProjectKey(name: string): string {
  const words = name.match(/[A-Za-z]+/g) ?? []
  return (words.length > 1 ? words.map(word => word[0]).join('') : words[0] ?? 'TASK').slice(0, 4).toUpperCase()
}

type Row = { id: string; fields: Record<string, unknown> }
export function codeAssignments(rows: readonly Row[], key: string): Row[] {
  const ordered = [...rows].sort((a, b) => Number(a.fields.createdAt ?? 0) - Number(b.fields.createdAt ?? 0) || (a.id < b.id ? -1 : 1))
  const number = (value: unknown): number => Number(String(value ?? '').split('-').pop()) || 0
  let next = Math.max(0, ...ordered.map(row => Math.max(number(row.fields.allocation), number(row.fields.code))))
  const used = new Set<number>()
  const changes: Row[] = []
  // Reserve original allocations before assigning collision replacements.
  const reserved = new Set(ordered.map(row => number(row.fields.allocation)).filter(Boolean))
  for (const row of ordered) {
    const allocation = typeof row.fields.allocation === 'string' ? row.fields.allocation : `${key}-${++next}`
    const original = number(allocation)
    let assigned = original
    if (used.has(assigned)) {
      while (used.has(assigned) || reserved.has(assigned)) assigned++
    }
    used.add(assigned)
    const code = `${key}-${assigned}`
    if (row.fields.code !== code || row.fields.allocation !== allocation) changes.push({ id: row.id, fields: { allocation, code } })
  }
  return changes
}
