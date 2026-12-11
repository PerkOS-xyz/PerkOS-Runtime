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
import type { Bot, Project } from '../../../shared/contract'
import { DESK_CONTEXT_PREFIX, type Desk, type DeskAnswers, type DeskCard, type DeskOrigin, type DeskPickerCatalogue, type DeskRelease, DeskError, type DeskLook, type ProjectSeat, answerFor, checkAnswers, deskCard } from '../../../shared/desks'
import { projectChatId } from '../../../shared/chats'
import { shortNodeName } from '../../../shared/projects-across-nodes'
import { seatAcceptsProfile } from '../../../shared/desk-wizard'
import { sparkyOf } from '../../../shared/setup'
import { checkFolderPath } from '../../core/folder-path'
import { gitStatus } from '../../core/git'
import { isSafeCheck, readChecks } from '../../core/proof'
import { isSafeSetup, readSetup } from '../../core/worktree-setup'
import type {} from '../../core/bots'
import type {} from '../../core/chats'
import type {} from '../../core/nodes'
import type {} from '../../core/orgs'
import type {} from '../../core/projects'
import type {} from '../../core/runtimes'
import type {} from '../../core/log'
import { DeskCatalogue } from './catalogue'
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

export class Desks extends Service {
  static readonly inject = ['projects', 'bots', 'orgs', 'runtimes', 'nodes']

  private readonly fetcher: typeof fetch
  private readonly catalogue: DeskCatalogue
  private readonly activations: PluginActivations
  private readonly plugins: PluginReadiness | undefined

  constructor(ctx: Context, config: { dataDir?: string; fetcher?: typeof fetch } = {}) {
    super(ctx, 'desks')
    this.fetcher = config.fetcher ?? fetch
    this.activations = new PluginActivations(ctx)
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
    const desk = this.get(id, version)
    return desk.repository && typeof desk.release === 'string' ? this.catalogue.openRelease(desk, desk.repository, refreshRelease) : desk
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
  async create(input: { deskId: string; version?: number; release?: DeskRelease; orgId: string; answers: unknown; atTheWindow: boolean }): Promise<{ project: Project; agents: Bot[] }> {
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
    if (supportTriage && folder !== undefined && (await gitStatus(folder)).repo) {
      throw new Error('Choose a support folder outside a Git repository.')
    }
    for (const seat of desk.seats) {
      const answer = answers.seats[seat.id]
      if (answer === undefined) continue
      if ('agentId' in answer) {
        const bot = this.ctx.bots.list().find(each => each.id === answer.agentId)
        if (bot === undefined) throw new Error(`${seat.name}: that agent no longer exists.`)
        // An agent of no business works anywhere; one of another business does not work here.
        if (bot.orgId !== undefined && bot.orgId !== input.orgId) throw new Error(`${bot.name} works for another business.`)
      } else if (this.ctx.runtimes.get(answer.create.runtime) === undefined) {
        throw new Error(`${seat.name}: this computer has nothing called "${answer.create.runtime}" for an agent to run on.`)
      }
    }

    const self = this.ctx.nodes.self()
    const made: Bot[] = []
    const goal = [answerFor(desk, answers, 'project.goal'), ...desk.steps.flatMap(step => step.questions.flatMap(question =>
      (question.kind === 'text' || question.kind === 'long-text') && question.fills.startsWith(DESK_CONTEXT_PREFIX) && answers.values[question.id]
        ? [`${question.label}: ${answers.values[question.id]}`] : []))].filter(Boolean).join('\n')
    const project = this.ctx.projects.create({ orgId: input.orgId, name: answerFor(desk, answers, 'project.name') ?? desk.name, goal }, desk.columns !== undefined)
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
      if (supportTriage) this.ctx.projects.setReview(project.id, 'person')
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
      return { project: this.ctx.projects.initializeTaskRouting(project.id, supportTriage ? false : power['project.autoRun'], input.atTheWindow), agents: made }
    } catch (error) {
      // Nothing is left half made: the project and the agents made for it go.
      for (const bot of made) this.ctx.bots.remove(bot.id)
      this.ctx.projects.remove(project.id)
      throw error
    }
  }
}

function profileOption(bot: Bot): DeskProfileOption {
  return { id: bot.id, name: bot.name, version: bot.profileVersion }
}
