import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Task, TaskProof } from '../../shared/contract'
import { currentCapture, currentCheck, type ReviewArtifact } from '../../shared/review-criterion-evidence'
import { gitReviewPatch } from './git-review-feedback'
import { reviewedTree } from './reviewer-merge'
import { field } from './json'
import { checkEvidenceDigest } from './proof'

async function verifyPng(dataDir: string, sha: string): Promise<boolean> {
  const file = await open(join(dataDir, 'proof-images', sha + '.png'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 24 || stat.size > 8 * 1024 * 1024) return false
    const bytes = Buffer.alloc(stat.size + 1)
    let size = 0
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size)
      if (bytesRead === 0) break
      size += bytesRead
    }
    return size === stat.size && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      && createHash('sha256').update(bytes.subarray(0, size)).digest('hex') === sha
  } finally { await file.close() }
}

export function artifactProof(task: Task, artifact: ReviewArtifact): TaskProof | undefined {
  if (artifact.kind === 'capture') return currentCapture(task, artifact.sha256)
  if (artifact.kind === 'check') return currentCheck(task, artifact.receipt)
}

export async function verifiedReviewArtifact(ctx: Context, task: Task, artifact: ReviewArtifact): Promise<string | undefined> {
  if (artifact.kind === 'diff') {
    const diff = await gitReviewPatch(task)
    if (diff?.reviewPatch?.id === artifact.sha256 && diff.files.some(file => file.path === artifact.path && file.diff !== '')) return artifact.path
    return undefined
  }
  const attempt = task.attempt
  const proof = artifactProof(task, artifact)
  if (attempt === undefined || proof === undefined) return undefined
  const owner = ctx.nodes.self().id
  if (task.worktree && (proof.tree === undefined || (task.reviewTree !== undefined && proof.tree !== task.reviewTree)
    || await reviewedTree(task.worktree) !== proof.tree)) return undefined
  if (artifact.kind === 'capture') {
    if (proof.capture?.computer === owner && await verifyPng(ctx.db.dataDir, artifact.sha256)) return proof.label
    return undefined
  }
  const journal = await ctx.get('log')?.query({
    eventPrefix: 'check.finished', projectId: task.projectId, taskId: task.id, attemptId: attempt.attemptId, limit: 200,
  })
  if (!journal?.entries.some(entry => entry.event === 'check.finished' && entry.nodeId === owner && entry.runId === attempt.runId
    && field(entry.data, 'executionReceipt') === artifact.receipt && field(entry.data, 'evidenceDigest') === checkEvidenceDigest(proof))) return undefined
  return `${proof.label} (${proof.status})`
}
