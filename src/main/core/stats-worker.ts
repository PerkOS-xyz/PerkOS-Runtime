import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { Context } from '@deepseek-ai/cordis'
import { Oplog } from './oplog'
import { Projects } from './projects'
import { StatsReader, type StatsReply, type StatsRequest } from './stats'

const port = parentPort
if (port === null) throw new Error('Statistics need a worker port.')
const { dataDir, databaseFile } = workerData as { dataDir: string; databaseFile: string }
const database = new DatabaseSync(databaseFile, { readOnly: true })
database.exec('PRAGMA busy_timeout = 5000')
const reader = new StatsReader(dataDir)

port.on('message', ({ id, request }: { id: number; request: StatsRequest }) => {
  try {
    database.exec('BEGIN')
    let facts
    try {
      facts = reader.facts(request, () => {
        // Use fresh service caches inside each SQLite snapshot.
        const ctx = new Context()
        ctx.provide('db', { database, transaction: () => { throw new Error('The statistics database is read-only.') } })
        ctx.provide('nodes', { self: () => request.self })
        const oplog = new Oplog(ctx)
        const projects = new Projects(ctx, { dataDir, readOnly: true })
        return { oplog, projects }
      })
    } finally {
      database.exec('ROLLBACK')
    }
    port.postMessage({ id, facts } satisfies StatsReply)
  } catch (error) {
    port.postMessage({ id, error } satisfies StatsReply)
  }
})
