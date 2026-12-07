/** Model-facing dispatch receipts. Full records stay in the durable ledger. */
import { createHash } from 'node:crypto';
export const DISPATCH_CONTEXT_BYTES = 8 * 1024;
export const DISPATCH_DETAIL_BYTES = 16 * 1024;

const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const text = value => typeof value === 'string' ? value : '';
const list = value => Array.isArray(value) ? value : [];

function clip(value, maximum) {
  const original = text(value);
  let output = '';
  for (const character of original) {
    if (Buffer.byteLength(JSON.stringify(output + character), 'utf8') > maximum) break;
    output += character;
  }
  return { text: output, truncated: output.length !== original.length };
}

const identifier = value => clip(value, 180).text;
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
function registrationOf(task) {
  if (task?.processUnconfirmed === true || task?.status === 'recovery-required') return 'unknown';
  if (SESSION_ID.test(task?.sessionId ?? '') && typeof task?.registeredAt === 'string'
      && Number.isFinite(Date.parse(task.registeredAt))) return 'registered';
  if (['launching', 'running'].includes(task?.status)) return 'pending';
  return 'not-started';
}
const countsOf = tasks => {
  const counts = { total: tasks.length, completed: 0, failed: 0, blocked: 0, active: 0, queued: 0 };
  for (const task of tasks) {
    if (['completed', 'failed', 'blocked', 'queued'].includes(task?.status)) counts[task.status]++;
    else counts.active++;
  }
  return counts;
};

function selectedPlans(snapshot, params) {
  const plans = list(snapshot.plans);
  if (!params.planId) return plans;
  return plans.filter(plan => plan?.id === params.planId || plan?.clientPlanId === params.planId);
}

/** Explicit detail pages never silently truncate the authoritative record. */
function detailPage(snapshot, params) {
  const plans = selectedPlans(snapshot, params);
  let source, sourceKind;
  if (params.taskId === 'self' && !params.planId) {
    if (snapshot.brief || snapshot.assignment) source = { brief: snapshot.brief ?? null,
      assignment: snapshot.assignment ? { planId: snapshot.assignment.planId, taskId: snapshot.assignment.taskId,
        status: snapshot.assignment.status, error: snapshot.assignment.error,
        dependencyIds: list(snapshot.assignment.dependencies).map(row => row.id) } : null };
    sourceKind = 'own-assignment';
  } else if (params.taskId) {
    const matches = plans.flatMap(plan => list(plan.tasks).filter(task => task?.id === params.taskId)
      .map(task => ({ planId: plan.id, task })));
    const dependencies = !params.planId || params.planId === snapshot.assignment?.planId
      ? list(snapshot.assignment?.dependencies).filter(task => task?.id === params.taskId) : [];
    if (matches.length + dependencies.length === 1) {
      source = matches[0] ?? { dependency: dependencies[0] };
      sourceKind = matches.length ? 'task' : 'dependency';
    }
  } else if (params.planId && plans.length === 1) {
    source = plans[0]; sourceKind = 'plan';
  }
  if (!source) return { status: 'blocked', tool: 'research_dispatch', error: 'research-dispatch-detail-target-required', hint: 'Specify planId and taskId, a direct dependency taskId, or taskId:self for your original assignment.' };

  const serialized = JSON.stringify(source);
  const recordHash = createHash('sha256').update(serialized).digest('hex');
  const requested = params.offset ?? 0;
  if (!Number.isSafeInteger(requested) || requested < 0 || requested > serialized.length) {
    return { status: 'blocked', tool: 'research_dispatch', error: 'research-dispatch-detail-offset-invalid' };
  }
  if ((requested > 0 && params.recordHash !== recordHash) || (params.recordHash && params.recordHash !== recordHash)) {
    return { status: 'blocked', tool: 'research_dispatch', error: 'research-dispatch-detail-record-changed',
      hint: 'Do not concatenate pages from different records. Restart with offset:0 and no recordHash, then carry the returned recordHash on every continuation.' };
  }
  const page = { status: 'ok', tool: 'research_dispatch', view: 'detail', source: sourceKind,
    planId: params.planId ?? null, taskId: params.taskId ?? null, offset: requested,
    recordHash, totalCharacters: serialized.length, nextOffset: null, complete: false, content: '',
    hint: 'content is a page of the authoritative JSON record. Continue at nextOffset with the same recordHash when present; do not infer omitted evidence.' };
  let low = requested, high = serialized.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...page, content: serialized.slice(requested, middle), nextOffset: middle };
    if (bytes(candidate) <= DISPATCH_DETAIL_BYTES - 16) low = middle;
    else high = middle - 1;
  }
  // Avoid splitting a UTF-16 surrogate pair between independently valid pages.
  if (low < serialized.length && low > requested && /[\uD800-\uDBFF]/.test(serialized[low - 1]) && /[\uDC00-\uDFFF]/.test(serialized[low])) low--;
  page.content = serialized.slice(requested, low);
  page.complete = low === serialized.length;
  page.nextOffset = page.complete ? null : low;
  return page;
}

/** Compact, bounded overview. Failure counts survive even when detail is omitted. */
export function projectDispatchContext(snapshot, params = {}) {
  if (!object(snapshot)) return { status: 'blocked', error: 'research-dispatch-invalid-response' };
  if (params.view === 'detail') return detailPage(snapshot, params);
  const plans = selectedPlans(snapshot, params);
  const allTasks = plans.flatMap(plan => list(plan.tasks));
  const projection = {
    status: snapshot.status, tool: 'research_dispatch', sessionId: identifier(snapshot.sessionId), action: params.action ?? 'status', view: 'summary',
    collaborator: !!snapshot.collaborator, decisionRequired: !!snapshot.decisionRequired,
    childrenPending: !!snapshot.childrenPending, declaredTasks: snapshot.declaredTasks ?? 0,
    counts: countsOf(allTasks), planCount: plans.length, plans: [], omittedPlans: 0,
    peers: [], omittedPeers: list(snapshot.peers).length + (Number.isSafeInteger(snapshot.omittedPeers) && snapshot.omittedPeers > 0 ? snapshot.omittedPeers : 0),
    crossPlanPeers: [], omittedCrossPlanPeers: list(snapshot.crossPlanPeers).length + (Number.isSafeInteger(snapshot.omittedCrossPlanPeers) && snapshot.omittedCrossPlanPeers > 0 ? snapshot.omittedCrossPlanPeers : 0),
    hint: 'Execution details remain in child sessions and evidence files. Do not poll or repeat delegated work. For evidence use status with view:detail, planId/taskId and nextOffset; use taskId:self for the original assignment.'
  };
  if (Number.isSafeInteger(snapshot.planHistory?.total) && Number.isSafeInteger(snapshot.planHistory?.shown)) {
    projection.planHistory = { total: snapshot.planHistory.total, shown: snapshot.planHistory.shown, counts: {} };
    for (const key of ['total', 'completed', 'failed', 'blocked', 'active', 'queued']) {
      const value = snapshot.planHistory.counts?.[key];
      if (Number.isSafeInteger(value) && value >= 0) projection.planHistory.counts[key] = value;
    }
    if (snapshot.planHistory.total > snapshot.planHistory.shown) projection.hint += ' Old plan bodies are omitted from this snapshot; planHistory counts still include their outcomes. Fetch an older plan explicitly by planId.';
  }
  if (snapshot.atomicReason) projection.atomicReason = clip(snapshot.atomicReason, 360).text;
  if (snapshot.assignment) {
    const assignment = snapshot.assignment;
    projection.assignment = { planId: identifier(assignment.planId), taskId: identifier(assignment.taskId),
      status: identifier(assignment.status), error: identifier(assignment.error),
      dependencyIds: list(assignment.dependencies).map(row => identifier(row?.id)),
      hasOriginalBrief: !!snapshot.brief };
  }
  const withEvidence = params.action === undefined || params.action === 'status';
  // Most recent plans first; terminal counts include every plan in scope.
  for (const plan of [...plans].reverse()) {
    const tasks = list(plan.tasks), row = { id: identifier(plan?.id), mode: plan?.mode === 'delegate' ? 'delegate' : 'tasks',
      status: identifier(plan?.status), schedulingPaused: plan?.schedulingPaused === true,
      error: identifier(plan?.error), counts: countsOf(tasks), tasks: [], omittedTasks: tasks.length };
    projection.plans.push(row);
    if (bytes(projection) > DISPATCH_CONTEXT_BYTES) { projection.plans.pop(); projection.omittedPlans++; continue; }
    if (!withEvidence && !params.planId) continue; // Only acknowledge child identities for a named plan.
    const ordered = [...tasks].sort((a, b) => Number(['failed', 'blocked'].includes(b?.status)) - Number(['failed', 'blocked'].includes(a?.status)));
    for (const task of ordered) {
      const receipt = { id: identifier(task?.id), status: identifier(task?.status), role: identifier(task?.role),
        registration: registrationOf(task) };
      if (SESSION_ID.test(task?.sessionId ?? '')) receipt.sessionId = task.sessionId;
      if (receipt.registration === 'registered') receipt.registeredAt = task.registeredAt;
      if (task?.processUnconfirmed === true) receipt.processUnconfirmed = true;
      if (task?.waitingReason) receipt.waitingReason = identifier(task.waitingReason);
      if (task?.error) receipt.error = identifier(task.error);
      if (withEvidence) {
        const preview = clip(task?.summary, plan?.mode === 'delegate' ? 2400 : 600);
        if (preview.text) { receipt.summary = preview.text; receipt.summaryTruncated = preview.truncated; }
        const evidence = list(task?.evidence).filter(file => typeof file === 'string');
        receipt.evidence = evidence.filter(file => bytes(file) <= 300).slice(0, 3);
        receipt.omittedEvidence = evidence.length - receipt.evidence.length;
      }
      row.tasks.push(receipt); row.omittedTasks--;
      if (bytes(projection) > DISPATCH_CONTEXT_BYTES) { row.tasks.pop(); row.omittedTasks++; }
    }
  }
  // Assignment and plan receipts take priority over the optional peer roster.
  for (const peer of list(snapshot.peers).slice(0, 32)) {
    const state = ['in_progress', 'queued', 'ended'].includes(peer?.state) ? peer.state : 'ended';
    const dependsOn = Array.isArray(peer?.dependsOn) ? peer.dependsOn.filter(id => typeof id === 'string' && id.trim()).slice(0, 12).map(identifier) : [];
    const commHint = typeof peer?.commHint === 'string' && peer.commHint.trim() ? clip(peer.commHint.trim(), 240).text : '';
    const row = {
      taskId: identifier(peer?.taskId), role: identifier(peer?.role), stage: identifier(peer?.stage),
      state, rawStatus: identifier(peer?.rawStatus), waitingReason: peer?.waitingReason ? identifier(peer.waitingReason) : null,
      registration: identifier(peer?.registration), sessionId: SESSION_ID.test(peer?.sessionId ?? '') ? peer.sessionId : null,
      communicatable: { message: state === 'in_progress' ? true : state === 'queued' ? 'deferred' : false, request: state === 'in_progress' },
      ...(dependsOn.length ? { dependsOn } : {}),
      ...(commHint ? { commHint } : {}),
    };
    projection.peers.push(row);
    projection.omittedPeers--;
    if (bytes(projection) > DISPATCH_CONTEXT_BYTES) { projection.peers.pop(); projection.omittedPeers++; }
  }
  for (const peer of list(snapshot.crossPlanPeers).slice(0, 32)) {
    const state = ['in_progress', 'queued', 'ended'].includes(peer?.state) ? peer.state : 'ended';
    const commHint = typeof peer?.commHint === 'string' && peer.commHint.trim() ? clip(peer.commHint.trim(), 240).text : '';
    const row = {
      planId: peer?.planId ? identifier(peer.planId) : null,
      taskId: peer?.taskId ? identifier(peer.taskId) : null,
      role: identifier(peer?.role), stage: identifier(peer?.stage),
      state, rawStatus: identifier(peer?.rawStatus), waitingReason: peer?.waitingReason ? identifier(peer.waitingReason) : null,
      registration: identifier(peer?.registration), sessionId: SESSION_ID.test(peer?.sessionId ?? '') ? peer.sessionId : null,
      communicatable: { message: state === 'in_progress' ? true : state === 'queued' ? 'deferred' : false, request: state === 'in_progress' },
      ...(commHint ? { commHint } : {}),
    };
    projection.crossPlanPeers.push(row);
    projection.omittedCrossPlanPeers--;
    if (bytes(projection) > DISPATCH_CONTEXT_BYTES) { projection.crossPlanPeers.pop(); projection.omittedCrossPlanPeers++; }
  }
  // Malformed upstream metadata is still unable to blow up the model result.
  if (bytes(projection) > DISPATCH_CONTEXT_BYTES) {
    return { status: 'blocked', tool: 'research_dispatch', error: 'research-dispatch-summary-metadata-too-large',
      counts: projection.counts, childrenPending: projection.childrenPending, hint: 'Inspect one named plan or task using a detail page.' };
  }
  return projection;
}

export function dispatchContextBytes(value) { return bytes(value); }
