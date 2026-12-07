/**
 * Loopback telemetry bridge between Pi extensions (`mainline-supervision`) and
 * the Research Host persistent supervisor API, plus fail-safe `pi-goal-hermes`
 * active-loop detection and persistent-supervisor session identity detection.
 */
import {
  readDashboardLocalAuth,
  readBoundedJson,
} from '../../research-loop/src/workbench-session-tool.mjs';
import {
  inspectWorkbenchRecordContext,
} from '../../research-loop/src/workbench-context.mjs';

const LOCAL_TOKEN_HEADER = 'x-pi-local-token';
const EVENT_PATH = '/api/res-workflow/supervision/event';
const REPORT_STATE_PATH = '/api/res-workflow/supervision/report-state';
const STATUS_PATH = '/api/res-workflow/supervision';
const GOAL_HERMES_CUSTOM_TYPE = 'pi-goal-hermes:state';
const SUPERVISOR_ROLE = 'research-mainline-supervisor';
const MAX_RESPONSE_BYTES = 128 * 1024;
const POST_TIMEOUT_MS = 5_000;
const GET_TIMEOUT_MS = 3_000;

const isLoopbackHost = host =>
  host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Scans the current Pi session branch backwards for `pi-goal-hermes:state`.
 * Handles both the native nested `{ goal: PiLocalGoalState }` shape and flat
 * `{ status, goal }` test fixtures. Never throws.
 */
export function detectGoalHermesState(ctx) {
  const empty = { active: false, status: null, goal: null };
  try {
    const manager = ctx?.sessionManager;
    if (!manager) return empty;
    let entries;
    if (typeof manager.getBranch === 'function') {
      try { entries = manager.getBranch(); } catch { /* fallback below */ }
    }
    if (!Array.isArray(entries) && typeof manager.getEntries === 'function') {
      entries = manager.getEntries();
    }
    if (!Array.isArray(entries) || entries.length === 0) return empty;

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (!entry || entry.type !== 'custom' || entry.customType !== GOAL_HERMES_CUSTOM_TYPE) continue;
      const raw = entry.data;
      if (!isObject(raw)) continue;
      const state = isObject(raw.goal) ? raw.goal : raw;
      const status = typeof state.status === 'string' ? state.status : null;
      const goalText = typeof state.goal === 'string' ? state.goal.slice(0, 240) : null;
      if (status === 'cleared') {
        return { active: false, status: 'cleared', goal: null };
      }
      return {
        active: status === 'active',
        status,
        goal: goalText,
      };
    }
    return empty;
  } catch {
    return empty;
  }
}

/**
 * Returns true iff the current Pi session is the tenure-persistent
 * `research-mainline-supervisor` formal session (not a dispatcher-scoped task).
 * Never throws.
 */
export function isPersistentSupervisorSession(ctx, options = {}) {
  try {
    const inspect = options.inspectContext ?? inspectWorkbenchRecordContext;
    const inspected = inspect(ctx, options.contextOptions);
    if (!isObject(inspected)) return false;
    const context = inspected.status === 'ready'
      ? inspected.context
      : (inspected.status === undefined ? inspected : null);
    const rs = context?.researchSession;
    return isObject(rs)
      && rs.role === SUPERVISOR_ROLE
      && !rs.dispatchId
      && !rs.taskId
      && rs.dispatcherManaged !== true;
  } catch {
    return false;
  }
}

function resolveLoopbackAuth({ resolveAuth, authOptions } = {}) {
  const auth = typeof resolveAuth === 'function'
    ? resolveAuth()
    : readDashboardLocalAuth(authOptions);
  if (!isObject(auth) || typeof auth.baseUrl !== 'string' || typeof auth.token !== 'string' || !auth.token) {
    return null;
  }
  const base = new URL(auth.baseUrl);
  if ((base.protocol !== 'http:' && base.protocol !== 'https:') || !isLoopbackHost(base.hostname)) {
    return null;
  }
  return { baseUrl: auth.baseUrl, token: auth.token };
}

async function parseJsonSafe(response) {
  if (!response) return null;
  if (typeof response.text === 'function' || response.body) {
    return readBoundedJson(response, MAX_RESPONSE_BYTES);
  }
  if (typeof response.json === 'function') {
    return response.json();
  }
  return null;
}

/**
 * Best-effort POST to `/api/res-workflow/supervision/event`.
 * Fail-open: returns `{ ok: false, error }` on any failure, never throws.
 */
export async function postSupervisionEvent({
  ctx,
  eventType,
  payload,
  fetchImpl = globalThis.fetch,
  authOptions,
  resolveAuth,
  timeoutMs = POST_TIMEOUT_MS,
} = {}) {
  try {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, error: 'missing-session-id' };
    }
    if (typeof eventType !== 'string' || !eventType) {
      return { ok: false, error: 'missing-event-type' };
    }
    const auth = resolveLoopbackAuth({ resolveAuth, authOptions });
    if (!auth) return { ok: false, error: 'auth-unavailable' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' };

    const target = new URL(EVENT_PATH, auth.baseUrl);
    if (!isLoopbackHost(target.hostname)) return { ok: false, error: 'destination-not-loopback' };

    const response = await fetchImpl(target, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        [LOCAL_TOKEN_HEADER]: auth.token,
      },
      body: JSON.stringify({
        sessionId,
        eventType,
        payload: isObject(payload) ? payload : {},
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let data = null;
    try { data = await parseJsonSafe(response); } catch { /* handled below */ }
    if (!response?.ok) {
      return {
        ok: false,
        status: response?.status ?? 0,
        error: (isObject(data) && (data.code || data.error)) || 'http-error',
        data,
      };
    }
    return {
      ...(isObject(data) ? data : {}),
      ok: true,
      data,
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.name === 'TimeoutError' ? 'timeout' : 'bridge-unavailable',
    };
  }
}

/**
 * POST to `/api/res-workflow/supervision/report-state` from the persistent
 * supervisor session. Always binds `sessionId` from `ctx`, never from `report`.
 */
export async function postSupervisorReportState({
  ctx,
  report,
  fetchImpl = globalThis.fetch,
  authOptions,
  resolveAuth,
  timeoutMs = POST_TIMEOUT_MS,
} = {}) {
  try {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (typeof sessionId !== 'string' || !sessionId) {
      return { ok: false, error: 'missing-session-id' };
    }
    const auth = resolveLoopbackAuth({ resolveAuth, authOptions });
    if (!auth) return { ok: false, error: 'auth-unavailable' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' };

    const target = new URL(REPORT_STATE_PATH, auth.baseUrl);
    if (!isLoopbackHost(target.hostname)) return { ok: false, error: 'destination-not-loopback' };

    const safeReport = isObject(report) ? { ...report } : {};
    delete safeReport.sessionId;

    const response = await fetchImpl(target, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        [LOCAL_TOKEN_HEADER]: auth.token,
      },
      body: JSON.stringify({
        ...safeReport,
        sessionId,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let data = null;
    try { data = await parseJsonSafe(response); } catch { /* handled below */ }
    if (!response?.ok) {
      return {
        ok: false,
        status: response?.status ?? 0,
        error: (isObject(data) && (data.code || data.error)) || 'http-error',
        data,
      };
    }
    return {
      ...(isObject(data) ? data : {}),
      ok: true,
      data,
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.name === 'TimeoutError' ? 'timeout' : 'bridge-unavailable',
    };
  }
}

/**
 * Best-effort GET `/api/res-workflow/supervision?cwd=<encoded>` (3s timeout, fail-open).
 */
export async function fetchSupervisionStatus({
  ctx,
  cwd,
  fetchImpl = globalThis.fetch,
  authOptions,
  resolveAuth,
  timeoutMs = GET_TIMEOUT_MS,
} = {}) {
  try {
    const targetCwd = typeof cwd === 'string' && cwd ? cwd : ctx?.cwd;
    if (typeof targetCwd !== 'string' || !targetCwd) {
      return { ok: false, error: 'missing-cwd' };
    }
    const auth = resolveLoopbackAuth({ resolveAuth, authOptions });
    if (!auth) return { ok: false, error: 'auth-unavailable' };
    if (typeof fetchImpl !== 'function') return { ok: false, error: 'fetch-unavailable' };

    const target = new URL(`${STATUS_PATH}?cwd=${encodeURIComponent(targetCwd)}`, auth.baseUrl);
    if (!isLoopbackHost(target.hostname)) return { ok: false, error: 'destination-not-loopback' };

    const response = await fetchImpl(target, {
      method: 'GET',
      redirect: 'error',
      headers: {
        [LOCAL_TOKEN_HEADER]: auth.token,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    let data = null;
    try { data = await parseJsonSafe(response); } catch { /* handled below */ }
    if (!response?.ok) {
      return {
        ok: false,
        status: response?.status ?? 0,
        error: (isObject(data) && (data.code || data.error)) || 'http-error',
        data,
      };
    }
    return {
      ...(isObject(data) ? data : {}),
      ok: true,
      data,
    };
  } catch (error) {
    return {
      ok: false,
      error: error?.name === 'TimeoutError' ? 'timeout' : 'bridge-unavailable',
    };
  }
}
