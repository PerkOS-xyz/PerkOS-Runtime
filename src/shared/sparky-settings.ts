import { REVIEW_LIMIT_MAX } from './review-limit'
import { MAX_MERGE_MAX_LINES, isMergeMaxDiff, isCheckMinutes, isReviewRoundLimit } from './review'
import { builtInThemes, validateProjectTheme } from '../renderer/public/theme-palette.js'
import type { ProjectTheme } from './themes'

export const personOnlySettings = 'Only you can change access, allowed commands, or other settings that grant agents more permissions, in Project settings.'

export const settingFields = [
  'review', 'reviewLimit', 'reviewRoundLimit', 'router', 'routerMoves', 'merger', 'mergeAfterApproval',
  'autoRun', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes', 'selfRepair', 'rebalanceWaiting', 'learnAlone', 'excludedBuildAgents', 'excludedReviewAgents',
] as const satisfies readonly SettingAction['field'][]

export const settingsBrief = [
  'For a project setting, use {"kind":"setting","field":"...","value":...}. Use one action per field.',
  'Allowed fields and values: review ("person" or "reviewer"), reviewLimit (review queue limit), reviewRoundLimit (rounds per task), router ("here" or "nobody"), routerMoves (boolean), merger (null for the person or {"nodeId":"...","agentId":"..."}), mergeAfterApproval, autoRun, selfRepair, rebalanceWaiting and learnAlone (booleans), mergeMaxLines, mergeMaxDiff (characters) and checkMinutes (minutes).',
  'For excludedBuildAgents or excludedReviewAgents, give the full list of "computerId:agentId" strings for agents kept out of builds or reviews. Use [] to clear it.',
  'For theme, use a built-in ID (' + Object.keys(builtInThemes).join(', ') + '), null to clear, or {"name":"...","scheme":"dark","version":1,"tokens":{"--bg-rgb":"#141022","--surface-rgb":"#251E37","--bg-raised-rgb":"#302644","--text":"#FAF4FF","--ember-rgb":"#D99CFF"}} for a custom palette. Scheme can be dark or light. Use supported theme tokens and CSS hex colors.',
  'The card shows current and proposed values. Ask for clarification if the requested value or assignment is unclear. When proposing to enable automation, propose related assignments and limits first.',
].join('\n')

type SwitchField = 'routerMoves' | 'mergeAfterApproval' | 'autoRun' | 'selfRepair' | 'rebalanceWaiting' | 'learnAlone'
type NumberField = 'reviewLimit' | 'reviewRoundLimit' | 'mergeMaxLines' | 'mergeMaxDiff' | 'checkMinutes'
type Merger = { nodeId: string; agentId: string }

export type SettingAction = { kind: 'setting' } & (
  | { field: SwitchField; value: boolean }
  | { field: NumberField; value: number }
  | { field: 'review'; value: 'person' | 'reviewer' }
  | { field: 'router'; value: 'here' | 'nobody' }
  | { field: 'excludedBuildAgents' | 'excludedReviewAgents'; value: string[] }
  | { field: 'merger'; value: Merger | null }
  | { field: 'theme'; value: ProjectTheme | null }
)

export const windowConfirmedSettings: ReadonlySet<SettingAction['field']> = new Set([
  'review', 'merger', 'mergeAfterApproval', 'mergeMaxLines', 'mergeMaxDiff', 'checkMinutes',
])

export function parseSetting(field: unknown, value: unknown): SettingAction {
  const kind = 'setting'
  switch (field) {
    case 'theme': {
      const theme = validateProjectTheme(value)
      if (theme !== undefined) return { kind, field, value: theme }
      break
    }
    case 'review':
      if (value === 'person' || value === 'reviewer') return { kind, field, value }
      break
    case 'router':
      if (value === 'here' || value === 'nobody') return { kind, field, value }
      break
    case 'excludedBuildAgents':
    case 'excludedReviewAgents':
      if (Array.isArray(value) && value.every(id => typeof id === 'string' && /^[^:\s]+:[^:\s]+$/.test(id))) return { kind, field, value }
      break
    case 'merger':
      if (value === null) return { kind, field, value }
      if (typeof value === 'object' && !Array.isArray(value)) {
        const { nodeId, agentId } = value as Partial<Merger>
        if (Object.keys(value).length === 2 && typeof nodeId === 'string' && nodeId.length > 0 && nodeId.length <= 200 &&
            typeof agentId === 'string' && agentId.length > 0 && agentId.length <= 200) return { kind, field, value: { nodeId, agentId } }
      }
      break
    case 'reviewLimit':
    case 'mergeMaxLines':
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= (field === 'reviewLimit' ? REVIEW_LIMIT_MAX : MAX_MERGE_MAX_LINES)) return { kind, field, value }
      break
    case 'reviewRoundLimit':
      if (isReviewRoundLimit(value)) return { kind, field, value }
      break
    case 'mergeMaxDiff':
      if (isMergeMaxDiff(value)) return { kind, field, value }
      break
    case 'checkMinutes':
      if (isCheckMinutes(value)) return { kind, field, value }
      break
    case 'routerMoves':
    case 'mergeAfterApproval':
    case 'autoRun':
    case 'selfRepair':
    case 'rebalanceWaiting':
    case 'learnAlone':
      if (typeof value === 'boolean') return { kind, field, value }
      break
    default:
      throw new Error('That setting is unavailable. ' + personOnlySettings)
  }
  throw new Error('Invalid value for ' + field + '.')
}
