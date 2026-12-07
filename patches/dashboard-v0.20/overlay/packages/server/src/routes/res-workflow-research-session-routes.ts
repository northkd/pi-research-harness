/**
 * Dedicated local loopback road for the native `research_session` tool.
 *
 * The caller supplies only role/task/stage and the parent session id sourced
 * from its tool context. This route derives cwd, owner, charter and adoption
 * from the parent's exact persisted res-workflow membership; no destination,
 * project, model or tenant is accepted from the request body.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDashboardConfigDir } from "@blackbelt-technology/pi-dashboard-shared/dashboard-paths.js";
import { readSessionMeta } from "@blackbelt-technology/pi-dashboard-shared/session-meta.js";
import type { ResearchSessionProvenance } from "@blackbelt-technology/pi-dashboard-shared/research-session.js";
import { LOCAL_OPERATOR, isLocalOperator, sessionPrincipalOf } from "../identity/session-access.js";
import { resolveInstalledResearchLoopRoot, type ResWorkflowAccess } from "../res-workflow/adoption-service.js";
import type { ResWorkflowSpawnRef } from "../res-workflow/participants.js";
import type { ResWorkflowIdentity } from "../res-workflow/access.js";
import type { PendingPluginRefRegistry } from "../pending/pending-plugin-ref-registry.js";
import type { PendingPrincipalOwnerRegistry } from "../pending/pending-principal-owner-registry.js";
import type { SessionManager } from "../session/memory-session-manager.js";
import type { SessionOptions, SpawnResult } from "../spawn-process/process-manager.js";
import type { PendingResumeIntentRegistry } from "../pending/pending-resume-intent-registry.js";
import { sessionFromMeta } from "../session/session-scanner.js";
import type { SpawnStrategy } from "@blackbelt-technology/pi-dashboard-shared/config.js";
import { clampSpawnRegisterTimeoutMs } from "@blackbelt-technology/pi-dashboard-shared/config.js";
import type { NetworkGuard } from "./route-deps.js";
import { hasLocalCredential } from "../auth/local-credential.js";
import { isGenuinelyLocal } from "../auth/localhost-guard.js";
import { ResWorkflowError } from "../res-workflow/adoption-service.js";
import type { DashboardSession } from "@blackbelt-technology/pi-dashboard-shared/types.js";
import type { ArchivedSessionSummary } from "@blackbelt-technology/pi-dashboard-shared/browser-protocol.js";
import type { ResWorkflowConnection } from "@blackbelt-technology/pi-dashboard-shared/res-workflow.js";
import type { Terminate } from "../spawn-process/session-terminator.js";
import { createResearchChildAutoRetire } from "../res-workflow/research-child-auto-retire.js";
import { createResearchServices, ResearchCollaborationError, ResearchSessionError, ResearchSupervisorError } from "../../../../../research-host/services/index.mjs";

export interface ResearchSessionInitialPromptRegistry {
  enqueue(cwd: string, prompt: string, spawnToken?: string): boolean;
  remove?(cwd: string, spawnToken?: string): boolean | void;
}

/** Resume the exact worker identity, including workers already moved to history. */
export function createResearchSessionResumer(deps: {
  sessionManager: Pick<SessionManager, "get" | "restore" | "update">;
  pendingResumeIntents: Pick<PendingResumeIntentRegistry, "record" | "consume">;
  spawn(cwd: string, options: SessionOptions): Promise<SpawnResult>;
  spawnStrategy(): SpawnStrategy;
  registrationTimeoutMs(): number;
  isProcessGone(sessionId: string): boolean;
  findLiveSessionBySessionFile(sessionFile: string): string | undefined;
  onSpawnResult(cwd: string, result: SpawnResult, strategy: SpawnStrategy, registrationTimeoutMs: number): void;
}): NonNullable<ResearchSessionRouteDeps["resumeSession"]> {
  const pendingAttempts = new Map<string, object>();
  return async (session, options) => {
    if (!session?.cwd || !session.sessionFile || !fs.existsSync(session.sessionFile)) {
      console.info(`[res-workflow] reopen rejected session=${session?.id ?? "unknown"} reason=session-file-unavailable`);
      return { success: false, message: "session file unavailable for resume" };
    }
    if (!deps.isProcessGone(session.id)) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=already-active`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session is still running" };
    }
    const liveHolder = deps.findLiveSessionBySessionFile(session.sessionFile);
    if (liveHolder && liveHolder !== session.id) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=session-file-already-live`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session file already has a live worker" };
    }
    if (deps.sessionManager.get(session.id)?.resuming) {
      console.info(`[res-workflow] reopen guarded session=${session.id} reason=already-resuming`);
      return { success: false, code: "SPAWN_ERRNO", message: "Session is already being resumed" };
    }
    if (!deps.sessionManager.get(session.id)) {
      // register() preserves resident pluginRefs. Hydrate an archived worker
      // before register() and its full sidecar save can erase the original bag.
      const meta = readSessionMeta(session.sessionFile) ?? { cwd: session.cwd, status: "ended" as const };
      deps.sessionManager.restore({ ...sessionFromMeta(session.id, session.sessionFile,
        path.dirname(session.sessionFile), meta, fs.statSync(session.sessionFile).mtimeMs), status: "ended" });
    }
    deps.sessionManager.update(session.id, { status: "ended", resuming: true });
    deps.pendingResumeIntents.record(session.id, "front");
    const attempt = {};
    pendingAttempts.set(session.id, attempt);
    let launched = false;
    try {
      const strategy = deps.spawnStrategy();
      const registrationTimeoutMs = clampSpawnRegisterTimeoutMs(deps.registrationTimeoutMs());
      console.info(`[res-workflow] reopen launch session=${session.id} strategy=${strategy}`);
      const result = await deps.spawn(session.cwd, {
        sessionFile: session.sessionFile, mode: "continue", strategy,
        ...(options?.spawnToken ? { spawnToken: options.spawnToken } : {}),
      });
      launched = result.success;
      console.info(`[res-workflow] reopen ${launched ? "accepted" : "rejected"} session=${session.id} strategy=${strategy} pid=${result.pid ?? "none"} code=${result.code ?? "none"}`);
      if (launched) {
        try { deps.onSpawnResult(session.cwd, result, strategy, registrationTimeoutMs); }
        catch {
          // A launched process still owns the transcript if tracking fails.
          // Keep dispatch awaiting its registration instead of rolling back.
          console.warn(`[res-workflow] reopen tracking-error session=${session.id}`);
        }
        const pendingSession = deps.sessionManager.get(session.id);
        const clearPending = () => {
          if (pendingAttempts.get(session.id) !== attempt) return;
          pendingAttempts.delete(session.id);
          // Registration replaces this object. An old process exit must not
          // clear a later session's placement or resume state.
          if (deps.sessionManager.get(session.id) === pendingSession && pendingSession?.resuming) {
            deps.pendingResumeIntents.consume(session.id);
            deps.sessionManager.update(session.id, { resuming: false });
          }
        };
        // The watchdog also covers tmux launches with no ChildProcess handle.
        const timer = setTimeout(clearPending, registrationTimeoutMs);
        timer.unref?.();
        result.process?.once("exit", () => {
          clearTimeout(timer);
          clearPending();
        });
      }
      return result;
    } catch (error) {
      console.info(`[res-workflow] reopen launch-error session=${session.id}`);
      throw error;
    } finally {
      if (!launched) {
        pendingAttempts.delete(session.id);
        deps.pendingResumeIntents.consume(session.id);
        deps.sessionManager.update(session.id, { resuming: false });
      }
    }
  };
}

export interface ResearchSessionRouteDeps {
  networkGuard: NetworkGuard;
  sessionManager: Pick<SessionManager, "get" | "listAll">;
  accessFor(cwd: string, identity: ResWorkflowIdentity): Promise<ResWorkflowAccess>;
  history?(): (DashboardSession | ArchivedSessionSummary)[];
  connection?(access: ResWorkflowAccess): Promise<ResWorkflowConnection>;
  joinParticipant?(access: ResWorkflowAccess, sessionId: string): Promise<unknown>;
  detachParticipant?(access: ResWorkflowAccess, sessionId: string): Promise<unknown>;
  prepareSpawn(cwd: string, identity: ResWorkflowIdentity, verified?: { ownerKey?: string; researchSession?: ResearchSessionProvenance }): Promise<ResWorkflowSpawnRef>;
  pendingPluginRefRegistry: Pick<PendingPluginRefRegistry, "file" | "remove">;
  pendingPrincipalOwnerRegistry: Pick<PendingPrincipalOwnerRegistry, "file" | "remove">;
  initialPrompts: ResearchSessionInitialPromptRegistry;
  spawn(cwd: string, options: Pick<SessionOptions, "model" | "strategy"> & { spawnToken: string }): Promise<SpawnResult>;
  resumeSession?(session: { id: string; cwd: string; sessionFile?: string }, options?: { spawnToken?: string }): Promise<SpawnResult>;
  isSessionProcessGone?(sessionId: string): boolean;
  spawnStrategy?(): SpawnStrategy;
  /** Called after a launch so the host can arm its watchdog/pid registry. */
  onSpawnResult?(cwd: string, result: SpawnResult): void;
  isResolverActive(): boolean;
  researchLoopRoot?: string;
  privateDir?: string;
  notifyParent?(sessionId: string, text: string, promptId: string): boolean | Promise<boolean>;
  subscribeReceiptAcks?(handler: (sessionId: string, promptId: string) => void): () => void;
  /** Shared session terminator for auto-retiring finished Multi-Agent children. */
  terminateSession?: Terminate;
  /** Advisory graceful `{ type: "shutdown" }` hint sent before escalating to `terminateSession`. */
  sendShutdownHint?(sessionId: string): boolean;
  /** Mark a retiring child as intentionally closed (`live: false, closedReason: "manual"`). */
  markManualClose?(sessionId: string): void;
  /** Fallback unregister when process death is confirmed before bridge unregister lands. */
  unregisterIfAlive?(sessionId: string): void;
  hasPendingUiRequest?(sessionId: string): boolean;
  hasPendingPromptRequests?(sessionId: string): boolean;
  hasSubscriber?(sessionId: string): boolean;
  /** Test/config overrides for auto-retirement timing windows. */
  autoRetireSettleGraceMs?: number;
  autoRetireShutdownGraceMs?: number;
  /** Enable default-on tenure-persistent supervision auto-provisioning. */
  autoProvisionSupervisor?: boolean;
}

function sameOwner(a: { iss: string; sub: string } | null | undefined, b: { iss: string; sub: string } | null | undefined): boolean {
  return !!a && !!b && a.iss === b.iss && a.sub === b.sub;
}

/** Default verifier: the same persisted membership/adoption/charter proof the hook uses. */
export function createDefaultResearchSessionVerifier(deps: Pick<ResearchSessionRouteDeps, "sessionManager" | "researchLoopRoot" | "privateDir">) {
  const privateDir = deps.privateDir ?? path.join(getDashboardConfigDir(), "res-workflow");
  return async ({ parent, principal }: { parent: any; principal: { iss: string; sub: string } | null | undefined; expiresAt?: number | null }) => {
    if (!parent || typeof parent.id !== "string" || typeof parent.cwd !== "string" || typeof parent.sessionFile !== "string") {
      throw new ResearchSessionError(404, "research-session-parent-not-found");
    }
    let cwd: string;
    try { cwd = fs.realpathSync(parent.cwd); } catch { throw new ResearchSessionError(404, "research-session-parent-not-found"); }
    if (cwd !== parent.cwd) throw new ResearchSessionError(404, "research-session-parent-not-joined");
    if (principal && !isLocalOperator(principal)) {
      if (!sameOwner(parent.principalOwner, principal)) throw new ResearchSessionError(404, "research-session-parent-not-found");
    } else if (!principal && parent.principalOwner) {
      throw new ResearchSessionError(404, "research-session-parent-not-found");
    }
    const root = deps.researchLoopRoot ?? await resolveInstalledResearchLoopRoot();
    const module = await import(pathToFileURL(path.join(root, "src", "workbench-context.mjs")).href);
    if (typeof module.inspectWorkbenchRecordContext !== "function") throw new ResearchSessionError(503, "research-session-verifier-unavailable");
    let inspection: any;
    try {
      const live = deps.sessionManager.get(parent.id);
      const registered = live === parent && ['active', 'idle', 'streaming'].includes(parent.status);
      inspection = module.inspectWorkbenchRecordContext({
        cwd,
        sessionManager: {
          getSessionId: () => parent.id,
          getSessionFile: () => parent.sessionFile,
          // The authenticated gateway registration owns these fields before Pi
          // flushes its first JSONL. The persisted owner/membership is still read
          // and checked by the native verifier; corrupt existing files fail.
          ...(registered ? { getHeader: () => ({ type: 'session', id: parent.id, cwd: parent.cwd }) } : {}),
        },
      }, { privateDir, ...(parent.principalOwner ? { expectedOwnerKey: JSON.stringify([parent.principalOwner.iss, parent.principalOwner.sub]) } : {}) });
    } catch {
      throw new ResearchSessionError(503, "research-workbench-proof-unavailable");
    }
    if (inspection.status !== 'ready') {
      if (inspection.status === 'not-joined') throw new ResearchSessionError(404, 'research-session-parent-not-joined');
      const code = /^research-workbench-[a-z-]+$/.test(inspection.error ?? '') ? inspection.error : 'research-workbench-proof-unavailable';
      throw new ResearchSessionError(inspection.status === 'unavailable' ? 503 : 409, code);
    }
    const context = inspection.context;
    if (!context || context.sessionId !== parent.id) throw new ResearchSessionError(404, "research-session-parent-not-joined");
    return { cwd, charterHash: context.charterHash, adoptionId: context.adoptionId, ownerKey: inspection.ownerKey };
  };
}

export function registerResWorkflowResearchSessionRoutes(fastify: FastifyInstance, deps: ResearchSessionRouteDeps) {
  const verifyParent = createDefaultResearchSessionVerifier(deps);
  const verifyLaunch = async ({ parent }: { parent: any }) => {
    // Ordinary session ownership/membership still governs dispatch. The retired
    // task grant is not a second authorization or expiry gate for either mode.
    // Background launches retain the exact existing mainline resource floor;
    // an earlier successful plan call is not an enduring resource permit.
    const root = deps.researchLoopRoot ?? await resolveInstalledResearchLoopRoot();
    const module = await import(pathToFileURL(path.join(root, "..", "mainline-supervision", "src", "core.mjs")).href);
    const supervision = new module.MainlineStore(parent.cwd);
    if (!supervision.resourceGate().ok) throw new ResearchSessionError(409, "research-session-resource-budget-unavailable");
  };
  const services = createResearchServices({
    privateDir: deps.privateDir ?? path.join(getDashboardConfigDir(), "res-workflow"),
    getSession: (id: string) => deps.sessionManager.get(id),
    listSessions: () => deps.sessionManager.listAll(),
    history: deps.history,
    accessFor: deps.accessFor,
    connection: deps.connection,
    joinParticipant: deps.joinParticipant,
    detachParticipant: deps.detachParticipant,
    verifyParent,
    prepareSpawn: deps.prepareSpawn,
    pendingPluginRefRegistry: deps.pendingPluginRefRegistry,
    pendingPrincipalOwnerRegistry: deps.pendingPrincipalOwnerRegistry,
    initialPrompts: deps.initialPrompts,
    researchLoopRoot: deps.researchLoopRoot,
    spawn: deps.spawn,
    resumeSession: deps.resumeSession,
    isSessionProcessGone: deps.isSessionProcessGone,
    spawnStrategy: deps.spawnStrategy,
    onSpawnResult: deps.onSpawnResult,
    beforeLaunch: verifyLaunch,
    notifyParent: deps.notifyParent ?? (() => false),
    subscribeReceiptAcks: deps.subscribeReceiptAcks,
    terminateSession: deps.terminateSession,
    sendShutdownHint: deps.sendShutdownHint,
    markManualClose: deps.markManualClose,
    hasPendingUiRequest: deps.hasPendingUiRequest,
    hasPendingPromptRequests: deps.hasPendingPromptRequests,
    hasSubscriber: deps.hasSubscriber,
    autoProvisionSupervisor: deps.autoProvisionSupervisor,
    principalForSession: (session: DashboardSession | undefined) => session?.principalOwner ?? LOCAL_OPERATOR,
    isLocalOperator: (principal: Parameters<typeof isLocalOperator>[0]) => isLocalOperator(principal),
  });

  const autoRetire = deps.terminateSession
    ? createResearchChildAutoRetire({
        listSessions: () => deps.sessionManager.listAll(),
        getSession: (id) => deps.sessionManager.get(id),
        isSessionCompleted: (token) =>
          services.dispatch.isCompleted(token) || services.communication.isCompleted(token),
        completedAt: (token) => {
          const d = services.dispatch.completedAt?.(token) ?? null;
          const c = services.communication.completedAt?.(token) ?? null;
          if (d === null) return c;
          if (c === null) return d;
          return Math.max(d, c);
        },
        isCurrentMainSession: (id) => services.collaboration.isCurrentMainSession?.(id) === true,
        isActivePersistentSupervisor: (id) => services.supervisor.isActivePersistentSupervisor(id),
        hasActiveChildren: (id) =>
          services.dispatch.isWaitingCoordinator(id)
          || services.collaboration.hasActiveChildren?.(id) === true,
        hasOpenRequests: (id) => services.communication.hasOpenRequests?.(id) === true,
        hasReactivatedReservation: (token) =>
          services.collaboration.hasReactivatedReservation?.(token) === true,
        hasPendingUiRequest: (id) => deps.hasPendingUiRequest?.(id) ?? false,
        hasPendingPromptRequests: (id) => deps.hasPendingPromptRequests?.(id) ?? false,
        hasSubscriber: (id) => deps.hasSubscriber?.(id) ?? false,
        sendShutdownHint: (id) => deps.sendShutdownHint?.(id) ?? false,
        terminate: deps.terminateSession,
        markManualClose: deps.markManualClose,
        unregisterIfAlive: deps.unregisterIfAlive,
        settleGraceMs: deps.autoRetireSettleGraceMs,
        shutdownGraceMs: deps.autoRetireShutdownGraceMs,
      })
    : null;

  // Reconcile real registration, queue slots, durable receipts, and finished child retirement through one scheduler.
  const tick = () => {
    void services.tick()
      .catch(() => { /* Persisted jobs remain inspectable. */ })
      .finally(() => { void autoRetire?.sweep().catch(() => {}); });
  };
  const timer = setInterval(tick, 2_000);
  timer.unref?.();
  fastify.addHook("onClose", async () => { clearInterval(timer); autoRetire?.dispose(); services.dispose(); });
  tick();

  const guarded = { preHandler: deps.networkGuard };
  const actor = (request: FastifyRequest) => ({
    principal: sessionPrincipalOf(request),
    expiresAt: (request as FastifyRequest & { principalExpiresAt?: number | null }).principalExpiresAt ?? null,
  });
  async function handle(reply: FastifyReply, fallback: string, run: () => Promise<unknown>) {
    try { return await run(); }
    catch (error) {
      const failure = error instanceof ResWorkflowError || error instanceof ResearchSessionError || error instanceof ResearchCollaborationError || error instanceof ResearchSupervisorError;
      const code = failure ? error.code : fallback;
      reply.code(failure ? error.statusCode : 503);
      return { success: false, error: code, code };
    }
  }
  const checked = (input: unknown, allowed: string[]): Record<string, unknown> => {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key))) {
      throw new ResearchCollaborationError(400, "research-collaboration-request-invalid");
    }
    return input as Record<string, unknown>;
  };

  fastify.get("/api/res-workflow/collaboration", guarded, (request, reply) => handle(reply, "research-collaboration-unavailable", async () => {
    const query = checked(request.query, ["cwd"]);
    return services.collaboration.snapshot(await deps.accessFor(query.cwd as string, { ...actor(request), write: false }));
  }));

  fastify.post("/api/res-workflow/collaboration", guarded, (request, reply) => handle(reply, "research-collaboration-unavailable", async () => {
    const body = checked(request.body, ["cwd", "action", "expectedRevision", "sessionId", "tenureId", "maxMultiAgents", "maxSubagents", "planId", "taskId", "taskIds", "queueRevision", "text", "requestId"]);
    const identity = actor(request);
    const access = await deps.accessFor(body.cwd as string, { ...identity, write: true });
    return services.collaboration.mutate(access, body, identity);
  }));

  fastify.post("/api/res-workflow/collaboration/native", guarded, (request, reply) => handle(reply, "research-native-admission-unavailable", async () => {
    if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
      throw new ResearchCollaborationError(403, "research-native-local-credential-required");
    }
    const body = checked(request.body, ["sessionId", "action", "requestId", "attemptId", "role", "model", "task", "leaseToken", "phase", "childSessionId"]);
    const cleanup = body.action === "subagent-release" || (body.action === "subagent-heartbeat" && body.phase === "running");
    const parent = typeof body.sessionId === "string"
      ? deps.sessionManager.get(body.sessionId) ?? (cleanup ? deps.history?.().find(row => row.id === body.sessionId) : undefined)
      : undefined;
    if (!parent || parent.originDeviceId) throw new ResearchCollaborationError(404, "research-collaboration-session-not-found");
    const identity = actor(request);
    const access = await deps.accessFor(parent.cwd, { ...identity, write: true });
    return services.collaboration.native(access, body, identity);
  }));

  fastify.post("/api/res-workflow/communication", guarded, (request, reply) => handle(reply, "research-communication-unavailable",
    () => services.communication.handle({ body: request.body, ...actor(request) })));
  fastify.post("/api/res-workflow/dispatch", guarded, (request, reply) => handle(reply, "research-dispatch-unavailable",
    () => services.dispatch.handle({ body: request.body, ...actor(request) })));
  fastify.post("/api/res-workflow/router-decision", { ...guarded, bodyLimit: 32 * 1024 }, (request, reply) =>
    handle(reply, "research-router-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSessionError(403, "research-router-local-credential-required");
      }
      return services.router.handle({ body: request.body, ...actor(request) });
    }));
  fastify.post("/api/res-workflow/participants/spawn", guarded, (request, reply) => handle(reply, "research-session-unavailable",
    () => services.sessions.create({ body: request.body, ...actor(request) })));

  fastify.get("/api/res-workflow/supervision", guarded, (request, reply) => handle(reply, "research-supervisor-unavailable", async () => {
    const query = checked(request.query, ["cwd"]);
    const access = await deps.accessFor(query.cwd as string, { ...actor(request), write: false });
    return { status: "ok", supervision: services.supervisor.snapshotForScope(access) };
  }));

  fastify.post("/api/res-workflow/supervision/event", { ...guarded, bodyLimit: 64 * 1024 }, (request, reply) =>
    handle(reply, "research-supervisor-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSupervisorError(403, "research-supervisor-local-credential-required");
      }
      return services.supervisor.handleExtensionEvent({ body: request.body, ...actor(request) });
    }));

  fastify.post("/api/res-workflow/supervision/report-state", { ...guarded, bodyLimit: 64 * 1024 }, (request, reply) =>
    handle(reply, "research-supervisor-unavailable", async () => {
      if (!isGenuinelyLocal(request.ip, request.headers) || !hasLocalCredential(request.headers)) {
        throw new ResearchSupervisorError(403, "research-supervisor-local-credential-required");
      }
      return services.supervisor.handleSupervisorReport({ body: request.body, ...actor(request) });
    }));

  return services.collaboration;
}
