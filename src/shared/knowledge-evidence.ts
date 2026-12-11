export interface KnowledgeEvidence {
  attempt: number
  sources: Array<{
    kind: 'match' | 'excerpt' | 'rule'
    state: 'available' | 'changed' | 'restricted' | 'unavailable'
    title?: string
  }>
}
