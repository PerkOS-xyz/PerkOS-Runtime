/**
 * The PerkOS agent avatar system, as PerkOS App ships it
 * (`PerkOS/app/lib/agentAvatarIdentity.ts`, avatar V3): 30 curated 3D
 * companion archetypes, one per kind of work. An agent keeps the archetype it
 * was given, or a small photo its owner chose. Runtime state is drawn by the
 * window and never changes the stored look.
 *
 * Shared by the core (to give new agents a look) and the window (to draw it).
 * The images live in `src/renderer/src/avatars/v3/`, named `NN-slug.webp`.
 */

export type AvatarRole =
  | 'lead' | 'builder' | 'reviewer' | 'qa' | 'support' | 'research' | 'analysis'
  | 'knowledge' | 'workflow' | 'ops' | 'sales' | 'growth' | 'security' | 'generalist'

export interface AvatarArchetype {
  id: number
  /** File name without the number, as PerkOS App names it. */
  slug: string
  label: string
  /** The archetype's own colour, for its glow. */
  hue: number
  roles: readonly AvatarRole[]
}

const entry = (id: number, slug: string, label: string, hue: number, roles: readonly AvatarRole[]): AvatarArchetype => ({ id, slug, label, hue, roles })

/** Append-only, in PerkOS App's order: released ids and files never move. */
export const AVATAR_ARCHETYPES: readonly AvatarArchetype[] = [
  entry(1, 'project-lead', 'Project Lead', 355, ['lead']),
  entry(2, 'researcher', 'Researcher', 188, ['research']),
  entry(3, 'builder', 'Builder', 210, ['builder']),
  entry(4, 'qa-guardian', 'QA Guardian', 116, ['qa']),
  entry(5, 'data-analyst', 'Data Analyst', 286, ['analysis']),
  entry(6, 'knowledge-curator', 'Knowledge Curator', 100, ['knowledge']),
  entry(7, 'workflow-orchestrator', 'Workflow Orchestrator', 288, ['workflow', 'lead']),
  entry(8, 'operations-specialist', 'Operations Specialist', 184, ['ops']),
  entry(9, 'marketing-creative', 'Growth Creative', 330, ['growth']),
  entry(10, 'security-guardian', 'Security Guardian', 42, ['security']),
  entry(11, 'sales-navigator', 'Sales Navigator', 38, ['sales']),
  entry(12, 'support-concierge', 'Support Concierge', 28, ['support']),
  entry(13, 'finance-steward', 'Finance Steward', 126, ['analysis', 'ops']),
  entry(14, 'compliance-auditor', 'Compliance Auditor', 220, ['reviewer', 'security']),
  entry(15, 'content-producer', 'Content Producer', 8, ['growth', 'builder']),
  entry(16, 'social-manager', 'Social Manager', 188, ['growth', 'support']),
  entry(17, 'ecommerce-merchandiser', 'Ecommerce Merchandiser', 332, ['growth', 'sales']),
  entry(18, 'inventory-planner', 'Inventory Planner', 176, ['ops', 'analysis']),
  entry(19, 'customer-success-guide', 'Customer Success Guide', 202, ['support', 'sales']),
  entry(20, 'legal-researcher', 'Legal Researcher', 278, ['research', 'reviewer']),
  entry(21, 'recruiter', 'Recruiter', 8, ['support', 'lead']),
  entry(22, 'product-designer', 'Product Designer', 184, ['builder', 'growth']),
  entry(23, 'copywriter', 'Copywriter', 38, ['growth', 'builder']),
  entry(24, 'video-producer', 'Video Producer', 320, ['growth', 'builder']),
  entry(25, 'payment-coordinator', 'Payment Coordinator', 104, ['ops', 'analysis']),
  entry(26, 'risk-analyst', 'Risk Analyst', 358, ['analysis', 'security']),
  entry(27, 'event-coordinator', 'Event Coordinator', 42, ['workflow', 'support']),
  entry(28, 'localization-specialist', 'Localization Specialist', 248, ['support', 'research']),
  entry(29, 'data-clerk', 'Data Clerk', 208, ['knowledge', 'ops']),
  entry(30, 'executive-assistant', 'Executive Assistant', 326, ['lead', 'workflow']),
]

/** Sparky has its own face, the samurai head PerkOS App shows for it, never one of the archetypes. */
export const SPARKY_AVATAR = 'sparky'

/** The archetype each role in the agent dialog starts with. */
const ROLE_AVATAR: Record<string, number> = {
  assistant: 30,
  pm: 1,
  researcher: 2,
  builder: 3,
  reviewer: 14,
  marketing: 9,
  sales: 11,
  support: 12,
  analyst: 5,
  ops: 8,
  trader: 26,
  knowledge: 6,
}

/** An archetype id, Sparky's own face (`sparky`), or a small JPEG photo as a data URL. */
export type AgentAvatar = number | string

/** The largest photo kept, as a data URL. PerkOS App uses the same bound. */
export const MAX_AVATAR_PHOTO_LENGTH = 24_000

/**
 * @param value - a stored or submitted avatar.
 * @returns whether it is Sparky's face, a catalog id or a small JPEG data URL. Remote URLs are never accepted.
 */
export function isAgentAvatar(value: unknown): value is AgentAvatar {
  return value === SPARKY_AVATAR
    || (typeof value === 'number' && AVATAR_ARCHETYPES.some(item => item.id === value))
    || (typeof value === 'string' && value.length <= MAX_AVATAR_PHOTO_LENGTH
      && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/.test(value))
}

/** FNV-1a, as PerkOS App seeds its avatars. */
function hash(value: string): number {
  let result = 0x811c9dc5
  for (let i = 0; i < value.length; i += 1) {
    result ^= value.charCodeAt(i)
    result = Math.imul(result, 0x01000193)
  }
  return result >>> 0
}

/**
 * The kind of work a free-text role names, with PerkOS App's keywords.
 * @param label - a role or a name.
 * @returns the matching avatar role, or `generalist`.
 */
export function inferAvatarRole(label: string): AvatarRole {
  const text = label.toLowerCase()
  if (/lead|manager|coordinator|director|executive|\bpm\b/.test(text)) return 'lead'
  if (/build|engineer|develop|implement|code|design|producer|writer/.test(text)) return 'builder'
  if (/review|editor|audit|legal/.test(text)) return 'reviewer'
  if (/\bqa\b|quality|test|verif/.test(text)) return 'qa'
  if (/support|customer|concierge|care|localiz|recruit/.test(text)) return 'support'
  if (/research|discover|scout|search/.test(text)) return 'research'
  if (/analy|data|finance|account|report|risk/.test(text)) return 'analysis'
  if (/knowledge|learn|document|librar|clerk/.test(text)) return 'knowledge'
  if (/workflow|orchestrat|automation|event/.test(text)) return 'workflow'
  if (/operation|\bops\b|infra|inventory|payment/.test(text)) return 'ops'
  if (/sales|lead gen|business development|merchand/.test(text)) return 'sales'
  if (/market|content|social|brand|growth|copy|video|distribution/.test(text)) return 'growth'
  if (/security|compliance|protect/.test(text)) return 'security'
  return 'generalist'
}

/**
 * The avatar a new agent starts with: the role's own archetype, or, for a
 * free-text role, one of the archetypes for that kind of work picked by name.
 * @param role - role id or free role text.
 * @param name - the agent's name.
 * @returns an archetype id, or Sparky's own face for Sparky.
 */
export function defaultAvatar(role: string, name: string): AgentAvatar {
  if (name.trim() === 'Sparky' && (role === 'assistant' || role === '')) return SPARKY_AVATAR
  const fixed = ROLE_AVATAR[role]
  if (fixed !== undefined) return fixed
  const kind = inferAvatarRole(role.trim() === '' ? name : role)
  const candidates = kind === 'generalist' ? AVATAR_ARCHETYPES : AVATAR_ARCHETYPES.filter(item => item.roles.includes(kind))
  return candidates[hash(name.trim().toLowerCase()) % candidates.length]?.id ?? 1
}

/**
 * @param id - an archetype id.
 * @returns the archetype, or the first one for an unknown id.
 */
export function archetypeOf(id: number): AvatarArchetype {
  return AVATAR_ARCHETYPES.find(item => item.id === id) ?? (AVATAR_ARCHETYPES[0] as AvatarArchetype)
}
