import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createResearchSessionService, createResearchSessionStore, FALLBACK_RESEARCH_LOOP_ROOT, ResearchSessionError } from './research-session-service.mjs';
import { createResearchDispatchService, createResearchDispatchStore } from './research-dispatch-service.mjs';
import { createResearchCommunicationService, createResearchCommunicationStore } from './research-communication-service.mjs';
import { createResearchCollaborationService, createResearchCollaborationStore, ResearchCollaborationError } from './research-collaboration-service.mjs';
import { createResearchRouterStore } from './research-router-store.mjs';
import { createResearchBlackboardService } from './research-blackboard-service.mjs';
import { createResearchSupervisorService, createResearchSupervisorStore, ResearchSupervisorError } from './research-supervisor-service.mjs';

export * from './research-session-service.mjs';
export * from './research-dispatch-service.mjs';
export * from './research-communication-service.mjs';
export * from './research-collaboration-service.mjs';
export * from './research-dispatch-receipts.mjs';
export * from './research-router-store.mjs';
export * from './research-blackboard-service.mjs';
export * from './research-supervisor-service.mjs';

const LOCAL_OWNERS = ['["host","inert-operator"]', '["urn:pi-dashboard:local-operator","local-operator"]'];

/** Compose the persisted research services with an authenticated native host. */
export function createResearchServices(deps) {
  if (typeof deps.privateDir !== 'string' || !path.isAbsolute(deps.privateDir)) {
    throw new TypeError('research-services-private-directory-required');
  }
  for (const name of ['getSession', 'listSessions', 'principalForSession', 'verifyParent', 'prepareSpawn', 'spawn', 'beforeLaunch', 'notifyParent', 'isLocalOperator']) {
    if (typeof deps[name] !== 'function') throw new TypeError(`research-services-${name}-required`);
  }

  const managed = !!deps.connection && !!deps.joinParticipant && !!deps.detachParticipant;
  const principalForSession = deps.principalForSession;
  const verifyParent = deps.verifyParent;
  let dispatch;
  let communication;
  let collaboration;
  let supervisor;
  const isWaitingCoordinator = (id, tenureId) => dispatch?.isWaitingCoordinator(id, tenureId) ?? false;
  const mainPolicy = verified => managed ? collaboration.getSchedulingPolicy({ parent: verified.parent, verified }) : null;
  const router = createResearchRouterStore(path.join(deps.privateDir, 'router'));
  const blackboard = createResearchBlackboardService({ directory: path.join(deps.privateDir, 'blackboard'),
    historical: scope => [...dispatch.listFindings(scope), ...communication.listFindings(scope)] });
  const harvestFinding = (scope, entry) => {
    try { blackboard.harvest(scope, entry); } catch { /* The durable dispatch or message ledger still supplies the finding. */ }
    try { supervisor?.onFindingPublished?.({ scope, finding: entry }); } catch { /* Supervisor telemetry never blocks findings. */ }
  };
  const readResearchScope = deps.readResearchScope ?? (async ({ cwd, ownerKey }) => {
    try {
      const root = deps.researchLoopRoot ?? process.env.PI_RESEARCH_LOOP_ROOT ?? FALLBACK_RESEARCH_LOOP_ROOT;
      if (!path.isAbsolute(root)) return null;
      const { readResearchCharterBinding } = await import(pathToFileURL(path.join(root, 'src', 'charter-binding.mjs')).href);
      const owners = LOCAL_OWNERS.includes(ownerKey) ? LOCAL_OWNERS : [ownerKey];
      const bindings = owners.map(owner => ({ ownerKey: owner, binding: readResearchCharterBinding({ cwd, ownerKey: owner, privateDir: deps.privateDir }) }))
        .filter(({ binding }) => binding.status !== 'not-adopted');
      if (bindings.length !== 1 || bindings[0].binding.status !== 'current') return null;
      const { adoptionId, currentCharterHash } = bindings[0].binding;
      return { cwd, ownerKey: bindings[0].ownerKey, adoptionId, charterHash: currentCharterHash };
    } catch { return null; }
  });

  const sessions = createResearchSessionService({
    store: createResearchSessionStore(path.join(deps.privateDir, 'session-reservations')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    verifyParent,
    principalForSession,
    prepareSpawn: deps.prepareSpawn,
    pendingPluginRefRegistry: deps.pendingPluginRefRegistry,
    pendingPrincipalOwnerRegistry: deps.pendingPrincipalOwnerRegistry,
    initialPrompts: deps.initialPrompts,
    researchLoopRoot: deps.researchLoopRoot,
    getWorkflowContext: (scope, assignment) => {
      const peers = dispatch.startupPeers(scope, assignment);
      try { return { peers, entries: blackboard.snapshot(scope, 5, Infinity, ['conclusion', 'finding'], { excludeSuperseded: true }).entries }; }
      catch { return { peers }; } // A shared-note read can be retried after the assignment starts.
    },
    spawn: async (cwd, options) => {
      const result = await deps.spawn(cwd, options);
      try { deps.onSpawnResult?.(cwd, result); } catch { /* The host retains its process watchdog. */ }
      return result;
    },
    beforeSpawn: deps.beforeLaunch,
    spawnStrategy: deps.spawnStrategy,
    ...(deps.availableMemory ? { availableMemory: deps.availableMemory } : {}),
    isCompleted: token => (dispatch?.isCompleted(token) ?? false) || (communication?.isCompleted(token) ?? false),
    isWaitingCoordinator,
    isRecoveringSession: session => dispatch?.isRecoveringSession(session) ?? false,
    unregisteredReservations: () => dispatch?.unregisteredReservations() ?? [],
    ...(managed ? {
      getSchedulingPolicy: input => collaboration.getSchedulingPolicy(input),
      checkSchedulingCapacity: input => collaboration.checkSchedulingCapacity(input),
      assertDispatchAllowed: input => collaboration.assertDispatchAllowed(input),
      acquireSchedulingReservation: input => collaboration.acquireSchedulingReservation(input),
      releaseSchedulingReservation: token => collaboration.releaseSchedulingReservation(token),
    } : {}),
    isLocalOperator: deps.isLocalOperator,
  });

  const authorizeRetainedReport = async input => {
    try { return await sessions.authorize(input); }
    catch (error) {
      if (!managed || !(error instanceof ResearchSessionError) || error.code !== 'research-session-parent-not-joined') throw error;
      const parent = deps.getSession(input.sessionId);
      if (!parent) throw error;
      const access = await deps.accessFor(parent.cwd, { principal: input.principal, expiresAt: input.expiresAt, write: false });
      if (!access.canReadHistory || !(await access.canReadHistory(parent))) throw error;
      await access.revalidate();
      const binding = collaboration.retainedBinding(parent);
      if (!binding) throw error;
      return { parent, ...binding };
    }
  };

  dispatch = createResearchDispatchService({
    store: createResearchDispatchStore(path.join(deps.privateDir, 'dispatch')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: authorizeRetainedReport,
    recentRouterDecision: (scope, sessionId, at) => {
      try { return router.recentForSession(scope, sessionId, at); }
      catch { return null; } // Telemetry is independent of dispatch admission.
    },
    harvestFinding,
    createSession: sessions.create,
    activateSession: sessions.activate,
    releaseSession: sessions.release,
    resumeSession: deps.resumeSession,
    isSessionProcessGone: deps.isSessionProcessGone,
    clearTerminalReport: (token, reopenedById) => communication?.clearTerminalReport?.(token, reopenedById),
    hasOpenParentRequest: id => communication?.hasOpenParentRequest?.(id) ?? false,
    isSessionCompleted: token => communication?.isCompleted(token) ?? false,
    isHibernatedSupervisor: id => supervisor?.isHibernatedSupervisor(id) === true,
    onPlanDispatched: event => supervisor?.onPlanDispatched(event),
    onTaskReceipt: event => supervisor?.onTaskReceipt(event),
    bindDeferredPeerMessages: input => communication.bindDeferredPeerMessages(input),
    expireDeferredPeerMessages: input => communication.expireDeferredPeerMessages(input),
    notifyParent: deps.notifyParent,
    beforeLaunch: deps.beforeLaunch,
    ...(managed ? {
      getSchedulingPolicy: input => collaboration.getSchedulingPolicy(input),
      checkSchedulingCapacity: input => collaboration.checkSchedulingCapacity(input),
      assertDispatchAllowed: input => collaboration.assertDispatchAllowed(input),
    } : {}),
    principalForSession,
  });

  communication = createResearchCommunicationService({
    store: createResearchCommunicationStore(path.join(deps.privateDir, 'communication')),
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: sessions.authorize,
    verifyHistoricalChild: async ({ parent, principal, expiresAt }) => {
      const verified = await verifyParent({ parent, principal, expiresAt });
      return { parent, ...verified, cwd: parent.cwd };
    },
    releaseSession: sessions.release,
    activateSession: sessions.activate,
    resumeSession: deps.resumeSession,
    authorizeRetainedReport,
    beforeResume: async ({ parent, verified, child, childVerified, resuming }) => {
      const childEnded = ['ended', 'closed', 'archived'].includes(child?.status);
      if (managed) {
        collaboration.assertDispatchAllowed({ parent, verified });
        if (!childEnded) collaboration.assertDispatchAllowed({ parent: child, verified: childVerified });
      }
      // Only enforce the process-launch resource floor when reactivating a
      // capacity-released or exited child. Replying to or guiding an already-live
      // child launches no process and must stay available during memory pressure.
      if (resuming) await deps.beforeLaunch({ parent: child });
    },
    reportAssignment: input => dispatch.handle(input),
    reopenAssignment: input => dispatch.reopenAssignment(input),
    isAssignmentNonActive: token => dispatch.isAssignmentNonActive(token),
    getPeerContext: (id, verified) => mainPolicy(verified)?.mainSessionId === id ? null : dispatch.getPeerContext(id, verified),
    getMainPeerContext: verified => dispatch.getMainPeerContext(verified, mainPolicy(verified)),
    getPeerTask: input => dispatch.getPeerTask(input),
    blackboard,
    harvestFinding,
    isAssignmentCompleted: token => dispatch.isCompleted(token),
    isHibernatedSupervisor: id => supervisor?.isHibernatedSupervisor(id) === true,
    wakeSupervisor: (id, reason) => supervisor?.wakeSupervisor(id, reason),
    childrenPending: id => dispatch.isWaitingCoordinator(id),
    notifyParent: deps.notifyParent,
    principalForSession,
  });

  collaboration = createResearchCollaborationService({
    store: createResearchCollaborationStore(path.join(deps.privateDir, 'collaboration')),
    listSessions: deps.history ?? deps.listSessions,
    connection: access => deps.connection ? deps.connection(access) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    verifySelected: (parent, actor) => verifyParent({ parent, principal: actor.principal, expiresAt: actor.expiresAt }),
    join: (access, sessionId) => deps.joinParticipant ? deps.joinParticipant(access, sessionId) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    detach: (access, sessionId) => deps.detachParticipant ? deps.detachParticipant(access, sessionId) : Promise.reject(new ResearchCollaborationError(503, 'research-collaboration-unavailable')),
    listPlans: scope => dispatch.listForScope(scope),
    listCommunications: scope => communication.listForScope(scope),
    readResearchScope,
    researchState: scope => ({ routerState: router.snapshot(scope), blackboard: blackboard.snapshot(scope, 50) }),
    supervisionSnapshot: (scope, tenureId) => supervisor?.snapshotForScope(scope, tenureId) ?? null,
    onTenureChanged: change => supervisor?.onTenureChanged(change),
    manageQueue: input => dispatch.manageQueue(input),
    suspendSessions: (ids, reason, tenureId) => dispatch.suspendSessions(ids, reason, tenureId),
    isSessionCompleted: token => dispatch.isCompleted(token) || communication.isCompleted(token),
    isWaitingCoordinator,
    isRecoveringSession: session => dispatch.isRecoveringSession(session),
    onChanged: () => dispatch.tick(),
    sendMainTask: deps.notifyParent,
  });

  supervisor = createResearchSupervisorService({
    store: createResearchSupervisorStore(path.join(deps.privateDir, 'supervision')),
    autoProvision: deps.autoProvisionSupervisor === true,
    getSession: deps.getSession,
    listSessions: deps.listSessions,
    history: deps.history,
    authorize: sessions.authorize,
    createSession: sessions.create,
    resumeSession: deps.resumeSession,
    isSessionProcessGone: deps.isSessionProcessGone,
    notifyParent: deps.notifyParent,
    terminateSession: deps.terminateSession,
    sendShutdownHint: deps.sendShutdownHint,
    markManualClose: deps.markManualClose,
    hasPendingUiRequest: deps.hasPendingUiRequest,
    hasPendingPromptRequests: deps.hasPendingPromptRequests,
    hasSubscriber: deps.hasSubscriber,
    hasOpenRequests: id => communication.hasOpenRequests?.(id) === true,
    hasActivePlans: (mainId, tenureId) => dispatch.isWaitingCoordinator(mainId, tenureId),
    listActiveTenures: () => collaboration.listActiveTenures(),
    principalForSession,
    ...(deps.supervisorIdleHibernateMs !== undefined ? { idleHibernateMs: deps.supervisorIdleHibernateMs } : {}),
    ...(deps.supervisorExternalWaitHibernateMs !== undefined ? { externalWaitHibernateMs: deps.supervisorExternalWaitHibernateMs } : {}),
    ...(deps.supervisorPeriodicCheckMs !== undefined ? { periodicCheckMs: deps.supervisorPeriodicCheckMs } : {}),
  });

  const unsubscribeReceipts = deps.subscribeReceiptAcks?.((sessionId, promptId) => {
    void dispatch.acknowledgeReceipt(sessionId, promptId).catch(() => {});
    void communication.acknowledgeReceipt(sessionId, promptId).catch(() => {});
    try { supervisor.acknowledgeReceipt(sessionId, promptId); } catch { /* ignore */ }
  });
  let disposed = false;
  return {
    dispatch,
    communication,
    collaboration,
    sessions,
    supervisor,
    router: {
      async handle({ body, principal, expiresAt }) {
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['sessionId', 'decision'].includes(key))
            || typeof body.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.sessionId)) {
          throw new ResearchSessionError(400, 'research-router-request-invalid');
        }
        const scope = await sessions.authorize({ sessionId: body.sessionId, principal, expiresAt });
        if (!scope.ownerKey || scope.parent.originDeviceId) throw new ResearchSessionError(404, 'research-session-parent-not-joined');
        const decisionId = router.record(scope, scope.parent.id, body.decision);
        await dispatch.correlateRouterDecision(scope, scope.parent.id, body.decision.decidedAt);
        return { status: 'ok', decisionId };
      },
    },
    tick: () => Promise.all([dispatch.tick(), communication.tick(), supervisor.tick()]),
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribeReceipts?.();
      dispatch.dispose();
      communication.dispose();
      supervisor.dispose();
    },
  };
}
