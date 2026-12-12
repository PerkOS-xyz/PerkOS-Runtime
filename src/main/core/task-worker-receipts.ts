import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { TaskWorkerRun } from './work-orders'

export function handInFingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

type HandIn = TaskWorkerRun & {
  id: string
  deviceId: string
  agentId: string
  folderHash: string
  summaryHash: string
  recorded: number
}

export function readHandIn(db: DatabaseSync, id: string): HandIn | undefined {
  return db.prepare(`
    SELECT id, project_id AS projectId, task_id AS taskId, run_id AS runId,
      owner_node AS ownerNode, owner_counter AS ownerCounter, device_id AS deviceId,
      agent_id AS agentId, folder_hash AS folderHash, summary_hash AS summaryHash, recorded
    FROM task_worker_hand_ins WHERE id = ?
  `).get(id) as HandIn | undefined
}

export function saveHandIn(db: DatabaseSync, assignment: TaskWorkerRun & { id: string; deviceId: string },
  agentId: string, folder: string, summary: string): void {
  const inserted = db.prepare(`
    INSERT INTO task_worker_hand_ins (id, project_id, task_id, run_id, owner_node, owner_counter, device_id, agent_id,
      folder_hash, summary_hash, recorded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT (project_id, task_id) DO UPDATE SET id = excluded.id, run_id = excluded.run_id,
      owner_node = excluded.owner_node, owner_counter = excluded.owner_counter, device_id = excluded.device_id,
      agent_id = excluded.agent_id, folder_hash = excluded.folder_hash, summary_hash = excluded.summary_hash, recorded = 0
    WHERE task_worker_hand_ins.run_id <> excluded.run_id
  `).run(assignment.id, assignment.projectId, assignment.taskId, assignment.runId, assignment.ownerNode, assignment.ownerCounter,
    assignment.deviceId, agentId, handInFingerprint(folder), handInFingerprint(summary))
  if (Number(inserted.changes) !== 1) throw new Error('This run already has a hand-in.')
}

export function recordHandIn(db: DatabaseSync, run: TaskWorkerRun, agentId: string, folder: string, summary: string): void {
  db.prepare(`
    UPDATE task_worker_hand_ins SET recorded = 1 WHERE project_id = ? AND task_id = ? AND run_id = ?
      AND owner_node = ? AND owner_counter = ? AND agent_id = ? AND folder_hash = ? AND summary_hash = ?
  `).run(run.projectId, run.taskId, run.runId, run.ownerNode, run.ownerCounter, agentId,
    handInFingerprint(folder), handInFingerprint(summary))
}
