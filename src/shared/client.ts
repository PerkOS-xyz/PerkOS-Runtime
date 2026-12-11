import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CHECKS } from './review-criterion-evidence'
import { COMMENT_ON_REVIEW } from './review-comments'
import { SEND_BACK_REVIEW_ANCHOR } from './review-feedback'
import { FOLDER_DELIVERY_FILE, LINK_FOLDER_CRITERION_EVIDENCE } from './folder-delivery'
import { APPROVE_FOLDER_DELIVERY } from './review'
/**
 * The client half of the contract: `window.perkos` built from one generic
 * call and one event subscription, so the window's IPC and other devices'
 * WebSocket share the same method names.
 */
import type { CoreEvent, PerkosApi } from './contract'
import { parseDownloadedDesk } from './desks'

/** Calls a core method by name. */
export type Call = <T>(name: string, ...args: unknown[]) => Promise<T>

/** The reads used by a linked computer's Knowledge view. */
export function linkedKnowledge(api: PerkosApi, nodeId: string): Pick<PerkosApi['knowledge'], 'scopes' | 'notes' | 'read' | 'overview'> {
  return {
    scopes: () => api.nodes.call(nodeId, 'knowledge.scopes', [true]),
    notes: scopeId => api.nodes.call(nodeId, 'knowledge.notes', [scopeId, true]),
    read: (scopeId, noteId) => api.nodes.call(nodeId, 'knowledge.read', [scopeId, noteId, true]),
    overview: scopeId => api.nodes.call(nodeId, 'knowledge.overview', [scopeId]),
  }
}

/**
 * @param call - sends a call to the core.
 * @param onEvent - subscribes to core events; returns the unsubscribe.
 * @returns the API the window uses.
 */
export function buildApi(call: Call, onEvent: (listener: (event: CoreEvent) => void) => () => void): PerkosApi {
  return {
    support: {
      submit: draft => call('support.submitWithSession', draft),
      mine: () => call('support.mineWithSession'),
    },
    inbox: {
      proposals: () => call('inbox.proposals'),
      pullRequestState: url => call('inbox.pullRequestState', url),
    },
    reports: {
      digest: (projectId, sinceMs) => call('reports.digest', projectId, sinceMs),
      dailyHour: () => call('reports.dailyHour'),
      setDailyHour: hour => call('reports.setDailyHour', hour),
    },
    windows: { open: projectId => call('windows.open', projectId) },
    notices: {
      test: () => {
        console.info('[notice] Sending test notice')
        return call('notices.test')
      },
      prefs: () => call('notices.prefs'),
      setPrefs: patch => call('notices.setPrefs', patch),
    },
    bots: {
      list: () => call('bots.list'),
      create: draft => call('bots.create', draft),
      update: (id, patch) => call('bots.update', id, patch),
      checkAccess: (id, projectId) => call('bots.checkAccess', id, projectId),
      remove: id => call('bots.remove', id),
    },
    runtimes: {
      list: () => call('runtimes.list'),
      act: (runtimeId, actionId) => call('runtimes.act', runtimeId, actionId),
      refresh: () => call('runtimes.refresh'),
      trustedRoutes: () => call('runtimes.trustedRoutes'),
      setTrustedRoute: (route, trusted) => call('runtimes.setTrustedRoute', route, trusted),
    },
    orgs: {
      list: () => call('orgs.list'),
      create: name => call('orgs.create', name),
      rename: (id, name) => call('orgs.rename', id, name),
      setActive: id => call('orgs.setActive', id),
    },
    desks: {
      list: () => call('desks.list'),
      picker: () => call('desks.picker'),
      reusableProfiles: id => call('desks.reusableProfiles', id),
      profilePreview: (id, seat, agent) => call('desks.profilePreview', id, seat, agent),
      assignProfile: (id, seat, agent, revision) => call('desks.assignProfile', id, seat, agent, revision),
      pluginReviews: (id, lock, action) => action === undefined
        ? call('desks.pluginReviews', id, lock)
        : call('desks.pluginReviews', id, lock, action),
      get: async (id, version) => parseDownloadedDesk(JSON.stringify(await call('desks.get', ...(version === undefined ? [id] : [id, version])))),
      importFile: () => call('desks.importFile'),
      updateFromFile: (project, preview, approved) => approved === undefined
        ? call('desks.updateFromFile', project, preview)
        : call('desks.updateFromFile', project, preview, approved),
      pickFolder: () => call('desks.pickFolder'),
      look: path => call('desks.look', path),
      create: input => call('desks.create', input),
      activationSummary: () => call('desks.activationSummary'),
    },
    listeners: {
      list: projectId => call('listeners.list', projectId),
      save: (projectId, draft) => call('listeners.save', projectId, draft),
      pause: (projectId, id, paused) => call('listeners.pause', projectId, id, paused),
      test: (projectId, id, sample) => call('listeners.test', projectId, id, sample),
      log: (projectId, id) => call('listeners.log', projectId, id),
      remove: (projectId, id) => call('listeners.remove', projectId, id),
      endpoint: (projectId, id) => call('listeners.endpoint', projectId, id),
      rotateKey: (projectId, id) => call('listeners.rotateKey', projectId, id),
    },
    routines: {
      list: projectId => call('routines.list', projectId),
      save: (projectId, routine) => call('routines.save', projectId, routine),
      remove: (projectId, routineId) => call('routines.remove', projectId, routineId),
    },
    kernelExecution: {
      view: id => call('kernelExecution.view', id),
      start: (id, taskId, revision) => call('kernelExecution.start', id, taskId, revision),
      follow: (id, runId, replay) => call('kernelExecution.follow', id, runId, replay),
      previewCloudTransfer: id => call('kernelExecution.previewCloudTransfer', id),
      confirmCloudTransferPreview: (id, revision) => call('kernelExecution.confirmCloudTransferPreview', id, revision),
      reserveCloudTransfer: (id, revision) => call('kernelExecution.reserveCloudTransfer', id, revision),
      cancelCloudTransferApproval: (id, revision) => call('kernelExecution.cancelCloudTransferApproval', id, revision),
    },
    projects: {
      exportAudit: id => call('projects.exportAudit', id),
      exportDesk: id => call('projects.exportDesk', id),
      previewDeskExport: (id, options) => call('projects.previewDeskExport', id, options),
      saveDeskExport: (id, options, sha256) => call('projects.saveDeskExport', id, options, sha256),
      list: () => call('projects.list'),
      create: draft => call('projects.create', draft),
      update: (id, patch) => call('projects.update', id, patch),
      decideCleanup: (id, offer, decision) => call('projects.decideCleanup', id, offer, decision),
      remove: id => call('projects.remove', id),
      plan: id => call('projects.plan', id),
      overview: () => call('projects.overview'),
      adopt: shared => call('projects.adopt', shared),
      shareRepository: (id, revision) => call('projects.shareRepository', id, revision),
      folderReadiness: id => call('projects.folderReadiness', id),
      folderPreview: (id, destination) => call('projects.folderPreview', id, ...(destination === undefined ? [] : [destination])),
      folderStart: (id, consent) => call('projects.folderStart', id, consent),
      folderJob: id => call('projects.folderJob', id),
      folderCancel: (id, jobId) => call('projects.folderCancel', id, jobId),
      pickFolder: (id, preview) => preview === true ? call('projects.pickFolder', id, true) : call('projects.pickFolder', id),
      setFolderPath: (id, path, picked) => picked === true ? call('projects.setFolderPath', id, path, true) : call('projects.setFolderPath', id, path),
      clearFolder: id => call('projects.clearFolder', id),
      setAccess: (id, access) => call('projects.setAccess', id, access),
      closeCycle: (id, cycleId) => call('projects.closeCycle', id, cycleId),
      setRebalanceWaiting: (id, on) => call('projects.setRebalanceWaiting', id, on),
      setAutoRun: (id, on) => call('projects.setAutoRun', id, on),
      setMergePolicy: (id, paths, maxLines, maxDiff, checkMinutes) => checkMinutes !== undefined
        ? call('projects.setMergePolicy', id, paths, maxLines, maxDiff, checkMinutes)
        : maxDiff === undefined
          ? call('projects.setMergePolicy', id, paths, maxLines)
          : call('projects.setMergePolicy', id, paths, maxLines, maxDiff),
      setMergeAfterApproval: (id, on) => call('projects.setMergeAfterApproval', id, on),
      setSelfRepair: (id, on) => call('projects.setSelfRepair', id, on),
      setLearnAlone: (id, on) => call('projects.setLearnAlone', id, on),
      setReviewLimit: (id, limit) => call('projects.setReviewLimit', id, limit),
      setReviewRoundLimit: (id, limit) => call('projects.setReviewRoundLimit', id, limit),
      setMerger: (id, merger) => call('projects.setMerger', id, merger),
      setRouter: (id, router) => call('projects.setRouter', id, router),
      setReview: (id, review) => call('projects.setReview', id, review),
      setAllowed: (id, commands) => call('projects.setAllowed', id, commands),
      decideAllowed: (id, commands, approved) => call('projects.decideAllowed', id, commands, approved),
      removeAllowed: (id, commands) => call('projects.removeAllowed', id, commands),
      git: {
        status: id => call('projects.git.status', id),
        diff: (id, path) => call('projects.git.diff', id, path),
        branch: (id, name) => call('projects.git.branch', id, name),
        commit: (id, message, paths) => paths === undefined
          ? call('projects.git.commit', id, message)
          : call('projects.git.commit', id, message, paths),
        push: id => call('projects.git.push', id),
        pull: id => call('projects.git.pull', id),
        pullRequest: id => call('projects.git.pullRequest', id),
        openPullRequest: (id, title, body) => call('projects.git.openPullRequest', id, title, body),
      },
      chat: {
        history: (id, botId) => call('projects.chat.history', id, botId),
        send: (id, text, botId) => call('projects.chat.send', id, text, botId),
        stop: (id, botId) => call('projects.chat.stop', id, botId),
        clear: (id, botId) => call('projects.chat.clear', id, botId),
      },
      sparky: {
        history: id => call('projects.sparky.history', id),
        send: (id, text, proposalId) => call('projects.sparky.send', id, text, ...(proposalId === undefined ? [] : [proposalId])),
        status: id => call('projects.sparky.status', id),
        decisions: id => call('projects.sparky.decisions', id),
        workload: id => call('projects.sparky.workload', id),
        decideProposal: (id, proposalId, accept, via) => call('projects.sparky.decideProposal', id, proposalId, accept, via),
        did: (id, action, taskIds, failed, note) => call('projects.sparky.did', id, action, taskIds, failed, note),
        read: id => call('projects.sparky.read', id),
        unread: () => call('projects.sparky.unread'),
        stop: id => call('projects.sparky.stop', id),
        clear: id => call('projects.sparky.clear', id),
      },
      folder: (id, path) => call('projects.folder', id, path),
      file: (id, path) => call('projects.file', id, path),
    },
    plans: {
      get: projectId => call('plans.get', projectId),
      draft: (projectId, brief) => call('plans.draft', projectId, brief),
      update: (projectId, planId, tasks) => call('plans.update', projectId, planId, tasks),
      approve: (projectId, planId, autoRun) => call('plans.approve', projectId, planId, autoRun),
      discard: (projectId, planId) => call('plans.discard', projectId, planId),
    },
    brakes: {
      get: () => call('brakes.get'),
      stop: () => call('brakes.stop'),
      resume: () => call('brakes.resume'),
    },
    coordination: {
      get: projectId => call('coordination.get', projectId),
      done: (projectId, messageId) => call('coordination.done', projectId, messageId),
      act: (projectId, messageId) => call('coordination.act', projectId, messageId),
    },
    work: {
      next: () => call('work.next'),
      handIn: summary => call('work.handIn', summary),
      release: reason => call('work.release', reason),
    },
    proof: { image: (taskId, id) => call('proof.image', taskId, id) },
    media: { settings: () => call('media.settings'), save: settings => call('media.save', settings) },
    tasks: {
      knowledgeEvidence: (projectId, taskId) => call('tasks.knowledgeEvidence', projectId, taskId),
      buildWaits: projectId => call('tasks.buildWaits', projectId),
      moveWaitingBuild: (taskId, ownerNode, agentId) => call('tasks.moveWaitingBuild', taskId, ownerNode, agentId),
      list: projectId => call('tasks.list', projectId),
      snapshot: projectId => call('tasks.snapshot', projectId),
      create: (draft, requestId) => requestId === undefined ? call('tasks.create', draft) : call('tasks.createOnce', draft, requestId),
      confirmSplit: (id, attemptId, revision) => call('tasks.confirmSplit', id, attemptId, revision),
      update: (id, patch) => call('tasks.update', id, patch),
      remove: (id, freeWaiters) => freeWaiters === undefined ? call('tasks.remove', id) : call('tasks.remove', id, freeWaiters),
      work: () => call('tasks.work'),
      start: id => call('tasks.start', id),
      stop: id => call('tasks.stop', id),
      mergeDecision: (id, requestId, accept) => call('tasks.mergeDecision', id, requestId, accept),
      approveFolderDelivery: (id, revision) => call(APPROVE_FOLDER_DELIVERY, id, revision),
      approve: (id, supportRevision) => supportRevision === undefined ? call('tasks.approve', id) : call('tasks.approve', id, supportRevision),
      diff: id => call('tasks.diff', id),
      folderDeliveryFile: (id, run, path) => call(FOLDER_DELIVERY_FILE, id, run, path),
      linkFolderCriterionEvidence: (id, revision, criterion, file) => call(LINK_FOLDER_CRITERION_EVIDENCE, id, revision, criterion, file),
      linkReviewCriterionEvidence: (id, revision, criterion, artifact) => call(LINK_REVIEW_CRITERION_EVIDENCE, id, revision, criterion, artifact),
      reviewEvidence: (id, reviewId) => call('tasks.reviewEvidence', id, reviewId),
      reviewChecks: (id, revision) => call(REVIEW_CHECKS, id, revision),
      folder: (id, path) => call('tasks.folder', id, path),
      file: (id, path) => call('tasks.file', id, path),
      media: (id, path, hash) => call('tasks.media', id, path, hash),
      writeFile: (id, path, hash, contents) => call('tasks.writeFile', id, path, hash, contents),
      finishEditing: id => call('tasks.finishEditing', id),
      runFreshChecks: id => call('tasks.runFreshChecks', id),
      note: (id, note, restart) => call('tasks.note', id, note, restart),
      deskHandoffs: (projectId, taskId) => call('tasks.deskHandoffs', projectId, taskId),
      offerDeskHandoff: (projectId, taskId, draft) => call('tasks.offerDeskHandoff', projectId, taskId, draft),
      decideDeskHandoff: (projectId, taskId, requestId, decision) => call('tasks.decideDeskHandoff', projectId, taskId, requestId, decision),
      createDeskHandoffFollowUp: (projectId, taskId, requestId) => call('tasks.createDeskHandoffFollowUp', projectId, taskId, requestId),
      askDeskHandoffRecipient: (projectId, taskId, requestId) => call('tasks.askDeskHandoffRecipient', projectId, taskId, requestId),
      previewLinkedDeskHandoff: (projectId, taskId, runId, nodeId, seatId, agentId) =>
        call('tasks.previewLinkedDeskHandoff', projectId, taskId, runId, nodeId, seatId, agentId),
      sendLinkedDeskOffer: (projectId, taskId, runId, nodeId, seatId, agentId, key, draft) =>
        call('tasks.sendLinkedDeskOffer', projectId, taskId, runId, nodeId, seatId, agentId, key, draft),
      decideLinkedDeskOffer: (projectId, taskId, offerId, decision) => call('tasks.decideLinkedDeskOffer', projectId, taskId, offerId, decision),
      prepareLinkedDeskFollowUp: (projectId, taskId, offerId) => call('tasks.prepareLinkedDeskFollowUp', projectId, taskId, offerId),
      getLinkedDeskOfferResult: (projectId, taskId, runId, nodeId, seatId, agentId, key, offerId) =>
        call('tasks.getLinkedDeskOfferResult', projectId, taskId, runId, nodeId, seatId, agentId, key, offerId),
      sendBack: (id, note) => call('tasks.sendBack', id, note),
      commentOnReview: (id, text, revision, anchor) => call(COMMENT_ON_REVIEW, id, text, revision, ...(anchor === undefined ? [] : [anchor])),
      sendBackReview: (id, note, revision) => call('tasks.sendBackReview', id, note, revision),
      sendBackReviewAnchor: (id, note, revision, anchor) => call(SEND_BACK_REVIEW_ANCHOR, id, note, revision, anchor),
      reviewAgain: id => call('tasks.reviewAgain', id),
      resolve: (id, conflictId, choice) => call('tasks.resolve', id, conflictId, choice),
    },
    checks: {
      list: () => call('checks.list'),
      slots: () => call('checks.slots'),
      setSlots: setting => call('checks.setSlots', setting),
    },
    home: {
      retrySparky: (chatId, requestId) => call('home.retrySparky', chatId, requestId),
      retryProject: (proposalId, projectId) => call('home.retryProject', proposalId, projectId),
      send: (text, proposalId) => call('home.send', text, ...(proposalId === undefined ? [] : [proposalId])),
      stageDeskConfirmation: input => call('home.stageDeskConfirmation', input),
      decideProposal: (proposalId, accept, via) => call('home.decideProposal', proposalId, accept, via),
      summary: () => call('home.summary'),
      workload: projectId => projectId === undefined ? call('home.workload') : call('home.workload', projectId),
    },
    profile: {
      get: () => call('profile.get'),
      update: patch => call('profile.update', patch),
    },
    account: {
      status: () => call('account.status'),
      signIn: () => call('account.signIn'),
      cancelSignIn: () => call('account.cancelSignIn'),
      computers: () => call('account.computers'),
      signOut: () => call('account.signOut'),
    },
    connections: {
      list: () => call('connections.list'),
      connect: (providerId, key) => call('connections.connect', providerId, key),
      disconnect: providerId => call('connections.disconnect', providerId),
    },
    chats: {
      history: botId => call('chats.history', botId),
      knowledgeEvidence: (chatId, ids) => call('chats.knowledgeEvidence', chatId, ids),
      send: (botId, text, messageId) => call('chats.send', botId, text, messageId),
      stop: botId => call('chats.stop', botId),
      clear: botId => call('chats.clear', botId),
      folder: botId => call('chats.folder', botId),
      pickFolder: botId => call('chats.pickFolder', botId),
      preview: botId => call('chats.preview', botId),
      inspectImage: (botId, question, fromPreview) => call('chats.inspectImage', botId, question, fromPreview),
      setFolderPath: (botId, path) => call('chats.setFolderPath', botId, path),
      clearFolder: botId => call('chats.clearFolder', botId),
      live: () => call('chats.live'),
      answer: (approvalId, allow) => call('chats.answer', approvalId, allow),
      access: botId => call('chats.access', botId),
      setAccess: (botId, access) => call('chats.setAccess', botId, access),
    },
    usage: {
      report: () => call('usage.report'),
    },
    logs: {
      query: filter => call('logs.query', filter),
      queryAll: (filter, computers) => call('logs.queryAll', filter, computers),
      export: (filter, computers) => call('logs.export', filter, computers),
    },
    stats: {
      get: range => call('stats.get', range),
    },
    diagnostics: {
      report: async report => { await call('diagnostics.report', report) },
    },
    health: {
      disk: () => call('health.disk'),
      report: () => call('health.report'),
      saveReport: () => call('health.saveReport'),
      setWatchdog: enabled => call('health.setWatchdog', enabled),
    },
    remote: {
      status: () => call('remote.status'),
      inviteForLending: (address, offer) => call('remote.inviteForLending', address, offer),
      lendingSeats: () => call('remote.lendingSeats'),
      lendingNotes: () => call('remote.lendingNotes'),
      lendingAudit: id => call('remote.lendingAudit', id),
      exportLendingAudit: id => call('remote.exportLendingAudit', id),
      reconcileLendingAudit: id => call('remote.reconcileLendingAudit', id),
      saveLendingSeat: (id, draft) => call('remote.saveLendingSeat', id, draft),
      issueLendingGrant: (deviceId, draft) => call('lend.grant', deviceId, draft),
      endLendingGrant: grantId => call('remote.endLendingGrant', grantId),
      setReach: reach => call('remote.setReach', reach),
      enable: () => call('remote.enable'),
      disable: () => call('remote.disable'),
      pair: () => call('remote.pair'),
      invite: (address, permission) => call('remote.invite', address, permission),
      currentInvitation: () => call('remote.currentInvitation'),
      cancelInvitation: id => call('remote.cancelInvitation', id),
      linkRequests: () => call('remote.linkRequests'),
      approveLink: (id, check) => call('remote.approveLink', id, check),
      denyLink: id => call('remote.denyLink', id),
      renewLink: (id, retry) => call('remote.renewLink', id, retry),
      revoke: deviceId => call('remote.revoke', deviceId),
      setScope: (deviceId, scope) => call('remote.setScope', deviceId, scope),
      setManageAgents: (deviceId, on) => call('remote.setManageAgents', deviceId, on),
      setRemoveProjects: (deviceId, on) => call('remote.setRemoveProjects', deviceId, on),
      setBuildTasks: (deviceId, on) => call('remote.setBuildTasks', deviceId, on),
      setLinkRouter: (deviceId, on) => call('remote.setLinkRouter', deviceId, on),
      setUpdateComputers: (deviceId, on) => call('remote.setUpdateComputers', deviceId, on),
      setLinkPermission: (deviceId, permission) => call('remote.setLinkPermission', deviceId, permission),
      endLinkPermission: deviceId => call('remote.endLinkPermission', deviceId),
      me: () => call('remote.me'),
    },
    knowledge: {
      folder: () => call('knowledge.folder'),
      scopes: () => call('knowledge.scopes'),
      notes: scopeId => call('knowledge.notes', scopeId),
      read: (scopeId, noteId) => call('knowledge.read', scopeId, noteId),
      overview: scopeId => call('knowledge.overview', scopeId),
      write: (scopeId, draft) => call('knowledge.write', scopeId, draft),
      privacy: () => call('knowledge.privacy'),
      setPrivacy: (target, label) => call('knowledge.setPrivacy', target, label),
      accept: (scopeId, noteId, revision) => call('knowledge.accept', scopeId, noteId, revision),
      export: scopeId => call('knowledge.export', scopeId),
      remove: (scopeId, noteId) => call('knowledge.remove', scopeId, noteId),
      open: scopeId => call('knowledge.open', scopeId),
    },
    recap: {
      seen: () => call('recap.seen'),
      markSeen: () => call('recap.markSeen'),
    },
    folders: {
      info: () => call('folders.info'),
    },
    nodes: {
      self: () => call('nodes.self'),
      rename: name => call('nodes.rename', name),
      updateNow: () => call('nodes.updateNow'),
      updateAll: () => call('nodes.updateAll'),
      approveUpdateRelease: (release, computers) => call('nodes.approveUpdateRelease', release, computers),
      updateComputer: nodeId => call('nodes.updateComputer', nodeId),
      updateEvenWhenBusy: enabled => call('nodes.updateEvenWhenBusy', enabled),
      keepLatest: enabled => call('nodes.keepLatest', enabled),
      builderStatus: () => call('nodes.builderStatus'),
      builderLimit: () => call('nodes.builderLimit'),
      setBuilderLimit: limit => call('nodes.setBuilderLimit', limit),
      cleanUp: () => call('nodes.cleanUp', 'start'),
      cleanupStatus: () => call('nodes.cleanupStatus'),
      workFolder: () => call('nodes.workFolder'),
      chooseWorkFolder: disk => call('nodes.chooseWorkFolder', disk),
      list: () => call('nodes.list'),
      load: () => call('nodes.load'),
      watchLoad: open => call('nodes.watchLoad', open),
      link: (address, code, accountComputerId) => accountComputerId === undefined
        ? call('nodes.link', address, code) : call('nodes.link', address, code, accountComputerId),
      finishLink: id => call('nodes.finishLink', id),
      cancelLink: id => call('nodes.cancelLink', id),
      unlink: nodeId => call('nodes.unlink', nodeId),
      cleanUnlinkedKnowledge: (nodeId, revision) => call('nodes.cleanUnlinkedKnowledge', nodeId, revision),
      call: (nodeId, method, args) => call('nodes.call', nodeId, method, args ?? []),
      send: (nodeId, botId, text) => call('nodes.send', nodeId, botId, text),
      cancel: (nodeId, messageId) => call('nodes.cancel', nodeId, messageId),
    },
    router: {
      overview: () => call('router.overview'),
      takes: () => call('router.takes'),
      setTakes: takes => call('router.setTakes', takes),
    },
    terminal: {
      open: (botId, cols, rows) => call('terminal.open', botId, cols, rows),
      openProject: (projectId, cols, rows) => call('terminal.openProject', projectId, cols, rows),
      openTask: (taskId, cols, rows) => call('terminal.openTask', taskId, cols, rows),
      write: (terminalId, data) => call('terminal.write', terminalId, data),
      resize: (terminalId, cols, rows) => call('terminal.resize', terminalId, cols, rows),
      close: terminalId => call('terminal.close', terminalId),
    },
    openExternal: url => call('openExternal', url),
    onEvent,
  }
}
