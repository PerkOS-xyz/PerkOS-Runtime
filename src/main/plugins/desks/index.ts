/**
 * The `desks` plugin: the templates a project starts from. A desk is a file of data (see `src/shared/desks.ts`);
 * this plugin keeps the PerkOS catalogue, says what is in a folder the person chose, and makes a project
 * from a desk and the person's answers.
 *
 * Everything that can refuse is checked before anything is made, and what was made is taken back if a later
 * step fails, so a desk never leaves half a team behind. The team's permissions come from the person's answers
 * and the defaults for a new project.
 */
import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { Bot, Project, Task } from '../../../shared/contract'
import { DESK_FIRST_TASK_LIMITS, PORTABLE_FIRST_TASK_TOOLS_REQUIRED, SOCIAL_VIDEO_FOLDER_TOOLS_REQUIRED, type DeskFirstTask, firstTaskSeat, isPublishedSocialVideo, seatAcceptsProfile } from '../../../shared/desk-wizard'
import { modelName } from '../../../shared/model-choice'
import { ACCESS_LABEL, runtimeAccess, runtimeAccessNotice } from '../../../shared/setup'
import { hasUnseen } from '../../../shared/unseen'
import { field } from '../../core/json'
import { DESK_CONTEXT_PREFIX, OPERATIONS_FOLDER_REQUIRED, OPERATIONS_ROUTINE_DESK_ID, THEME_STUDIO_DESK_ID, THEME_STUDIO_FOLDER_TOOLS_REQUIRED, type Desk, type DeskActivationSummary, type DeskAnswers, type DeskCard, type DeskOrigin, type DeskPickerCatalogue, type DeskRelease, DeskError, type DeskLook, type ProjectSeat, answerFor, checkAnswers, deskCard } from '../../../shared/desks'
import { projectChatId } from '../../../shared/chats'
import { shortNodeName } from '../../../shared/projects-across-nodes'
import { sparkyOf } from '../../../shared/setup'
import { checkFolderPath } from '../../core/folder-path'
import { gitStatus } from '../../core/git'
import { isSafeCheck, readChecks } from '../../core/proof'
import { isSafeSetup, readSetup } from '../../core/worktree-setup'
import type {} from '../../core/bots'
import type {} from '../../core/chats'
import type {} from '../../core/nodes'
import type {} from '../../core/orgs'
import { DeskHandoffs } from './handoffs'
import type {} from '../../core/projects'
import type {} from '../../core/runtimes'
import type {} from '../../core/log'
import type {} from '../../core/db'
import { DeskCatalogue } from './catalogue'
import { DeskActivationMetrics } from './activation-metrics'
import { isDeskImport, PortableDesks } from './portable'
import { PluginActivations, type PluginExecutor } from '../tool-plugins/activation'
import { resolveDeskPlugins } from '../tool-plugins/resolver'
import { PluginReadiness, supportsUse } from '../tool-plugins/readiness'
import { SeatToolScope, commandAllowed, executeSeatCommand, pluginArgv } from '../tool-plugins/seat'
import type { BotRuntime } from '../../core/runtime'
import type { Command } from '../../../shared/plugin-api'
import type { PluginReviewAction, PluginReviews, VerifiedPluginPin } from '../../../shared/plugin-api'
import type { DeskProfileOption, DeskProfilePreview, DeskProfileSeat } from '../../../shared/desks'
import { runtimeAccess as profileRuntimeAccess } from '../../../shared/setup'
import { SUPPORT_TRIAGE_DESK_ID } from '../../../shared/support'

declare module '@deepseek-ai/cordis' {
  interface Context {
    desks: Desks
  }
}

/** What a person is told when an answer is theirs to give at the computer itself. */
export const AT_THE_COMPUTER = 'Choose review mode, allowed commands, who merges, merging after approval and what happens to stuck work in PerkOS Runtime on the computer itself.'

export type CreateDesk = { deskId: string; version?: number; release?: DeskRelease; orgId: string; answers: unknown; atTheWindow: boolean; firstTask?: unknown }
type DeskCreation = { project: Project; agents: Bot[]; firstTask?: Task }
type DeskPreparation = { desk: Desk; answers: DeskAnswers; folder: string | undefined; firstSeat: ReturnType<typeof firstTaskSeat> }

function readFirstTask(value: unknown): DeskFirstTask {
  const requestId = field(value, 'requestId')
  if (typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(requestId)) {
    throw new Error('Open the desk again to confirm a first task.')
  }
  const read = (key: keyof typeof DESK_FIRST_TASK_LIMITS, label: string) => {
    const text = field(value, key)
    if (typeof text !== 'string' || text.trim() === '' || text.length > DESK_FIRST_TASK_LIMITS[key] || hasUnseen(text)
      || (key === 'name' && /[\r\n]/.test(text))) throw new Error(`Enter a valid first task ${label}.`)
    return text.trim()
  }
  return { requestId, name: read('name', 'name'), prompt: read('prompt', 'objective'), acceptance: read('acceptance', 'acceptance criteria') }
}

export class Desks extends Service {
  private readonly creating = new Map<string, { fingerprint: string; result: Promise<DeskCreation> }>()
  static readonly inject = ['projects', 'bots', 'orgs', 'runtimes', 'nodes', 'db']

  readonly handoffs: DeskHandoffs | undefined
  private readonly fetcher: typeof fetch
  private readonly catalogue: DeskCatalogue
  private readonly portable = new PortableDesks()
  private readonly activations: PluginActivations
  private readonly metrics: DeskActivationMetrics
  private readonly plugins: PluginReadiness | undefined

  constructor(ctx: Context, config: { dataDir?: string; fetcher?: typeof fetch } = {}) {
    super(ctx, 'desks')
    this.fetcher = config.fetcher ?? fetch
    this.handoffs = config.dataDir === undefined ? undefined : new DeskHandoffs(ctx, config.dataDir)
    this.activations = new PluginActivations(ctx)
    this.metrics = new DeskActivationMetrics(ctx)
    ctx.effect(() => () => this.activations.dispose())
    const discard = () => this.activations.discardChanged()
    ctx.on('projects/changed', discard)
    ctx.on('bots/changed', discard)
    ctx.on('nodes/changed', discard)
    ctx.on('runtimes/changed', discard)
    ctx.on('projects/initialized', projectId => {
      const chats = this.ctx.get('chats')
      const sparky = sparkyOf(this.ctx.bots.list())
      if (chats === undefined || sparky === undefined) return
      const { name } = this.ctx.nodes.self()
      chats.postOnce(projectChatId(projectId), {
        id: `takeover-order-${projectId}`, botId: sparky.id, role: 'assistant', at: Date.now(),
        content: `${name} is first in the routing and merging takeover orders. Change them in Project settings, Routing.`,
      })
    })
    this.plugins = config.dataDir === undefined ? undefined : new PluginReadiness(config.dataDir, (dir, lock) => resolveDeskPlugins(dir, lock, this.fetcher))
    this.catalogue = new DeskCatalogue(config.dataDir, config.fetcher ?? fetch, (event, data) => {
      ctx.get('log')?.write(event === 'desks.read' ? 'info' : 'warn', event, { data })
    })
    ctx.effect(() => () => this.catalogue.dispose())
  }

  activationSummary(): DeskActivationSummary[] {
    return this.metrics.summary(this.ctx.orgs.active())
  }

  async pluginReviews(projectId: string, lock: string, action?: PluginReviewAction): Promise<PluginReviews> {
    const node = this.ctx.nodes.self()
    if (!this.plugins) throw new Error('Plugin detection is unavailable on this computer.')
    const reviews = await this.plugins.reviews(projectId, node, () => this.pluginProject(projectId, lock, node.id), action)
    if (action?.kind === 'decline') await this.activations.revoke(projectId, action.id)
    return reviews
  }

  requirePluginReady(projectId: string, lock: string, pin: VerifiedPluginPin & { id: string },
    seat: string, agentId: string, capability: string) {
    const node = this.ctx.nodes.self()
    if (!this.plugins) throw new Error('Plugin detection is unavailable on this computer.')
    return this.plugins.requireReady(projectId, node, () => this.pluginProject(projectId, lock, node.id), pin, seat, agentId, capability)
  }

  /** Runtime entry point for the seat's permission-aware shell executor. */
  activatePlugin(options: {
    projectId: string
    lock: string
    pin: VerifiedPluginPin & { id: string }
    seat: string
    agentId: string
    capability: string
    execute: PluginExecutor
    signal?: AbortSignal
    integrations?: Pick<Parameters<PluginActivations['activate']>[0], 'shell' | 'stage' | 'onStop' | 'cleanup'>
  }) {
    const { projectId, lock, pin, seat, agentId, capability, execute, signal } = options
    const plugins = this.plugins
    if (!plugins) throw new Error('Plugin detection is unavailable on this computer.')
    const node = this.ctx.nodes.self().id
    const configuration = JSON.stringify(this.pluginProject(projectId, lock, node))
    return this.activations.activate({
      key: JSON.stringify([projectId, node, pin.id, seat, agentId, capability]),
      ...options.integrations,
      projectId, pluginId: pin.id, execute, signal,
      current: () => {
        const project = this.ctx.projects.project(projectId)
        return this.ctx.nodes.self().id === node && project?.desk?.descriptor?.pluginsLock === lock &&
          JSON.stringify(this.pluginProject(projectId, lock, node)) === configuration
      },
      ready: () => this.requirePluginReady(projectId, lock, pin, seat, agentId, capability),
      invalidate: token => plugins.invalidate(token),
      executionFailed: token => plugins.executionFailed(token),
    })
  }

  async seatTools(projectId: string, seatId: string | undefined, agentId: string, runtime: BotRuntime,
    workspace: { folder: string; access: 'ask' | 'full' | 'read-only'; allow?: string[] } | undefined, signal: AbortSignal) {
    const project = this.ctx.projects.project(projectId)
    const node = this.ctx.nodes.self().id
    const desk = project?.desk?.descriptor
    const matching = (project?.team ?? []).filter(seat =>
      seat.agentId === agentId && seat.nodeId === node && (seatId === undefined || seat.seat === seatId))
    const requesting = matching.filter(seat => desk?.seats.some(each => each.id === seat.seat && each.uses?.length))
    if (!requesting.length) return
    if (matching.length !== 1) throw new Error('Assign this agent to one seat or select a task with an explicit seat.')
    const seat = requesting[0]!.seat
    const lock = desk?.pluginsLock
    if (lock === undefined || !this.plugins) throw new Error(`${seat} has no available desk plugin lock.`)
    if (!workspace) throw new Error(`${seat} needs a working folder to use its desk plugins.`)
    const { folder, access, allow = [] } = workspace
    if (access === 'full' && project?.access !== 'full') throw new Error('Project permissions changed. Start the task again.')
    const commands = runtime.seatPluginCommands === true || (runtime.route !== undefined && runtime.chatOnly !== true && access !== 'read-only')
    const configuration = this.pluginProject(projectId, lock, node)
    const assigned = configuration.seats.find(each => each.seat === seat)
    if (assigned?.runtime !== runtime.id) throw new Error(`${seat} requires its assigned runtime to use desk plugins.`)
    const native = runtime.seatPluginCommands === true && ['claude-code', 'codex'].includes(runtime.id)
    const providers = await this.plugins.seatProviders(configuration, seat, runtime.id, commands, native)
    const scope = new SeatToolScope(signal)
    const registered = new Set<string>()
    try {
      for (const { capability, release } of providers) {
        const allowed = (command: Command) => access === 'read-only'
          ? commandAllowed('claude-code', folder, 'ask', allow, command)
          : commandAllowed(runtime.id, folder, access, allow, command)
        const uses = release.manifest.use.filter(use => supportsUse(use, runtime.id, commands, native)
          && (use.kind === 'skills' || allowed(use.command)))
        if (!uses.length) throw new Error(`${seat} · ${capability}. The project’s command permissions block its integrations.`)
        if (registered.has(release.id)) {
          await this.requirePluginReady(projectId, lock, release, seat, agentId, capability)
          continue
        }
        const activation = await this.activatePlugin({
          projectId, lock, pin: release, seat, agentId, capability, signal: scope.signal,
          execute: (command, settings, signal) => executeSeatCommand(this.ctx, folder, access, command, settings, signal),
          integrations: {
            shell: (_id, command) => commands && allowed(command),
            stage: async ({ release: approved }, signal) => {
              for (const use of uses) {
                signal.throwIfAborted()
                if (use.kind === 'skills') {
                  for (const skill of use.files) await scope.stageSkill(approved.directory, skill)
                } else if (use.kind === 'mcp') {
                  const key = `perkos_${approved.id}_${use.id}`
                  if (Object.hasOwn(scope.servers, key)) throw new Error(`Duplicate plugin MCP server ${key}.`)
                  const argv = await pluginArgv(this.ctx, folder, access, use.command, approved.manifest.settings.env, signal)
                  scope.servers[key] = { argv, folder, ready: () => this.requirePluginReady(projectId, lock, approved, seat, agentId, capability).catch(error => { scope.cancel(); throw error }) }
                } else {
                  await pluginArgv(this.ctx, folder, access, use.command, approved.manifest.settings.env, signal)
                }
              }
            },
            onStop: () => scope.cancel(),
            cleanup: () => scope.clearSkills(),
          },
        })
        scope.cleanups.push(activation.dispose)
        for (const id of activation.commands) {
          const key = `perkos_${release.id}_${id}`
          scope.commands[key] = async signal => String(await activation.invoke(id, signal))
        }
        registered.add(release.id)
      }
      scope.signal.throwIfAborted()
      return scope
    } catch (error) {
      await scope.dispose()
      throw error
    }
  }

  private pluginProject(projectId: string, lock: string, nodeId: string) {
    if (this.ctx.nodes.self().id !== nodeId) throw new Error('The execution computer changed. Review the plugins again.')
    const project = this.ctx.projects.project(projectId)
    if (!project || project.desk?.descriptor?.pluginsLock !== lock) {
      throw new Error('This computer does not have this project’s pinned desk lock.')
    }
    const seats = (project.team ?? []).flatMap(seat => {
      if (seat.nodeId !== nodeId) return []
      const agent = this.ctx.bots.get(seat.agentId)
      return agent && (agent.orgId === undefined || agent.orgId === project.orgId)
        ? [{ seat: seat.seat, agentId: agent.id, agentName: agent.name, runtime: agent.runtime }] : []
    }).sort((left, right) => left.seat.localeCompare(right.seat))
    const desk = project.desk.descriptor
    const declared = desk.seats.some(seat => seat.uses !== undefined)
    return {
      lock, folder: project.folder, access: project.access, allow: project.allow,
      seats: seats.map(seat => {
        if (!declared) return seat
        const runtime = this.ctx.runtimes.get(seat.runtime)
        return { ...seat, uses: desk.seats.find(each => each.id === seat.seat)?.uses ?? [],
          native: runtime?.seatPluginCommands === true && ['claude-code', 'codex'].includes(runtime.id),
          commands: runtime?.seatPluginCommands === true || (runtime?.route !== undefined && runtime.chatOnly !== true) }
      }),
    }
  }

  private profileReuseScope(projectId: string) {
    const project = this.ctx.projects.project(projectId)
    const desk = project?.desk?.descriptor
    if (!project || !desk || !this.ctx.projects.projectMadeHere(projectId)) {
      throw new Error('Choose a desk project created on this computer.')
    }
    const nodeId = this.ctx.nodes.self().id
    const access = project.access ?? 'ask'
    const team = project.team ?? []
    const bots = this.ctx.bots.list()
    const sparky = sparkyOf(bots)
    const available = bots.filter(bot => {
      if (bot.orgId !== project.orgId || bot.id === sparky?.id || bot.runtime === 'session'
        || team.some(seat => seat.agentId === bot.id && seat.nodeId === nodeId)) return false
      const runtime = this.ctx.runtimes.get(bot.runtime)
      return runtime !== undefined && profileRuntimeAccess(runtime.id, runtime.accessLevels).includes(access)
    })
    const seats = desk.seats.filter(seat => !team.some(assignment => assignment.seat === seat.id))
      .map(seat => ({ seat, profiles: available.filter(bot => seatAcceptsProfile(seat, bot)) }))
    return { project, desk, nodeId, access, seats }
  }

  reusableProfiles(projectId: string): DeskProfileSeat[] {
    return this.profileReuseScope(projectId).seats.map(({ seat, profiles }) => ({
      id: seat.id, name: seat.name, profiles: profiles.map(profileOption),
    }))
  }

  profilePreview(projectId: string, seatId: string, agentId: string): DeskProfilePreview {
    const { project, desk, nodeId, access, seats } = this.profileReuseScope(projectId)
    const selection = seats.find(each => each.seat.id === seatId)
    const bot = selection?.profiles.find(each => each.id === agentId)
    if (!selection || !bot) throw new Error('This profile is unavailable for the selected seat.')
    const seat = selection.seat
    const assignment = { seat: seat.id, role: seat.role, agentId, agentName: bot.name, nodeId }
    const preview = {
      seat: assignment, profile: profileOption(bot), runtime: bot.runtime, model: bot.model || undefined,
      dailyTokens: bot.dailyTokens, access, workspaceConfigured: project.folder !== undefined, sanitizeKnowledge: project.sanitizeKnowledge === true,
      reviewSeat: seat.role.trim().toLowerCase() === 'reviewer', allowedCommands: project.allow?.length ?? 0,
      integrations: seat.uses ?? [],
    }
    const revision = createHash('sha256').update(JSON.stringify([
      project.id, project.orgId, desk.id, desk.version, project.folder, project.allow,
      desk.pluginsLock, preview,
    ])).digest('hex')
    return { ...preview, revision }
  }

  assignProfile(projectId: string, seatId: string, agentId: string, revision: string): ProjectSeat {
    const preview = this.profilePreview(projectId, seatId, agentId)
    if (revision !== preview.revision) throw new Error('The project permissions or agent profile changed. Preview access again.')
    this.ctx.projects.addTeamAgents(projectId, [preview.seat])
    return preview.seat
  }

  chosenDesk(id: string, version?: number, refreshRelease = true): Desk | Promise<Desk> {
    if (isDeskImport(id)) return this.portable.get(id)
    const desk = this.get(id, version)
    if (desk.repository && (typeof desk.release === 'string' || isPublishedSocialVideo(desk))) {
      return this.catalogue.openRelease(desk, desk.repository, refreshRelease)
    }
    return desk
  }

  importFile(path: string): Promise<string> {
    return this.portable.import(path)
  }

  updateFromFile(projectId: string, previewId: string, approvedVersion?: number) {
    return this.ctx.projects.deskUpdate(projectId, this.portable.get(previewId), approvedVersion)
  }

  picker(): Promise<DeskPickerCatalogue> {
    return this.catalogue.picker()
  }

  forProject(origin: DeskOrigin | undefined): Desk | undefined {
    return origin === undefined ? undefined : origin.descriptor ?? this.catalogue.version(origin.id, origin.version)
  }

  /** @returns every desk this computer has, as a list shows them. */
  list(): DeskCard[] {
    return this.catalogue.desks().map(deskCard)
  }

  /** @returns one desk, whole. */
  get(id: string, version?: number): Desk {
    const desk = version === undefined ? this.catalogue.desks().find(each => each.id === id) : this.catalogue.version(id, version)
    if (desk === undefined) throw new Error('This computer does not have that desk.')
    return desk
  }

  /**
   * Say what is in a folder, as it is now. Nothing is changed and nothing in it is run.
   * @param typed - the folder's path; a leading `~` stands for the home folder.
   */
  async look(typed: string): Promise<DeskLook> {
    const folder = checkFolderPath(typed)
    const status = await gitStatus(folder)
    // Silent: a file the repository got wrong is said when a task runs; here it only means nothing was found.
    const [setup, checks] = await Promise.all([readSetup(folder).catch(() => undefined), readChecks(folder).catch(() => [])])
    return {
      folder,
      name: basename(folder),
      repo: status.repo,
      ...(status.github === undefined ? {} : { github: status.github }),
      ...(status.branch === undefined ? {} : { branch: status.branch }),
      changed: status.files.length,
      ...(setup === undefined ? {} : { setup: { label: 'Setup', command: setup, runsInAskFirst: isSafeSetup(setup) } }),
      checks: checks.map(check => ({ label: check.label, command: check.command, runsInAskFirst: isSafeCheck(check.command) })),
    }
  }

  /**
   * Make a project from a desk and the person's answers.
   * @param input.atTheWindow - the person is at this computer's own window: only there are who merges, merging
   *   after approval and stuck work theirs to choose.
   * @returns the project, and the agents made for its seats.
   * @throws with a sentence when an answer is missing or cannot be taken; nothing is made then.
   */
  async create(input: CreateDesk, reviewedRevision?: string): Promise<DeskCreation> {
    if (input.firstTask === undefined) return this.createDesk(input)
    if (!input.atTheWindow) throw new Error('Confirm the first task in PerkOS Runtime on this computer.')
    const firstTask = readFirstTask(input.firstTask)
    const { requestId } = firstTask
    const fingerprint = createHash('sha256').update(JSON.stringify([
      input.orgId, input.deskId, input.version, input.release, input.answers, firstTask,
    ])).digest('hex')
    const changed = 'These answers changed. Retry with the original answers or open Projects.'
    const active = this.creating.get(requestId)
    if (active !== undefined) {
      if (active.fingerprint !== fingerprint) throw new Error(changed)
      return active.result
    }
    const saved = this.ctx.db.database.prepare(
      'SELECT fingerprint, project_id, task_id, agent_ids FROM desk_first_task_requests WHERE id = ?',
    ).get(requestId)
    if (saved !== undefined) {
      if (saved.fingerprint !== fingerprint) throw new Error(changed)
      if (typeof saved.project_id !== 'string' || typeof saved.task_id !== 'string' || typeof saved.agent_ids !== 'string') {
        throw new Error('Setup was interrupted. Check Projects before creating another desk.')
      }
      const project = this.ctx.projects.project(saved.project_id)
      const task = this.ctx.projects.task(saved.task_id, saved.project_id)
      if (project?.orgId !== input.orgId || task === undefined) throw new Error('The first task or its project is no longer available.')
      const made = JSON.parse(saved.agent_ids) as string[]
      const agents = this.ctx.bots.list().filter(agent => made.includes(agent.id))
      return { project, agents, firstTask: task }
    }
    const result = this.createDesk(input, { firstTask, fingerprint }, reviewedRevision)
    this.creating.set(requestId, { fingerprint, result })
    try { return await result }
    finally { this.creating.delete(requestId) }
  }

  async reviewFirstTask(input: CreateDesk) {
    if (!input.atTheWindow) throw new Error('Review the first task in PerkOS Runtime on this computer.')
    const firstTask = readFirstTask(input.firstTask)
    return this.firstTaskReview(input, firstTask, await this.prepareDesk(input, firstTask))
  }

  private async prepareDesk(input: CreateDesk, firstTask?: DeskFirstTask): Promise<DeskPreparation> {
    if (isDeskImport(input.deskId) && !input.atTheWindow) throw new Error('Open the Desk file in PerkOS on this computer.')
    const desk = await this.chosenDesk(input.deskId, undefined, false)
    const release = typeof desk.release === 'object' ? desk.release : undefined
    if ((input.version !== undefined && desk.version !== input.version) ||
      (input.release !== undefined && (input.release.tag !== release?.tag || input.release.commit !== release?.commit))) {
      throw new Error('This desk has changed. Open the desk again to start a project.')
    }
    let answers: DeskAnswers
    try {
      answers = checkAnswers(desk, input.answers)
    } catch (error) {
      throw error instanceof DeskError ? new Error(error.message) : error
    }
    if (release && desk.pluginsLock && this.plugins) await this.plugins.resolveLock(desk.pluginsLock)
    if (!this.ctx.orgs.has(input.orgId)) throw new Error('That business no longer exists.')
    const power = answers.power
    const supportTriage = desk.id === SUPPORT_TRIAGE_DESK_ID
    const operationsSetup = firstTask !== undefined && desk.id === OPERATIONS_ROUTINE_DESK_ID
    const firstSeat = firstTask === undefined ? undefined : firstTaskSeat(desk, input.deskId)
    const portableSetup = firstSeat !== undefined && firstTaskSeat(desk) === undefined
    const socialVideoSetup = firstTask !== undefined && isPublishedSocialVideo(desk, input.deskId)
    if (socialVideoSetup && (input.version === undefined || input.release === undefined)) {
      throw new Error('Open the published Social Video Desk again to confirm its first task.')
    }
    if (portableSetup || socialVideoSetup) power['project.review'] ??= 'person'
    if (operationsSetup && power['project.review'] === 'reviewer') throw new Error('Review the first Operations task yourself.')
    if (desk.columns) {
      if (!input.atTheWindow) throw new Error('Create custom boards in PerkOS Runtime on this computer.')
      if (power['project.review'] === 'person' || power['project.mergeAfterApproval'] === true) {
        throw new Error('Custom boards require an assigned reviewer and a person to accept each merge.')
      }
    }
    if (!input.atTheWindow && (power['project.merger'] != null || power['project.mergeAfterApproval'] === true
      || power['project.selfRepair'] === false || power['project.review'] === 'person' || power['project.allow']?.length)) {
      throw new Error(AT_THE_COMPUTER)
    }

    // Everything that can refuse, before anything is made.
    const typed = answerFor(desk, answers, 'project.folder')
    const folder = typed === undefined ? undefined : checkFolderPath(typed)
    if ((supportTriage || operationsSetup) && folder !== undefined && (await gitStatus(folder)).repo) {
      throw new Error(operationsSetup ? OPERATIONS_FOLDER_REQUIRED : 'Choose a support folder outside a Git repository.')
    }
    const bots = this.ctx.bots.list()
    const coordinator = operationsSetup ? sparkyOf(bots)?.id : undefined
    for (const seat of desk.seats) {
      const answer = answers.seats[seat.id]
      if (answer === undefined) continue
      if ('agentId' in answer) {
        const bot = bots.find(each => each.id === answer.agentId)
        if (bot === undefined) throw new Error(`${seat.name}: that agent no longer exists.`)
        if (operationsSetup && (bot.id === coordinator || !seatAcceptsProfile(seat, bot))) {
          throw new Error(`${seat.name}: choose an agent that can build tasks in this seat.`)
        }
        // An agent of no business works anywhere; one of another business does not work here.
        if (bot.orgId !== undefined && bot.orgId !== input.orgId) throw new Error(`${bot.name} works for another business.`)
      } else if (this.ctx.runtimes.get(answer.create.runtime) === undefined) {
        throw new Error(`${seat.name}: this computer has nothing called "${answer.create.runtime}" for an agent to run on.`)
      }
    }

    if (firstTask !== undefined) {
      const choice = firstSeat === undefined ? undefined : answers.seats[firstSeat.id]
      const existing = choice !== undefined && 'agentId' in choice ? this.ctx.bots.get(choice.agentId) : undefined
      const agent = choice !== undefined && 'create' in choice ? choice.create : existing
      const theme = desk.id === THEME_STUDIO_DESK_ID
      const folderTools = socialVideoSetup ? SOCIAL_VIDEO_FOLDER_TOOLS_REQUIRED
        : portableSetup ? PORTABLE_FIRST_TASK_TOOLS_REQUIRED : theme ? THEME_STUDIO_FOLDER_TOOLS_REQUIRED : undefined
      const role = existing?.role.trim().toLowerCase()
      if (!agent || !firstSeat || role === 'reviewer'
        || (folderTools !== undefined && existing !== undefined && (role !== 'builder' || existing.id === sparkyOf(bots)?.id))) {
        throw new Error('Choose a builder in the team step before confirming a first task.')
      }
      if (folder === undefined) throw new Error('Choose the working folder before confirming a first task.')
      const runtime = this.ctx.runtimes.get(agent.runtime)
      const notice = runtimeAccessNotice(agent.runtime, runtimeAccess(agent.runtime, runtime?.accessLevels), power['project.access'] ?? 'ask')
      if (notice !== undefined) throw new Error(notice)
      if (folderTools !== undefined && (runtime === undefined || (!runtime.worksInFolders && !this.ctx.get('engine')?.serves(runtime)))) {
        throw new Error(folderTools)
      }
    }

    return { desk, answers, folder, firstSeat }
  }

  private async firstTaskReview(input: CreateDesk, firstTask: DeskFirstTask, { desk, answers, folder }: DeskPreparation) {
    if (folder === undefined) throw new Error('Choose the working folder before confirming a first task.')
    const look = await this.look(folder)
    const org = this.ctx.orgs.list().find(item => item.id === input.orgId)
    if (org === undefined) throw new Error('That business no longer exists.')
    const self = this.ctx.nodes.self()
    const runtime = this.ctx.runtimes.known()
    const power = answers.power
    const seatRows = desk.seats.flatMap(seat => {
      const choice = answers.seats[seat.id]
      if (choice === undefined) return []
      const existing = 'agentId' in choice ? this.ctx.bots.get(choice.agentId) : undefined
      const agent = 'create' in choice ? choice.create : existing
      if (agent === undefined) throw new Error(`${seat.name}: that agent no longer exists.`)
      const status = runtime.find(item => item.id === agent.runtime)
      return [{
        label: `${seat.name} · ${agent.name}`,
        details: [
          modelName(status, agent.runtime, agent.model ?? ''),
          ...(seat.uses?.length ? ['Required capabilities: ' + seat.uses.join(', ')] : []),
          ...('create' in choice && choice.create.instructions ? [choice.create.instructions] : []),
          ...(agent.dailyTokens ? [`${agent.dailyTokens.toLocaleString('en-US')} tokens a day`] : []),
        ],
        agent: [existing?.id, existing?.orgId, existing?.role, existing?.instructions, agent.runtime, status?.accessLevels, status?.tools],
      }]
    })
    const rows = [
      { label: `${answerFor(desk, answers, 'project.name') ?? desk.name} · ${org.name}`, details: [
        `${desk.name} v${desk.version}`, `Working folder: ${folder}`, `Computer: ${self.name}`,
        ...(look.repo ? [look.github ? 'GitHub: ' + look.github : 'Local Git repository'] : ['Folder without Git']),
        ...(look.branch ? ['Branch: ' + look.branch] : []),
        ...desk.steps.flatMap(step => step.questions.flatMap(question =>
          (question.kind === 'text' || question.kind === 'long-text') && answers.values[question.id]
            ? [`${question.label}: ${answers.values[question.id]}`] : [])),
      ] },
      { label: 'First task · ' + firstTask.name, details: [firstTask.prompt, 'Acceptance criteria: ' + firstTask.acceptance, 'Waits in Backlog until you start it.'] },
      ...seatRows.map(({ label, details }) => ({ label, details })),
      { label: 'What the team may do', details: [
        `Access: ${ACCESS_LABEL[power['project.access'] ?? 'ask']}`,
        ...(power['project.allow']?.length ? ['Allowed commands: ' + power['project.allow'].join(', ')] : []),
        desk.id === SUPPORT_TRIAGE_DESK_ID || desk.id === OPERATIONS_ROUTINE_DESK_ID || power['project.review'] === 'person'
          ? 'Review: You' : 'Review: A reviewer agent',
        ...(look.repo ? [
          power['project.merger'] ? `Merge seat: ${power['project.merger'].seat}` : 'Merge: You, on GitHub',
          power['project.mergeAfterApproval'] ? 'After approval: Merge automatically' : 'After approval: Ask first',
        ] : ['After acceptance: Close the task in this Desk']),
        power['project.selfRepair'] === false ? 'Stuck work: Ask first' : 'Stuck work: Sparky moves it',
        desk.id === SUPPORT_TRIAGE_DESK_ID || power['project.autoRun'] === false ? 'Board: Start tasks manually'
          : power['project.autoRun'] ? 'Board: Start eligible tasks automatically' : 'Board: Start automatically if a builder is eligible',
        ...[look.setup, ...look.checks].flatMap(command => command
          ? [`${command.label}: ${command.command}${power['project.access'] !== 'full' && !command.runsInAskFirst ? ' (requires Full access)' : ''}`] : []),
      ] },
    ]
    const revision = createHash('sha256').update(JSON.stringify([input.orgId, self.id, desk, answers, rows, seatRows.map(row => row.agent)])).digest('hex')
    return { rows, revision }
  }

  private async createDesk(input: CreateDesk, setup?: { firstTask: DeskFirstTask; fingerprint: string }, reviewedRevision?: string): Promise<DeskCreation> {
    const prepared = await this.prepareDesk(input, setup?.firstTask)
    const { desk, answers, folder, firstSeat } = prepared
    if (reviewedRevision !== undefined) {
      if (!setup || (await this.firstTaskReview(input, setup.firstTask, prepared)).revision !== reviewedRevision) {
        throw new Error('The desk setup changed. Open the desk to review it again.')
      }
    }
    const power = answers.power
    const supportTriage = desk.id === SUPPORT_TRIAGE_DESK_ID
    const self = this.ctx.nodes.self()
    const made: Bot[] = []
    const goal = [answerFor(desk, answers, 'project.goal'), ...desk.steps.flatMap(step => step.questions.flatMap(question =>
      (question.kind === 'text' || question.kind === 'long-text') && question.fills.startsWith(DESK_CONTEXT_PREFIX) && answers.values[question.id]
        ? [`${question.label}: ${answers.values[question.id]}`] : []))].filter(Boolean).join('\n')
    const projectDraft = { orgId: input.orgId, name: answerFor(desk, answers, 'project.name') ?? desk.name, goal }
    const before = setup === undefined ? undefined : new Set(this.ctx.projects.list().map(each => each.id))
    if (setup !== undefined) this.ctx.db.database.prepare('INSERT INTO desk_first_task_requests (id, fingerprint) VALUES (?, ?)')
      .run(setup.firstTask.requestId, setup.fingerprint)
    let project: Project
    try {
      project = this.ctx.projects.create(projectDraft, desk.columns !== undefined)
    } catch (error) {
      // Project creation publishes its local record before writing shared state.
      // Allow retry only if there is no new project to finish or inspect.
      if (setup !== undefined && before !== undefined && this.ctx.projects.list().every(each => before.has(each.id))) {
        this.ctx.db.database.prepare('DELETE FROM desk_first_task_requests WHERE id = ?').run(setup.firstTask.requestId)
      }
      throw error
    }
    try {
      if (desk.theme !== undefined) this.ctx.projects.update(project.id, { theme: desk.theme })
      if (folder !== undefined) this.ctx.projects.setFolder(project.id, folder)
      const team: ProjectSeat[] = []
      for (const seat of desk.seats) {
        const answer = answers.seats[seat.id]
        if (answer === undefined) continue
        let bot: Bot | undefined
        if ('agentId' in answer) bot = this.ctx.bots.list().find(each => each.id === answer.agentId)
        else {
          bot = this.ctx.bots.create({ name: answer.create.name, role: seat.role, orgId: input.orgId, runtime: answer.create.runtime, model: answer.create.model ?? '', instructions: answer.create.instructions ?? '', ...(answer.create.dailyTokens === undefined ? {} : { dailyTokens: answer.create.dailyTokens }) })
          made.push(bot)
        }
        if (bot !== undefined) team.push({ seat: seat.id, role: seat.role, agentId: bot.id, agentName: bot.name, nodeId: self.id })
      }
      if (power['project.access'] === 'full') this.ctx.projects.setAccess(project.id, 'full')
      if (power['project.allow'] !== undefined && power['project.allow'].length > 0) this.ctx.projects.setAllowed(project.id, power['project.allow'])
      if (supportTriage || (setup !== undefined && desk.id === OPERATIONS_ROUTINE_DESK_ID)) this.ctx.projects.setReview(project.id, 'person')
      else if (input.atTheWindow && power['project.review'] !== undefined) this.ctx.projects.setReview(project.id, power['project.review'])
      const merger = power['project.merger']
      if (merger !== undefined && merger !== null) {
        const seat = team.find(each => each.seat === merger.seat)
        if (seat !== undefined) this.ctx.projects.setMerger(project.id, { nodeId: self.id, agentId: seat.agentId, name: `${seat.agentName} on ${shortNodeName(self.name)}` })
      }
      if (power['project.mergeAfterApproval'] === true) this.ctx.projects.setMergeAfterApproval(project.id, true)
      if (power['project.selfRepair'] === false) this.ctx.projects.setSelfRepair(project.id, false)
      this.ctx.projects.setDesk(project.id, { id: desk.id, version: desk.version, name: desk.name, descriptor: desk }, team)
      // Last: a board that runs on its own starts as soon as it has work.
      const ready = this.ctx.projects.initializeTaskRouting(project.id, supportTriage ? false : power['project.autoRun'], input.atTheWindow)
      if (setup === undefined) return { project: ready, agents: made }
      const builder = team.find(each => each.seat === firstSeat?.id)
      if (builder === undefined) throw new Error('The first task’s builder is no longer available.')
      const { requestId, name, prompt, acceptance } = setup.firstTask
      return this.ctx.db.transaction(() => {
        const firstTask = this.ctx.projects.createTask({
          projectId: project.id, name, prompt, acceptance, agentId: builder.agentId, ownerNode: self.id, holdForStart: true,
        }, { kind: 'person' })
        this.ctx.db.database.prepare(`
          UPDATE desk_first_task_requests SET project_id = ?, task_id = ?, agent_ids = ?, org_id = ?, desk_id = ?, desk_version = ?
          WHERE id = ?
        `).run(project.id, firstTask.id, JSON.stringify(made.map(agent => agent.id)), project.orgId, desk.id, desk.version, requestId)
        return { project: ready, agents: made, firstTask }
      })
    } catch (error) {
      // Nothing is left half made: the project and the agents made for it go.
      for (const bot of made) this.ctx.bots.remove(bot.id)
      this.ctx.projects.remove(project.id)
      if (setup !== undefined) this.ctx.db.database.prepare('DELETE FROM desk_first_task_requests WHERE id = ?').run(setup.firstTask.requestId)
      throw error
    }
  }
}

function profileOption(bot: Bot): DeskProfileOption {
  return { id: bot.id, name: bot.name, version: bot.profileVersion }
}
