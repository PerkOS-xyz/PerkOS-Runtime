import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { digest, DIGEST_DAY_MS, type Digest } from '../shared/reports'
import { readJson, writeJson } from './core/store'
import type {} from './core/coordinator'
import type {} from './core/projects'
import type {} from './milestones'

interface DigestSettings {
  hour: number | null
  previous?: number
  day?: string
}

function settings(dataDir: string): DigestSettings {
  return readJson(join(dataDir, 'digest.json'), { hour: 18 }) as DigestSettings
}

export function dailyHour(dataDir: string): number | null {
  return settings(dataDir).hour
}

export function setDailyHour(dataDir: string, hour: unknown): number | null {
  if (hour !== null && (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 6 || hour > 22)) {
    throw new Error('Choose Off or an hour from 06:00 to 22:00.')
  }
  writeJson(join(dataDir, 'digest.json'), { ...settings(dataDir), hour })
  return hour
}

export function projectDigests(ctx: Context, projectId: string | undefined, since: number, until: number): Digest[] {
  const summaries: Digest[] = []
  for (const project of ctx.projects.list()) {
    if (projectId !== undefined && project.id !== projectId) continue
    const summary = digest({
      project, tasks: ctx.projects.board(project.id), messages: ctx.coordinator.messages(project.id), since, until,
    })
    if (summary !== undefined) summaries.push(summary)
  }
  return summaries
}

export function watchDigest(ctx: Context, dataDir: string): void {
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        const now = new Date()
        const saved = settings(dataDir)
        const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
        if (saved.hour === null || now.getHours() < saved.hour || saved.day === day) return
        const until = now.getTime()
        const digests = projectDigests(ctx, undefined, saved.previous ?? until - DIGEST_DAY_MS, until)
        writeJson(join(dataDir, 'digest.json'), { ...saved, day, previous: until })
        for (const summary of digests) {
          ctx.emit('task/milestone', { type: 'task/milestone', milestone: 'digest', projectId: summary.projectId, at: until, digest: summary })
        }
      } catch (error) {
        console.error('[digest] Could not check the daily summary', error)
      }
    }, 60_000)
    return () => clearInterval(timer)
  })
}
