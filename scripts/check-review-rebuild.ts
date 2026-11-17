// Run with: node --import tsx scripts/check-review-rebuild.ts <copied PerkOS data directory>
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync, backup } from 'node:sqlite'
import { join } from 'node:path'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { Orgs } from '../src/main/core/orgs'
import { Bots } from '../src/main/core/bots'
import { Runtimes } from '../src/main/core/runtimes'
import { Projects } from '../src/main/core/projects'
import { sharedData } from '../tests/shared-data'

async function main() {
  const source = process.argv[2]
  assert(source, 'Pass the directory containing the copied PerkOS database and configuration')
  mkdirSync(join(process.cwd(), '.perkos/proof'), { recursive: true })
  const dataDir = mkdtempSync(join(process.cwd(), '.perkos/proof/database-'))
  const ctx = new Context()
  try {
    const db = new DatabaseSync(join(source, 'perkos.db'), { readOnly: true })
    try { await backup(db, join(dataDir, 'perkos.db')) } finally { db.close() }
    for (const name of ['node.json', 'orgs.json', 'bots.json', 'projects.json']) copyFileSync(join(source, name), join(dataDir, name))
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    const projects = ctx.projects.list().map(project => ({ project, reviews: ctx.projects.reviewSummaries(project.id) }))
    const busiest = projects.sort((a, b) => b.reviews.length - a.reviews.length)[0]
    assert(busiest?.reviews.length, 'The database must contain review history')
    const { project, reviews } = busiest
    const scope = 'project:' + project.id
    const savedDiffs = new Set(ctx.db.database.prepare(`SELECT entity_id FROM state WHERE scope = ? AND entity = 'review' AND field = 'diff' AND value <> 'null'`)
      .all(scope).map(row => row.entity_id))
    const review = reviews.find(record => savedDiffs.has(record.id))
    assert(review, 'The busiest project must have a review with a saved diff')
    const evidence = ctx.projects.reviewRecord(project.id, review.id)
    assert(evidence?.prompt && evidence.diff, 'The review must have a prompt and diff')
    const tasks = ctx.projects.board(project.id).length
    const firstPriority = ctx.oplog.get(scope, 'task', review.taskId, 'priority')?.priority === 'High' ? 'Medium' : 'High'
    const secondPriority = firstPriority === 'High' ? 'Medium' : 'High'
    const boardTimes: number[] = []
    const originalBoard = ctx.projects.board.bind(ctx.projects)
    ctx.projects.board = id => {
      const start = performance.now()
      const result = originalBoard(id)
      if (id === project.id) boardTimes.push(performance.now() - start)
      return result
    }
    const reads: string[] = []
    let reviewReadMs = 0
    // Count actual record reads, including reads that need no authored fields.
    const cache = ctx.projects as unknown as {
      readReview(projectId: string, id: string, taskId: unknown, owners: Map<string, string | undefined>): unknown
    }
    const readReview = cache.readReview.bind(cache)
    cache.readReview = (...args) => {
      const start = performance.now()
      reads.push(args[1])
      try {
        return readReview(...args)
      } finally {
        reviewReadMs += performance.now() - start
      }
    }
    const authored = ctx.oplog.authored.bind(ctx.oplog)
    ctx.oplog.authored = (...args) => {
      if (args[1] === 'review') assert.equal(args[4], 'summary', 'The board must query review summaries only')
      return authored(...args)
    }
    console.log({ source, measuredAt: new Date().toISOString(), reviews: reviews.length, tasks })
    const failures: string[] = []
    for (const [entity, id, field, expected] of [
      ['task', review.taskId, 'priority', 0],
      ['review', review.id, 'note', 1],
    ] as const) {
      const times: number[] = []
      const rebuilds: number[] = []
      for (let iteration = 0; iteration < 20; iteration++) {
        reads.length = 0
        reviewReadMs = 0
        boardTimes.length = 0
        const start = performance.now()
        const value = entity === 'task' ? (iteration % 2 ? secondPriority : firstPriority) : 'Benchmark ' + iteration
        const ops = ctx.oplog.write(scope, entity, id, { [field]: value })
        const end = performance.now()
        assert.equal(ops.length, 1, 'The benchmark must change the field')
        assert.equal(boardTimes.length, 1, 'The write must rebuild the board once')
        assert.deepEqual(reads, expected ? [id] : [], entity + ' write refreshed unexpected reviews')
        // Count synchronous review refresh and board construction, excluding the database write.
        times.push(end - start)
        rebuilds.push(boardTimes[0]! + reviewReadMs)
      }
      const stats = (samples: number[]) => {
        samples.sort((a, b) => a - b)
        return { min: samples[0], median: samples[10], max: samples.at(-1) }
      }
      console.log({ entity, reviewReads: expected, writeAndBoardMs: stats(times), boardAndReviewRefreshMs: stats(rebuilds) })
      if (Math.max(...rebuilds) >= 10) failures.push(entity + ' board and review refresh exceeded 10 ms')
    }
    ctx.oplog.authored = authored
    const saved = ctx.projects.reviewRecord(project.id, review.id)
    assert.equal(saved?.prompt, evidence.prompt)
    assert.equal(saved?.diff, evidence.diff)
    console.log('Review prompt and diff preserved')
    if (failures.length) throw new Error(failures.join('; '))
  } finally {
    try {
      await ctx.fiber.dispose()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  }
}
await main()
