export interface KnowledgeEvidenceSource {
  kind: 'match' | 'excerpt' | 'rule'
  state: 'available' | 'changed' | 'restricted' | 'unavailable'
  title?: string
}

export interface KnowledgeEvidence {
  attempt: number
  sources: KnowledgeEvidenceSource[]
  reviewer?: Array<{
    reviewId: string
    deliveryId: string
    attempt: number
    round: number
    part?: { index: number; total: number }
    sources: KnowledgeEvidenceSource[]
  }>
  previous?: Array<{
    runId: string
    attempt?: number
    sources: KnowledgeEvidenceSource[]
  }>
}
