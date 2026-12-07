/**
 * Tenure-persistent, cross-plan Research Mainline & Progress Supervisor service.
 *
 * Key invariants:
 * - Default-on for adopted workspaces with an active tenure; one persistent
 *   `research-mainline-supervisor` session per tenure across Plan 1..Plan N.
 * - Replaced ONLY when the Main Agent changes (`tenureId` changes) or detaches.
 * - Exempt from Multi-Agent concurrency slots and child auto-retirement.
 * - Hot-resident during active work, idle cold-hibernation (`--session` resume)
 *   to protect host RAM, plus periodic re-check timers for external waits (HPC).
 * - High-frequency decision-layer oversight (new Plan dispatch, task receipts,
 *   periodic in-flight checks, user prompts, turn_settled Objective Action Diff).
 * - Dialogue-first stall diagnosis with 3-round lip-service auto-fuse (never
 *   reflexively triggers `ask_user`) and mutual exclusion with `pi-goal-hermes`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { SUPERVISOR_ROLE, researchProvenanceOf, isPersistentSupervisorProvenance } from './research-session-service.mjs';

export const SUPERVISOR_SCHEMA = 'pi-research-supervisor.v1';
export const SUPERVISOR_STATUSES = Object.freeze([
  'provisioning', 'monitoring', 'standby', 'hibernated',
  'waiting_external', 'escalated', 'stalled', 'retired', 'disabled',
]);
export const SUPERVISOR_DIAGNOSIS_CATEGORIES = Object.freeze([
  'ON_TRACK', 'GOAL_COMPLETED', 'SELF_STOPPED', 'RESOURCE_EXTERNAL_WAIT',
  'RESOURCE_HARD_BLOCK', 'CHARTER_DRIFT_BY_USER', 'METHOD_DEADLOCK',
  'CAPABILITY_REPLAN', 'MAIN_ASSERTED_COMPLETE', 'LIP_SERVICE_STALL',
]);

const DEFAULT_IDLE_HIBERNATE_MS = Number(process.env.PI_SUPERVISOR_IDLE_HIBERNATE_MS) || 30 * 60_000;
const DEFAULT_EXTERNAL_WAIT_HIBERNATE_MS = Number(process.env.PI_SUPERVISOR_EXTERNAL_HIBERNATE_MS) || 2 * 60_000;
const DEFAULT_PERIODIC_CHECK_MS = Number(process.env.PI_SUPERVISOR_PERIODIC_CHECK_MS) || 6 * 60_000;
const DEFAULT_EXTERNAL_WAIT_MINUTES = 20;
const MIN_EXTERNAL_WAIT_MINUTES = 5;
const MAX_EXTERNAL_WAIT_MINUTES = 60;
const SPAWN_RETRY_COOLDOWN_MS = 30_000;
const DELIVERY_RETRY_MS = 30_000;
const MAX_PENDING_EVENTS = 16;
const MAX_HISTORY_ITEMS = 20;
const MAX_STALL_ROUNDS = 3;

const LIVE_STATUSES = new Set(['active', 'idle', 'streaming']);
const ENDED_STATUSES = new Set(['ended', 'closed', 'archived']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const copy = value => structuredClone(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const localOwner = value => {
  try {
    const [iss, sub] = JSON.parse(value);
    return (iss === 'host' && sub === 'inert-operator') || (iss === 'urn:pi-dashboard:local-operator' && sub === 'local-operator');
  } catch { return false; }
};
const normalizedOwner = value => localOwner(value) ? '["host","inert-operator"]' : value;
const scopeKey = input => sha(JSON.stringify([input.cwd, normalizedOwner(input.ownerKey)]));
const safeStr = (value, max = 2000) => typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, max) : '';

export class ResearchSupervisorError extends Error {
  constructor(statusCode, code) {
    super(code);
    this.name = 'ResearchSupervisorError';
    this.statusCode = statusCode;
    this.code = code;
  }
}
const fail = (statusCode, code) => { throw new ResearchSupervisorError(statusCode, code); };

export function createResearchSupervisorStore(directory) {
  function root() {
    const resolved = path.resolve(directory);
    let cursor = path.parse(resolved).root;
    for (const part of resolved.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, part);
      if (!fs.existsSync(cursor)) fs.mkdirSync(cursor, { mode: 0o700 });
      const stat = fs.lstatSync(cursor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail(503, 'research-supervisor-store-unsafe');
    }
    fs.chmodSync(resolved, 0o700);
    return resolved;
  }
  return {
    readAll() {
      const dir = root();
      return fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024) fail(503, 'research-supervisor-store-unsafe');
        let row;
        try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(503, 'research-supervisor-store-invalid'); }
        if (!object(row) || row.schema !== SUPERVISOR_SCHEMA || typeof row.cwd !== 'string' || typeof row.ownerKey !== 'string' || !object(row.tenures) || `${scopeKey(row)}.json` !== name) {
          fail(503, 'research-supervisor-store-invalid');
        }
        return row;
      });
    },
    write(row) {
      const dir = root();
      const file = path.join(dir, `${scopeKey(row)}.json`);
      const temporary = `${file}.tmp`;
      for (const candidate of [file, temporary]) {
        if (fs.existsSync(candidate) && fs.lstatSync(candidate).isSymbolicLink()) fail(503, 'research-supervisor-store-unsafe');
      }
      const data = JSON.stringify(row);
      if (Buffer.byteLength(data) > 4 * 1024 * 1024) fail(503, 'research-supervisor-store-capacity');
      const fd = fs.openSync(temporary, 'w', 0o600);
      try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
      const parent = fs.openSync(dir, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    },
  };
}

function buildInitialSupervisorTask(tenureId, mainSessionId) {
  return [
    `Maintain continuous cross-plan mainline & progress supervision for Main Agent ${mainSessionId} (tenure ${tenureId}).`,
    'Monitor state.json 《目标与约束》, stage rules, active Plans/dispatchers, user prompts, and Objective Action Diffs.',
    'Prioritize communication with the Main Agent and Plan dispatchers; inquire directly with suspicious leaf agents first and escalate ONLY to the Main Agent for final decisions.',
    'Diagnose stalls via dialogue BEFORE ever suggesting ask_user; enforce commitment-receipt checks on zero-progress/lip-service turns; audit constraints under full-access (Policy A for stale charter clauses); apply 4-step Assumption Audit & Reframing for tunnel vision; trigger Deep Re-Plan on ultra-hard bottlenecks.',
  ].join(' ');
}

function defaultTenureRecord(tenureId, mainSessionId, nowIso) {
  return {
    tenureId,
    mainSessionId,
    supervisorSessionId: null,
    supervisorSessionFile: null,
    spawnToken: null,
    requestId: `supervisor-${tenureId}`,
    status: 'provisioning',
    createdAt: nowIso,
    updatedAt: nowIso,
    lastEventAt: nowIso,
    lastWakeAt: null,
    lastCheckAt: null,
    lastHibernatedAt: null,
    nextExternalCheckAt: null,
    externalWaitReason: null,
    externalCheckIntervalMs: DEFAULT_EXTERNAL_WAIT_MINUTES * 60_000,
    activeGoalHermes: false,
    lastUserPromptAt: null,
    lastUserPromptExcerpt: null,
    lastSubstantiveProgressAt: null,
    stallTracker: {
      stallKey: null,
      consecutiveNoProgressRounds: 0,
      fused: false,
      fusedReason: null,
      lastProbeAt: null,
      lastActionDiff: null,
    },
    diagnosis: null,
    pendingEvents: [],
    history: [],
    lastDeliveryPromptId: null,
    lastDeliverySentAt: null,
  };
}

function formatEventBundle(record, events) {
  const lines = [
    `[mainline-supervisor-wakeup tenure=${record.tenureId} main=${record.mainSessionId}]`,
    'You are receiving structured Harness supervision events. Inspect current state (research_dispatch action="status", .pi/research-loop/state.json, progress docs) as needed, act per the Persistent Supervisor Protocol, and ALWAYS record your updated assessment via mainline_supervision action="report_state".',
  ];
  if (record.diagnosis?.category) {
    lines.push(`Last recorded diagnosis: ${record.diagnosis.category} (${record.diagnosis.updatedAt}) — ${record.diagnosis.summary}`);
  }
  if (record.history?.length) {
    const recent = record.history.slice(-4).map(h => `- [${h.at}] ${h.category}: ${h.summary}`);
    lines.push('Recent cross-plan supervision memory:', ...recent);
  }
  lines.push(`Events (${events.length}):`);
  for (const ev of events) {
    lines.push(`--- EVENT ${ev.kind} (${ev.at}) ---`);
    lines.push(JSON.stringify(ev.data).slice(0, 1800));
  }
  return lines.join('\n').slice(0, 7500);
}

export function createResearchSupervisorService(deps) {
  const now = deps.now ?? (() => new Date());
  const mint = deps.mintId ?? randomUUID;
  const idleHibernateMs = deps.idleHibernateMs ?? DEFAULT_IDLE_HIBERNATE_MS;
  const externalWaitHibernateMs = deps.externalWaitHibernateMs ?? DEFAULT_EXTERNAL_WAIT_HIBERNATE_MS;
  const periodicCheckMs = deps.periodicCheckMs ?? DEFAULT_PERIODIC_CHECK_MS;
  const autoProvision = deps.autoProvision !== false;

  const states = new Map((deps.store?.readAll() ?? []).map(row => [scopeKey(row), copy(row)]));
  const inFlightProvision = new Map();
  const inFlightWake = new Map();
  const inFlightHibernate = new Set();
  const lastProvisionFailureAt = new Map();
  let disposed = false;

  const at = () => now().toISOString();
  const nowMs = () => now().getTime();
  const freshState = scope => ({
    schema: SUPERVISOR_SCHEMA,
    cwd: scope.cwd,
    ownerKey: normalizedOwner(scope.ownerKey),
    revision: 0,
    enabled: true,
    tenures: {},
    updatedAt: at(),
  });
  const getState = scope => states.get(scopeKey(scope)) ?? null;
  const ensureState = scope => {
    const key = scopeKey(scope);
    let state = states.get(key);
    if (!state) {
      state = freshState(scope);
      states.set(key, state);
    }
    return state;
  };
  const saveState = state => {
    const next = copy({ ...state, revision: (state.revision ?? 0) + 1, updatedAt: at() });
    deps.store?.write(next);
    states.set(scopeKey(next), next);
    return next;
  };

  function allKnownSessions() {
    const live = deps.listSessions?.() ?? [];
    const hist = deps.history?.() ?? [];
    const seen = new Set();
    const out = [];
    for (const row of [...live, ...hist]) {
      if (!row?.id || seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  }

  function findSupervisorSession(record, cwd) {
    const rows = allKnownSessions();
    if (record.supervisorSessionId) {
      const direct = rows.find(row => row.id === record.supervisorSessionId);
      if (direct) return direct;
    }
    if (record.spawnToken) {
      const byToken = rows.find(row => researchProvenanceOf(row)?.spawnToken === record.spawnToken);
      if (byToken) return byToken;
    }
    return rows.find(row => {
      const p = researchProvenanceOf(row);
      return isPersistentSupervisorProvenance(p)
        && p.workflowCwd === cwd
        && p.parentSessionId === record.mainSessionId
        && p.tenureId === record.tenureId;
    }) ?? null;
  }

  function syncSessionIdentity(state, record) {
    const found = findSupervisorSession(record, state.cwd);
    if (!found) return null;
    let changed = false;
    if (record.supervisorSessionId !== found.id) { record.supervisorSessionId = found.id; changed = true; }
    if (found.sessionFile && record.supervisorSessionFile !== found.sessionFile) { record.supervisorSessionFile = found.sessionFile; changed = true; }
    const p = researchProvenanceOf(found);
    if (p?.spawnToken && record.spawnToken !== p.spawnToken) { record.spawnToken = p.spawnToken; changed = true; }
    if (LIVE_STATUSES.has(found.status) && record.status === 'provisioning') {
      record.status = record.pendingEvents.length ? 'monitoring' : 'standby';
      changed = true;
    }
    if (LIVE_STATUSES.has(found.status) && record.status === 'hibernated') {
      record.status = record.pendingEvents.length ? 'monitoring' : 'standby';
      changed = true;
    }
    if (changed) {
      record.updatedAt = at();
      saveState(state);
    }
    return found;
  }

  function isSupervisorLive(session) {
    if (!session || !LIVE_STATUSES.has(session.status)) return false;
    if (deps.isSessionProcessGone?.(session.id)) return false;
    return true;
  }

  function isSupervisorIdleForHibernation(session) {
    if (!session || !isSupervisorLive(session)) return false;
    if (session.status !== 'idle' && session.status !== 'active') return false;
    if (session.currentTool != null || session.compacting === true) return false;
    if ((session.pendingQueues?.steering?.length ?? 0) > 0) return false;
    if ((session.pendingQueues?.followUp?.length ?? 0) > 0) return false;
    if (deps.hasPendingUiRequest?.(session.id)) return false;
    if (deps.hasPendingPromptRequests?.(session.id)) return false;
    if (deps.hasSubscriber?.(session.id)) return false;
    if (deps.hasOpenRequests?.(session.id)) return false;
    return true;
  }

  function locateRecordBySessionId(sessionId) {
    if (!sessionId) return null;
    for (const state of states.values()) {
      for (const record of Object.values(state.tenures)) {
        if (record.supervisorSessionId === sessionId) return { state, record };
      }
    }
    return null;
  }

  function isActivePersistentSupervisor(sessionId) {
    const hit = locateRecordBySessionId(sessionId);
    if (hit && hit.record.status !== 'retired' && hit.record.status !== 'disabled') return true;
    const row = deps.getSession?.(sessionId) ?? deps.history?.().find(item => item.id === sessionId);
    const p = researchProvenanceOf(row);
    if (!isPersistentSupervisorProvenance(p)) return false;
    const activeTenures = deps.listActiveTenures?.() ?? [];
    if (!activeTenures.length) return true;
    return activeTenures.some(t => t.tenureId === p.tenureId && t.mainSessionId === p.parentSessionId);
  }

  function isHibernatedSupervisor(sessionId) {
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return false;
    const { record } = hit;
    if (record.status === 'retired' || record.status === 'disabled') return false;
    if (record.status === 'hibernated') return true;
    const row = deps.getSession?.(sessionId);
    if (!row || ENDED_STATUSES.has(row.status) || deps.isSessionProcessGone?.(sessionId)) {
      return !!record.supervisorSessionFile;
    }
    return false;
  }

  function enqueueEvent(state, record, kind, data, { wake = true } = {}) {
    if (record.status === 'retired' || state.enabled === false) return false;
    const event = { id: `sup-ev-${mint().slice(0, 12)}`, kind, at: at(), data };
    record.pendingEvents = [...(record.pendingEvents ?? []), event].slice(-MAX_PENDING_EVENTS);
    record.lastEventAt = event.at;
    record.updatedAt = event.at;
    if (wake && record.status !== 'hibernated' && record.status !== 'provisioning' && record.status !== 'stalled') {
      record.status = 'monitoring';
    }
    saveState(state);
    return true;
  }

  function resetStallTracker(record, { clearCompletedDiagnosis = false } = {}) {
    record.stallTracker = {
      ...(record.stallTracker ?? {}),
      stallKey: null,
      consecutiveNoProgressRounds: 0,
      fused: false,
      fusedReason: null,
      lastProbeAt: null,
    };
    if (record.status === 'stalled') record.status = 'standby';
    if (clearCompletedDiagnosis && record.diagnosis && ['GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE', 'LIP_SERVICE_STALL'].includes(record.diagnosis.category)) {
      record.diagnosis = null;
    }
  }

  async function ensureForTenure({ cwd, ownerKey, tenureId, mainSessionId }) {
    if (disposed || !autoProvision || !cwd || !ownerKey || !tenureId || !mainSessionId) return null;
    const state = ensureState({ cwd, ownerKey });
    if (state.enabled === false) return null;
    let record = state.tenures[tenureId];
    if (!record) {
      record = defaultTenureRecord(tenureId, mainSessionId, at());
      state.tenures[tenureId] = record;
      saveState(state);
    }
    if (record.status === 'retired' || record.status === 'disabled') return record;
    const existing = syncSessionIdentity(state, record);
    if (existing) return record;

    const mainSession = deps.getSession?.(mainSessionId);
    if (!mainSession || !LIVE_STATUSES.has(mainSession.status)) return record;

    const provisionKey = `${scopeKey(state)}:${tenureId}`;
    if (inFlightProvision.has(provisionKey)) return record;
    const lastFail = lastProvisionFailureAt.get(provisionKey);
    if (lastFail && nowMs() - lastFail < SPAWN_RETRY_COOLDOWN_MS) return record;

    const principal = deps.principalForSession?.(mainSession) ?? mainSession.principalOwner ?? null;
    const task = buildInitialSupervisorTask(tenureId, mainSessionId);
    const promise = (async () => {
      try {
        const receipt = await deps.createSession({
          body: {
            parentSessionId: mainSessionId,
            role: SUPERVISOR_ROLE,
            stage: '2-experiment',
            readOnly: true,
            requestId: record.requestId,
            task,
          },
          principal,
          expiresAt: null,
        });
        if (receipt?.spawnToken) record.spawnToken = receipt.spawnToken;
        if (receipt?.sessionId) record.supervisorSessionId = receipt.sessionId;
        record.status = receipt?.registration === 'registered' ? 'standby' : 'provisioning';
        record.updatedAt = at();
        saveState(state);
        syncSessionIdentity(state, record);
      } catch {
        lastProvisionFailureAt.set(provisionKey, nowMs());
      } finally {
        inFlightProvision.delete(provisionKey);
      }
    })();
    inFlightProvision.set(provisionKey, promise);
    await promise;
    return state.tenures[tenureId];
  }

  async function retireSupervisorProcess(sessionId) {
    if (!sessionId) return;
    const row = deps.getSession?.(sessionId);
    if (!row || ENDED_STATUSES.has(row.status)) return;
    try { deps.markManualClose?.(sessionId); } catch { /* best-effort */ }
    try { deps.sendShutdownHint?.(sessionId); } catch { /* best-effort */ }
    if (deps.terminateSession) {
      try { await deps.terminateSession(sessionId, { graceMs: 2500, verifyIdentity: true, stampManualClose: true }); }
      catch { /* best-effort */ }
    }
  }

  async function onTenureChanged({ cwd, ownerKey, previousTenureId, nextTenureId, nextMainSessionId }) {
    if (disposed || !cwd || !ownerKey) return;
    const state = ensureState({ cwd, ownerKey });
    if (previousTenureId && state.tenures[previousTenureId]) {
      const prev = state.tenures[previousTenureId];
      const supId = prev.supervisorSessionId ?? findSupervisorSession(prev, cwd)?.id ?? null;
      prev.status = 'retired';
      prev.pendingEvents = [];
      prev.nextExternalCheckAt = null;
      prev.updatedAt = at();
      saveState(state);
      if (supId) await retireSupervisorProcess(supId);
    }
    if (nextTenureId && nextMainSessionId && state.enabled !== false) {
      await ensureForTenure({ cwd, ownerKey, tenureId: nextTenureId, mainSessionId: nextMainSessionId });
    }
  }

  async function wakeSupervisor(sessionId, reason = 'event') {
    if (disposed || !sessionId) return false;
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return false;
    const { state, record } = hit;
    if (record.status === 'retired' || state.enabled === false) return false;
    const session = syncSessionIdentity(state, record);
    if (isSupervisorLive(session)) return true;
    if (!deps.resumeSession || !record.supervisorSessionFile) return false;
    if (inFlightWake.has(sessionId)) return inFlightWake.get(sessionId);
    const promise = (async () => {
      try {
        const resumed = await deps.resumeSession(
          { id: sessionId, cwd: state.cwd, sessionFile: record.supervisorSessionFile },
          ...(record.spawnToken ? [{ spawnToken: record.spawnToken }] : []),
        );
        if (resumed?.success === true) {
          record.status = 'monitoring';
          record.lastWakeAt = at();
          record.updatedAt = record.lastWakeAt;
          saveState(state);
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        inFlightWake.delete(sessionId);
      }
    })();
    inFlightWake.set(sessionId, promise);
    return promise;
  }

  async function deliverPendingForRecord(state, record) {
    if (disposed || state.enabled === false || record.status === 'retired' || !record.pendingEvents?.length) return;
    const session = syncSessionIdentity(state, record);
    if (!session) {
      await ensureForTenure({ cwd: state.cwd, ownerKey: state.ownerKey, tenureId: record.tenureId, mainSessionId: record.mainSessionId });
      return;
    }
    if (!isSupervisorLive(session)) {
      await wakeSupervisor(session.id, 'pending-events');
      return;
    }
    if (!deps.notifyParent) return;
    if (record.lastDeliverySentAt && nowMs() - Date.parse(record.lastDeliverySentAt) < DELIVERY_RETRY_MS) return;

    const events = [...record.pendingEvents];
    const promptId = `research-supervisor-ev-${sha(events.map(e => e.id).join(',')).slice(0, 32)}`;
    const text = formatEventBundle(record, events);
    const sent = await deps.notifyParent(session.id, text, promptId);
    if (sent) {
      record.lastDeliveryPromptId = promptId;
      record.lastDeliverySentAt = at();
      record.lastWakeAt = record.lastDeliverySentAt;
      record.pendingEvents = [];
      if (record.status === 'standby' || record.status === 'hibernated' || record.status === 'waiting_external') {
        record.status = 'monitoring';
      }
      record.updatedAt = at();
      saveState(state);
    }
  }

  async function maybeHibernateRecord(state, record) {
    if (disposed || !record.supervisorSessionId || inFlightHibernate.has(record.supervisorSessionId)) return;
    if (['provisioning', 'hibernated', 'retired', 'disabled'].includes(record.status)) return;
    if (record.pendingEvents?.length > 0) return;

    const session = syncSessionIdentity(state, record);
    if (!isSupervisorIdleForHibernation(session)) return;

    const lastActivityMs = Math.max(
      Date.parse(record.lastEventAt ?? 0) || 0,
      Date.parse(record.lastWakeAt ?? 0) || 0,
      Date.parse(record.lastCheckAt ?? 0) || 0,
      Date.parse(record.createdAt ?? 0) || 0,
    );
    const idleForMs = nowMs() - lastActivityMs;

    let shouldHibernate = false;
    if (record.status === 'waiting_external' && record.nextExternalCheckAt) {
      const remainingMs = Date.parse(record.nextExternalCheckAt) - nowMs();
      if (remainingMs > 3 * 60_000 && idleForMs >= externalWaitHibernateMs) shouldHibernate = true;
    } else if (idleForMs >= idleHibernateMs) {
      shouldHibernate = true;
    }
    if (!shouldHibernate) return;

    const supId = session.id;
    inFlightHibernate.add(supId);
    try {
      await retireSupervisorProcess(supId);
      record.status = 'hibernated';
      record.lastHibernatedAt = at();
      record.updatedAt = record.lastHibernatedAt;
      saveState(state);
    } finally {
      inFlightHibernate.delete(supId);
    }
  }

  function findCurrentTenureForScope(scope) {
    const active = deps.listActiveTenures?.() ?? [];
    const key = scopeKey(scope);
    return active.find(t => scopeKey(t) === key) ?? null;
  }

  function onPlanDispatched({ scope, plan, parentSessionId, parentRole }) {
    if (disposed || !scope?.cwd || !scope?.ownerKey || !plan?.tenureId) return;
    const state = ensureState(scope);
    if (state.enabled === false) return;
    const tenure = findCurrentTenureForScope(scope);
    const mainSessionId = tenure?.mainSessionId ?? plan.rootSessionId ?? parentSessionId;
    const record = state.tenures[plan.tenureId] ?? (state.tenures[plan.tenureId] = defaultTenureRecord(plan.tenureId, mainSessionId, at()));
    resetStallTracker(record, { clearCompletedDiagnosis: true });
    record.lastSubstantiveProgressAt = at();
    enqueueEvent(state, record, 'plan_dispatched', {
      planId: plan.id,
      clientPlanId: plan.clientPlanId ?? null,
      parentSessionId,
      parentRole: parentRole ?? (parentSessionId === mainSessionId ? 'main' : 'coordinator'),
      tasks: (plan.tasks ?? []).slice(0, 16).map(t => ({
        id: t.id, role: t.role, stage: t.stage, status: t.status,
        task: safeStr(t.task, 240), dependsOn: t.dependsOn ?? [],
      })),
    });
  }

  function onTaskReceipt({ scope, plan, task, status, summary }) {
    if (disposed || !scope?.cwd || !scope?.ownerKey || !plan?.tenureId) return;
    const state = getState(scope);
    const record = state?.tenures?.[plan.tenureId];
    if (!state || !record || state.enabled === false || record.status === 'retired') return;
    resetStallTracker(record, { clearCompletedDiagnosis: false });
    record.lastSubstantiveProgressAt = at();
    enqueueEvent(state, record, 'task_receipt', {
      planId: plan.id,
      parentSessionId: plan.parentSessionId,
      taskId: task?.id,
      role: task?.role,
      sessionId: task?.sessionId ?? null,
      status,
      summary: safeStr(summary, 500),
    });
  }

  function onFindingPublished({ scope, finding }) {
    if (disposed || !scope?.cwd || !scope?.ownerKey || !finding) return;
    const tenure = findCurrentTenureForScope(scope);
    if (!tenure) return;
    const state = getState(scope);
    const record = state?.tenures?.[tenure.tenureId];
    if (!state || !record || state.enabled === false || record.status === 'retired') return;
    record.lastEventAt = at();
    if (['dead-end', 'open-question', 'conclusion'].includes(finding.category)) {
      enqueueEvent(state, record, 'finding_published', {
        category: finding.category,
        title: safeStr(finding.title, 160),
        summary: safeStr(finding.summary, 400),
        from: finding.from ?? null,
        sourceRole: finding.sourceRole ?? null,
      });
    } else {
      saveState(state);
    }
  }

  async function handleExtensionEvent({ body, principal, expiresAt }) {
    if (disposed) fail(503, 'research-supervisor-closed');
    if (!object(body) || !ID.test(body.sessionId ?? '') || !['session_start', 'user_prompt', 'turn_settled', 'checkpoint'].includes(body.eventType)) {
      fail(400, 'research-supervisor-event-invalid');
    }
    const verified = await deps.authorize({ sessionId: body.sessionId, principal, expiresAt });
    const scope = { cwd: verified.cwd, ownerKey: verified.ownerKey };
    const tenure = findCurrentTenureForScope(scope);
    if (!tenure) {
      return { status: 'ok', persistentSupervisorActive: false, supervision: null };
    }
    const callerProv = researchProvenanceOf(verified.parent);
    if (isPersistentSupervisorProvenance(callerProv)) {
      return { status: 'ok', persistentSupervisorActive: true, isSupervisorSelf: true, supervision: snapshotForScope(scope, tenure.tenureId) };
    }

    const state = ensureState(scope);
    if (state.enabled === false) {
      return { status: 'ok', persistentSupervisorActive: false, supervision: snapshotForScope(scope, tenure.tenureId) };
    }
    let record = state.tenures[tenure.tenureId];
    if (!record) {
      record = await ensureForTenure({ cwd: scope.cwd, ownerKey: scope.ownerKey, tenureId: tenure.tenureId, mainSessionId: tenure.mainSessionId });
    }
    if (!record) return { status: 'ok', persistentSupervisorActive: false, supervision: null };
    syncSessionIdentity(state, record);

    const payload = object(body.payload) ? body.payload : {};
    const isMainCaller = verified.parent.id === tenure.mainSessionId;
    if (typeof payload.goalHermesActive === 'boolean' && isMainCaller) {
      record.activeGoalHermes = payload.goalHermesActive;
    }

    if (body.eventType === 'session_start') {
      record.updatedAt = at();
      saveState(state);
      void ensureForTenure({ cwd: scope.cwd, ownerKey: scope.ownerKey, tenureId: tenure.tenureId, mainSessionId: tenure.mainSessionId }).catch(() => {});
      return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
    }

    if (body.eventType === 'checkpoint') {
      enqueueEvent(state, record, 'checkpoint', {
        sessionId: verified.parent.id,
        stageId: safeStr(payload.stageId, 128),
        kind: safeStr(payload.kind, 64),
      });
      void deliverPendingForRecord(state, record).catch(() => {});
      return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
    }

    if (body.eventType === 'user_prompt' && isMainCaller) {
      const excerpt = safeStr(payload.promptExcerpt, 800).trim();
      if (/^\[(?:research_communication|research_dispatch|mainline-supervision|mainline-supervisor-wakeup)\b/.test(excerpt)) {
        return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
      }
      const hadStop = payload.hadUserStopIntent === true;
      record.lastUserPromptAt = at();
      record.lastUserPromptExcerpt = excerpt;
      record.nextExternalCheckAt = null;
      resetStallTracker(record, { clearCompletedDiagnosis: true });
      if (!hadStop && excerpt.length >= 8) {
        enqueueEvent(state, record, 'user_prompt', {
          mainSessionId: verified.parent.id,
          promptExcerpt: excerpt,
          goalHermesActive: record.activeGoalHermes,
        });
        void deliverPendingForRecord(state, record).catch(() => {});
      } else {
        saveState(state);
      }
      return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
    }

    if (body.eventType === 'turn_settled' && isMainCaller) {
      const diff = object(payload.actionDiff) ? payload.actionDiff : {};
      const substantive = Number.isInteger(diff.substantiveActions) ? diff.substantiveActions : 0;
      const askedUser = diff.askedUser === true;
      const hadStop = diff.hadUserStopIntent === true;
      const pendingChildren = payload.pendingChildren === true || deps.hasActivePlans?.(verified.parent.id, tenure.tenureId) === true;
      const tunnelVision = object(diff.tunnelVisionSignal) ? diff.tunnelVisionSignal : null;

      record.stallTracker ??= { stallKey: null, consecutiveNoProgressRounds: 0, fused: false, fusedReason: null, lastProbeAt: null, lastActionDiff: null };
      record.stallTracker.lastActionDiff = {
        substantiveActions: substantive,
        dispatchedPlans: Array.isArray(diff.dispatchedPlans) ? diff.dispatchedPlans.slice(0, 8) : [],
        executedCommands: Array.isArray(diff.executedCommands) ? diff.executedCommands.slice(0, 8) : [],
        modifiedCodeOrDataFiles: Array.isArray(diff.modifiedCodeOrDataFiles) ? diff.modifiedCodeOrDataFiles.slice(0, 16) : [],
        modifiedDocOrNoteFiles: Array.isArray(diff.modifiedDocOrNoteFiles) ? diff.modifiedDocOrNoteFiles.slice(0, 16) : [],
        readOnlyCalls: Number.isInteger(diff.readOnlyCalls) ? diff.readOnlyCalls : 0,
        askedUser,
        errorCount: Number.isInteger(diff.errorCount) ? diff.errorCount : 0,
        repeatedErrorSignature: safeStr(diff.repeatedErrorSignature, 240) || null,
        tunnelVisionSignal: tunnelVision,
        lastAssistantSummary: safeStr(diff.lastAssistantSummary, 1200),
      };

      if (tunnelVision) {
        enqueueEvent(state, record, 'tunnel_vision', {
          mainSessionId: verified.parent.id,
          tunnelVisionSignal: tunnelVision,
          actionDiff: record.stallTracker.lastActionDiff,
          guidance: 'Detected repeated error loop / local assumption trap. Apply 4-step Assumption Audit & Reframing (surface hidden premise -> minimal falsification check -> reframe from mainline -> audit next Plan).',
        });
        void deliverPendingForRecord(state, record).catch(() => {});
      }

      if (substantive > 0) {
        resetStallTracker(record, { clearCompletedDiagnosis: false });
        record.lastSubstantiveProgressAt = at();
        saveState(state);
        return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
      }

      // Substantive actions === 0 on turn_settled: check exemptions before stall diagnosis.
      const settledDiagnosisQuiet = record.diagnosis && ['GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE', 'RESOURCE_EXTERNAL_WAIT', 'RESOURCE_HARD_BLOCK'].includes(record.diagnosis.category)
        && (!record.lastUserPromptAt || Date.parse(record.diagnosis.updatedAt) >= Date.parse(record.lastUserPromptAt));

      if (record.activeGoalHermes || pendingChildren || askedUser || hadStop || settledDiagnosisQuiet || record.stallTracker.fused) {
        record.updatedAt = at();
        saveState(state);
        return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
      }

      const stallKey = `${record.lastUserPromptAt ?? 'init'}:${record.lastSubstantiveProgressAt ?? 'none'}`;
      if (record.stallTracker.stallKey !== stallKey) {
        record.stallTracker.stallKey = stallKey;
        record.stallTracker.consecutiveNoProgressRounds = 0;
        record.stallTracker.fused = false;
        record.stallTracker.fusedReason = null;
      }
      record.stallTracker.consecutiveNoProgressRounds += 1;
      const round = record.stallTracker.consecutiveNoProgressRounds;
      record.stallTracker.lastProbeAt = at();

      if (round > MAX_STALL_ROUNDS) {
        record.stallTracker.fused = true;
        record.stallTracker.fusedReason = `连续 ${MAX_STALL_ROUNDS} 轮诊断与核销后主会话仍无实质执行动作（仅口头回复或修改进度笔记），已自动熔断续推，等待新变化或人工接管。`;
        record.status = 'stalled';
        record.diagnosis = {
          category: 'LIP_SERVICE_STALL',
          summary: record.stallTracker.fusedReason,
          evidence: record.stallTracker.lastActionDiff.modifiedDocOrNoteFiles ?? [],
          updatedAt: at(),
          nextAction: '等待用户输入或新任务变化解锁，或由用户在 Dashboard 接管。',
          targetSessionIds: [verified.parent.id],
        };
        record.history = [...(record.history ?? []), { at: at(), category: 'LIP_SERVICE_STALL', summary: record.stallTracker.fusedReason }].slice(-MAX_HISTORY_ITEMS);
        saveState(state);
        return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
      }

      const eventKind = round === 1 ? 'stall_check' : round === 2 ? 'lip_service_alert' : 'final_escalation';
      enqueueEvent(state, record, eventKind, {
        round,
        maxRounds: MAX_STALL_ROUNDS,
        mainSessionId: verified.parent.id,
        actionDiff: record.stallTracker.lastActionDiff,
        guidance: round === 1
          ? 'Main Agent settled with 0 substantive actions and no pending children. Communicate with Main Agent FIRST to diagnose whether GOAL_COMPLETED, SELF_STOPPED, RESOURCE_EXTERNAL_WAIT, RESOURCE_HARD_BLOCK, CHARTER_DRIFT_BY_USER, or METHOD_DEADLOCK. Do NOT suggest ask_user by default.'
          : round === 2
          ? 'LIP-SERVICE RECEIPT: Main Agent again completed a turn with substantiveActions=0 (no code/data edit, no real execution command, no research_dispatch). Confront Main Agent with this exact Action Diff receipt, uncover any hidden hesitation/stale constraint, and demand an immediate minimal verifiable step or research_dispatch delegation.'
          : 'FINAL ESCALATION ROUND (3/3): Last attempt before auto-fuse. Push a concrete minimal ice-breaker or Deep Re-Plan if ultra-hard, or confirm legitimate completion/external-wait via report_state.',
      });
      void deliverPendingForRecord(state, record).catch(() => {});
    }

    return { status: 'ok', persistentSupervisorActive: true, supervision: snapshotForScope(scope, tenure.tenureId) };
  }

  async function handleSupervisorReport({ body, principal, expiresAt }) {
    if (disposed) fail(503, 'research-supervisor-closed');
    if (!object(body) || !ID.test(body.sessionId ?? '')) fail(400, 'research-supervisor-report-invalid');
    if (!SUPERVISOR_DIAGNOSIS_CATEGORIES.includes(body.category)) fail(400, 'research-supervisor-category-invalid');
    const summary = safeStr(body.summary, 2000).trim();
    if (!summary) fail(400, 'research-supervisor-summary-required');

    const verified = await deps.authorize({ sessionId: body.sessionId, principal, expiresAt });
    const prov = researchProvenanceOf(verified.parent);
    if (!isPersistentSupervisorProvenance(prov)) fail(403, 'research-supervisor-only');

    const scope = { cwd: verified.cwd, ownerKey: verified.ownerKey };
    const state = ensureState(scope);
    const tenureId = prov.tenureId;
    const record = state.tenures[tenureId] ?? (state.tenures[tenureId] = defaultTenureRecord(tenureId, prov.parentSessionId, at()));
    syncSessionIdentity(state, record);

    const evidence = Array.isArray(body.evidence)
      ? body.evidence.filter(e => typeof e === 'string' && e.trim()).map(e => safeStr(e, 512)).slice(0, 16)
      : [];
    const targetSessionIds = Array.isArray(body.targetSessionIds)
      ? body.targetSessionIds.filter(id => typeof id === 'string' && ID.test(id)).slice(0, 16)
      : [];
    const nextAction = safeStr(body.nextAction, 500).trim() || null;
    const timestamp = at();

    record.diagnosis = {
      category: body.category,
      summary,
      evidence,
      updatedAt: timestamp,
      nextAction,
      targetSessionIds,
    };
    record.lastCheckAt = timestamp;
    record.updatedAt = timestamp;
    record.history = [...(record.history ?? []), { at: timestamp, category: body.category, summary: summary.slice(0, 280) }].slice(-MAX_HISTORY_ITEMS);

    if (body.category === 'RESOURCE_EXTERNAL_WAIT') {
      const mins = Number.isFinite(body.externalWaitMinutes)
        ? Math.max(MIN_EXTERNAL_WAIT_MINUTES, Math.min(MAX_EXTERNAL_WAIT_MINUTES, Math.round(body.externalWaitMinutes)))
        : DEFAULT_EXTERNAL_WAIT_MINUTES;
      record.externalCheckIntervalMs = mins * 60_000;
      record.nextExternalCheckAt = new Date(nowMs() + record.externalCheckIntervalMs).toISOString();
      record.externalWaitReason = safeStr(body.externalWaitReason, 400).trim() || summary.slice(0, 240);
      record.status = 'waiting_external';
      resetStallTracker(record, { clearCompletedDiagnosis: false });
    } else if (['ON_TRACK', 'GOAL_COMPLETED', 'MAIN_ASSERTED_COMPLETE'].includes(body.category)) {
      record.nextExternalCheckAt = null;
      record.externalWaitReason = null;
      record.status = 'standby';
      resetStallTracker(record, { clearCompletedDiagnosis: false });
    } else if (body.category === 'LIP_SERVICE_STALL' && body.fused === true) {
      record.stallTracker.fused = true;
      record.stallTracker.fusedReason = summary;
      record.status = 'stalled';
    } else if (['RESOURCE_HARD_BLOCK', 'METHOD_DEADLOCK', 'CHARTER_DRIFT_BY_USER', 'CAPABILITY_REPLAN'].includes(body.category)) {
      record.nextExternalCheckAt = null;
      record.status = 'escalated';
    } else {
      record.status = 'monitoring';
    }

    saveState(state);
    return { status: 'ok', supervision: snapshotForScope(scope, tenureId) };
  }

  function snapshotForScope(scope, currentTenureId = null) {
    if (!scope?.cwd || !scope?.ownerKey) return null;
    const state = getState(scope);
    if (!state) return null;
    const tenureId = currentTenureId ?? Object.keys(state.tenures).find(id => state.tenures[id]?.status !== 'retired') ?? null;
    const record = tenureId ? state.tenures[tenureId] : null;
    if (!record) {
      return {
        enabled: state.enabled !== false,
        tenureId: null,
        mainSessionId: null,
        supervisorSessionId: null,
        status: state.enabled === false ? 'disabled' : 'standby',
        activeGoalHermes: false,
        lastEventAt: null,
        lastCheckAt: null,
        lastHibernatedAt: null,
        nextExternalCheckAt: null,
        externalWaitReason: null,
        stallRounds: 0,
        fused: false,
        fusedReason: null,
        diagnosis: null,
        historyCount: 0,
      };
    }
    syncSessionIdentity(state, record);
    return {
      enabled: state.enabled !== false,
      tenureId: record.tenureId,
      mainSessionId: record.mainSessionId,
      supervisorSessionId: record.supervisorSessionId,
      status: state.enabled === false ? 'disabled' : record.status,
      activeGoalHermes: record.activeGoalHermes === true,
      lastEventAt: record.lastEventAt ?? null,
      lastCheckAt: record.lastCheckAt ?? null,
      lastHibernatedAt: record.lastHibernatedAt ?? null,
      nextExternalCheckAt: record.nextExternalCheckAt ?? null,
      externalWaitReason: record.externalWaitReason ?? null,
      stallRounds: record.stallTracker?.consecutiveNoProgressRounds ?? 0,
      fused: record.stallTracker?.fused === true,
      fusedReason: record.stallTracker?.fusedReason ?? null,
      diagnosis: record.diagnosis ? copy(record.diagnosis) : null,
      historyCount: record.history?.length ?? 0,
    };
  }

  async function tick() {
    if (disposed) return;
    const hasTenureSource = typeof deps.listActiveTenures === 'function';
    const activeTenures = hasTenureSource ? (deps.listActiveTenures() ?? []) : [];
    const activeKeys = new Set(activeTenures.map(t => `${scopeKey(t)}:${t.tenureId}`));

    // 1. Default-on auto-provisioning for all active tenures in adopted workspaces.
    for (const tenure of activeTenures) {
      if (tenure.adopted === false) continue;
      try { await ensureForTenure(tenure); } catch { /* best-effort */ }
    }

    // 2. Reconcile timers, deliveries, retirements, and cold hibernation.
    for (const state of [...states.values()]) {
      for (const record of Object.values(state.tenures)) {
        if (record.status === 'retired' || state.enabled === false) continue;
        const key = `${scopeKey(state)}:${record.tenureId}`;
        if (hasTenureSource && !activeKeys.has(key)) {
          // Tenure is no longer current (switched or detached): retire old supervisor.
          const supId = record.supervisorSessionId ?? findSupervisorSession(record, state.cwd)?.id ?? null;
          record.status = 'retired';
          record.pendingEvents = [];
          record.nextExternalCheckAt = null;
          record.updatedAt = at();
          saveState(state);
          if (supId) await retireSupervisorProcess(supId);
          continue;
        }

        // External wait scheduled re-check (e.g., HPC compute queue check).
        if (record.nextExternalCheckAt && nowMs() >= Date.parse(record.nextExternalCheckAt)) {
          record.nextExternalCheckAt = null;
          enqueueEvent(state, record, 'external_wait_recheck', {
            mainSessionId: record.mainSessionId,
            externalWaitReason: record.externalWaitReason,
            guidance: 'Scheduled external-wait re-check triggered. Coordinate with Main Agent to verify external/HPC progress, continue parallel or follow-up work if ready, or reschedule RESOURCE_EXTERNAL_WAIT if still running.',
          });
        }

        // Periodic in-flight progress check while plans are actively running.
        const hasActivePlans = deps.hasActivePlans?.(record.mainSessionId, record.tenureId) === true;
        if (hasActivePlans && record.pendingEvents.length === 0) {
          const lastCheckMs = Math.max(Date.parse(record.lastCheckAt ?? 0) || 0, Date.parse(record.lastWakeAt ?? 0) || 0, Date.parse(record.createdAt ?? 0) || 0);
          if (nowMs() - lastCheckMs >= periodicCheckMs) {
            enqueueEvent(state, record, 'periodic_progress_check', {
              mainSessionId: record.mainSessionId,
              guidance: 'Periodic in-flight check (active Plans running). Call research_dispatch action="status" to verify active Plan dispatchers and tasks stay aligned with 《目标与约束》. Stay silent toward Main Agent if ON_TRACK.',
            });
          }
        }

        // Deliver any queued events (auto-waking hibernated supervisor if needed).
        if (record.pendingEvents.length > 0) {
          await deliverPendingForRecord(state, record);
        } else {
          await maybeHibernateRecord(state, record);
        }
      }
    }
  }

  function acknowledgeReceipt(sessionId, promptId) {
    const hit = locateRecordBySessionId(sessionId);
    if (!hit) return;
    const { state, record } = hit;
    if (record.lastDeliveryPromptId === promptId) {
      record.lastDeliverySentAt = null;
      record.updatedAt = at();
      saveState(state);
    }
  }

  function dispose() {
    disposed = true;
    inFlightProvision.clear();
    inFlightWake.clear();
    inFlightHibernate.clear();
  }

  return {
    ensureForTenure,
    onTenureChanged,
    onPlanDispatched,
    onTaskReceipt,
    onFindingPublished,
    handleExtensionEvent,
    handleSupervisorReport,
    wakeSupervisor,
    isHibernatedSupervisor,
    isActivePersistentSupervisor,
    snapshotForScope,
    acknowledgeReceipt,
    tick,
    dispose,
  };
}
