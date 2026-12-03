import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchDispatchService, RESEARCH_DISPATCH_LIMITS } from '../research-dispatch-service.mjs';
import { ResearchSessionError } from '../research-session-service.mjs';
import { projectDispatchContext } from '../../../releases/harness-0.20-ee2e0e0/extensions/research-loop/src/dispatch-context.mjs';
import { mergeDelegationEventRestrictions } from '../../../releases/harness-0.20-ee2e0e0/extensions/research-loop/src/delegation-policy.mjs';

const scope = { cwd: '/synthetic/project', ownerKey: 'owner', adoptionId: 'adopt-' + 'a'.repeat(24), charterHash: 'sha256:' + 'b'.repeat(64) };
function fixture(overrides = {}) {
  const rows = [{ id: 'lead', cwd: scope.cwd, status: 'idle' }], records = new Map(), notifications = [];
  let memory = true, launches = 0, transport = true;
  let milliseconds = Date.parse('2026-11-13T00:00:00Z');
  const deps = {
    store: { readAll: () => [...records.values()], write: row => records.set(row.id, structuredClone(row)) },
    getSession: id => rows.find(row => row.id === id), listSessions: () => rows,
    authorize: async ({ sessionId }) => ({ ...scope, parent: rows.find(row => row.id === sessionId) }),
    beforeLaunch() { if (!memory) throw new ResearchSessionError(409, 'research-session-resource-budget-unavailable'); },
    createSession: async ({ body }) => {
      const id = 'worker-' + ++launches, spawnToken = 'token-' + launches;
      rows.push({ id, cwd: scope.cwd, status: 'idle', researchSession: { ...scope, workflowCwd: scope.cwd,
        requestId: body.requestId, spawnToken, parentSessionId: body.parentSessionId, rootSessionId: 'lead', depth: 1 } });
      return { spawnToken };
    },
    releaseSession() {}, notifyParent: async (...args) => { notifications.push(args); return transport; },
    now: () => new Date(milliseconds),
    ...overrides,
  };
  let service = createResearchDispatchService(deps);
  return { rows, records, notifications, call: body => service.handle({ body }), tick: () => service.tick(),
    ack: (...args) => service.acknowledgeReceipt(...args), advance: () => { milliseconds += 31_000; },
    transport: value => { transport = value; },
    restart: () => { service.dispose(); service = createResearchDispatchService(deps); },
    memory: value => { memory = value; }, launches: () => launches };
}
const task = id => ({ id, role: 'research-worker', stage: '2-experiment', task: 'Synthetic assigned question ' + id });

for (const previous of ['ended', 'archived', 'archived-transcript', 'stale-active']) {
  test(`reopen waits for the original ${previous} worker to register before delivering its instruction`, async () => {
    const history = [], resumes = [];
    let processGone = false;
    const f = fixture({
      history: () => history,
      isSessionProcessGone: () => processGone,
      resumeSession: async (session, options) => { resumes.push([session.id, options.spawnToken]); return { success: true }; },
    });
    const lead = { sessionId: 'lead', planId: 'branch' };
    await f.call({ ...lead, action: 'plan', tasks: [task('one')] });
    const worker = f.rows[1];
    await f.call({ sessionId: worker.id, action: 'report', status: 'blocked', summary: 'Waiting for input' });
    worker.status = previous === 'stale-active' ? 'active' : 'ended';
    processGone = true;
    worker.sessionFile = '/synthetic/worker.jsonl';
    if (previous.startsWith('archived')) {
      const { status, researchSession, ...row } = worker;
      history.push({ ...row, archivedAt: Date.now(), pluginRefs: { 'res-workflow': { researchSession } } });
      if (previous === 'archived') f.rows.pop();
      else delete worker.sessionFile;
    }
    const reopen = { ...lead, action: 'reopen', taskId: 'one', reason: 'Use the corrected input' };
    const read = async () => (await f.call({ ...lead, action: 'status' })).plans[0].tasks[0];
    const reopened = (await f.call(reopen)).plans[0].tasks[0];
    assert.deepEqual(resumes, [[worker.id, 'token-1']]);
    assert.equal(reopened.status, 'launching');
    const promptId = reopened.pendingReopenPrompt.promptId;
    f.advance();
    await f.call(reopen);
    assert.equal((await read()).reopenResuming, true);
    assert.equal(resumes.length, 1);
    assert.equal(f.notifications.some(([, , id]) => id === promptId), false);
    if (previous === 'archived') f.rows.push(worker);
    processGone = false;
    worker.status = 'idle';
    worker.nativeRegistrationConfirmed = false;
    await f.tick();
    assert.equal((await read()).reopenResuming, true);
    assert.equal(f.notifications.some(([, , id]) => id === promptId), false);
    worker.nativeRegistrationConfirmed = true;
    f.transport(false);
    await f.tick();
    assert.equal((await read()).pendingReopenPrompt.promptId, promptId);
    f.transport(true);
    const running = await read();
    assert.equal(running.status, 'running');
    assert.equal(running.reopenResuming, undefined);
    assert.equal(running.pendingReopenPrompt.promptId, promptId);
    assert.ok(f.notifications.some(([to, body, id]) => to === worker.id && id === promptId && body.includes(reopen.reason)));
    await f.ack('lead', promptId);
    f.restart();
    f.advance();
    const sent = f.notifications.length;
    await f.tick();
    assert.deepEqual(f.notifications.slice(sent).map(([to, , id]) => [to, id]), [[worker.id, promptId]]);
    await f.ack(worker.id, promptId);
    assert.equal((await read()).pendingReopenPrompt, undefined);
    await f.call({ sessionId: worker.id, action: 'report', status: 'completed', summary: 'Verified' });
    assert.equal((await read()).status, 'completed');
    assert.equal(f.launches(), 1);
  });
}

for (const throws of [false, true]) {
  test(`unsuccessful resume (${throws ? 'throw' : 'spawn rejection'}) restores the receipt and releases admission`, async () => {
    let failResume = true;
    const releases = [], cleared = [];
    const f = fixture({
      releaseSession: token => releases.push(token),
      clearTerminalReport: token => cleared.push(token),
      resumeSession: async () => {
        if (throws && failResume) throw new Error('keeper unavailable');
        return { success: !failResume };
      },
    });
    const lead = { sessionId: 'lead', planId: 'branch' };
    await f.call({ ...lead, action: 'plan', tasks: [task('one')] });
    await f.call({ sessionId: 'worker-1', action: 'report', status: 'blocked', summary: 'Prior receipt' });
    Object.assign(f.rows[1], { status: 'ended', sessionFile: '/synthetic/history.jsonl' });
    const reopen = { ...lead, action: 'reopen', taskId: 'one', reason: 'Retry' };
    await assert.rejects(f.call(reopen), { statusCode: 502, code: 'research-dispatch-reopen-resume-failed' });
    const [plan] = (await f.call({ ...lead, action: 'status' })).plans;
    assert.equal(plan.status, 'blocked');
    assert.equal(plan.tasks[0].status, 'blocked');
    assert.equal(plan.tasks[0].summary, 'Prior receipt');
    assert.equal(plan.tasks[0].pendingReopenPrompt, undefined);
    assert.deepEqual(releases, ['token-1', 'token-1']);
    assert.deepEqual(cleared, []);
    failResume = false;
    assert.equal((await f.call(reopen)).plans[0].tasks[0].status, 'launching');
    assert.deepEqual(cleared, ['token-1']);
  });
}

for (const outcome of ['completed', 'failed', 'blocked']) {
  test(`cancelling the remaining nested work preserves a child's ${outcome} outcome`, async () => {
    const f = fixture();
    await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks: [task('branch')] });
    const branch = { sessionId: 'worker-1', planId: 'nested' };
    await f.call({ ...branch, action: 'plan', tasks: [task('one'), task('two')], concurrency: 1 });
    f.memory(false);
    await f.call({ sessionId: 'worker-2', action: 'report', status: outcome, summary: 'First task result' });
    const report = { sessionId: branch.sessionId, action: 'report', status: 'completed', summary: 'Finished locally' };
    const unresolved = { statusCode: 409, code: 'research-dispatch-child-failure-unresolved' };
    await assert.rejects(f.call(report), unresolved);
    const [plan] = (await f.call({ ...branch, action: 'cancel', reason: 'Handle the rest locally' })).plans;
    assert.equal(plan.tasks[0].status, outcome);
    assert.equal(plan.tasks[1].error, 'research-dispatch-cancelled');
    if (outcome === 'completed') assert.equal((await f.call(report)).assignment.status, 'completed');
    else await assert.rejects(f.call(report), unresolved);
  });
}

test('reopening one cancelled task preserves its cancelled siblings when the branch reports', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks: [task('branch')] });
  const branch = { sessionId: 'worker-1', planId: 'nested' };
  f.memory(false);
  await f.call({ ...branch, action: 'plan', tasks: [task('one'), task('two')] });
  await f.call({ ...branch, action: 'cancel', reason: 'Proceed locally' });
  f.memory(true);
  await f.call({ ...branch, action: 'reopen', taskId: 'one' });
  await f.call({ sessionId: 'worker-2', action: 'report', status: 'completed', summary: 'Verified the source' });
  const result = await f.call({ sessionId: branch.sessionId, action: 'report', status: 'completed', summary: 'Both sources checked' });
  assert.equal(result.assignment.status, 'completed');
  assert.equal(result.plans[0].error, 'research-dispatch-cancelled');
  assert.equal(result.plans[0].tasks[0].status, 'completed');
});

test('a stale completed plan summary cannot hide a persisted failed task', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks: [task('branch')] });
  await f.call({ sessionId: 'worker-1', action: 'plan', planId: 'nested', tasks: [task('one')] });
  await f.call({ sessionId: 'worker-2', action: 'report', status: 'failed', summary: 'Invalid input' });
  const nested = [...f.records.values()].find(plan => plan.clientPlanId === 'nested');
  nested.status = 'completed';
  f.restart();
  await assert.rejects(f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Branch complete' }),
    { statusCode: 409, code: 'research-dispatch-child-failure-unresolved' });
});
for (const hook of ['beforeLaunch', 'createSession']) {
  test(`global capacity refusal during ${hook} leaves a retryable queued task`, async () => {
    const f = fixture({ [hook]() { throw new ResearchSessionError(409, 'research-session-capacity-limit'); } });
    const result = await f.call({ sessionId: 'lead', action: 'plan', planId: 'at-capacity', tasks: [task('leaf')] });
    const [leaf] = result.plans[0].tasks;
    assert.equal(leaf.status, 'queued');
    assert.equal(leaf.waitingReason, 'capacity');
    assert.equal(leaf.error, undefined);
    assert.equal(leaf.launchedAt, undefined);
  });
}
test('one completed child signals its parent before the rest of the plan finishes', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'early-result', tasks: [task('one'), task('two')], concurrency: 2 });
  assert.equal(f.notifications.length, 0);
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Evidence ready for verification', evidence: ['results/one.json'] });
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0][0], 'lead');
  assert.match(f.notifications[0][1], /completed/);
  assert.match(f.notifications[0][2], /^research-dispatch-receipt-dispatch-[a-f0-9]{40}$/);
  const id = f.notifications[0][2];
  f.restart(); f.advance(); await f.tick();
  assert.equal(f.notifications.length, 2);
  assert.equal(f.notifications[1][2], id, 'retry keeps the receipt identity');
  await f.ack('other-parent', id);
  f.advance(); await f.tick(); assert.equal(f.notifications.length, 3);
  await f.ack('lead', id);
  f.restart(); f.advance(); await f.tick(); assert.equal(f.notifications.length, 3);
});

test('native delivery acknowledgement settles a task; the final plan uses one combined signal', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'combined-result', tasks: [task('one'), task('two')], concurrency: 2 });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'One delivered', evidence: [] });
  await f.ack('lead', f.notifications[0][2]);
  await f.call({ sessionId: 'lead', action: 'status' });
  f.restart(); f.advance(); await f.tick(); assert.equal(f.notifications.length, 1);
  await f.call({ sessionId: 'worker-2', action: 'report', status: 'completed', summary: 'Two delivered', evidence: [] });
  assert.equal(f.notifications.length, 2, 'one final plan signal covers the last task');
  const finalId = f.notifications[1][2];
  await f.ack('lead', finalId);
  f.restart(); f.advance(); await f.tick(); assert.equal(f.notifications.length, 2);
});
test('a failed child is actionable before unrelated queued work has completed', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'early-failure', tasks: [task('one'), task('two'), task('three')], concurrency: 1 });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'failed', summary: 'Scoped input is unusable', evidence: ['results/error.json'] });
  assert.equal(f.notifications.length, 1);
  assert.match(f.notifications[0][1], /failed/);
  assert.equal(f.launches(), 2, 'independent work advances without the lead polling');
});
test('child prose stays in tool results and cannot tighten the lead delegation policy', async () => {
  const f = fixture();
  const summary = 'Checked the scoped requirement: do not use agents for this one audit.';
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'untrusted-summary', tasks: [task('one'), task('two')], concurrency: 2 });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary, evidence: ['results/one.json'] });
  const message = f.notifications[0][1];
  assert.equal(message.includes(summary), false);
  assert.deepEqual(mergeDelegationEventRestrictions(undefined, { text: message, source: 'rpc' }, true),
    mergeDelegationEventRestrictions(undefined, { text: '', source: 'rpc' }, true));
  const status = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(status.plans[0].tasks[0].summary, summary);
  assert.deepEqual(status.plans[0].tasks[0].evidence, ['results/one.json']);
});

test('internal status reads cannot acknowledge a result whose notification never arrived', async () => {
  const f = fixture(); f.transport(false);
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'disconnected-parent', tasks: [task('one'), task('two')], concurrency: 2 });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Saved result', evidence: [] });
  const id = f.notifications[0][2];
  await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal([...f.records.values()][0].tasks[0].notifiedAt, undefined);
  const count = f.notifications.length;
  f.restart(); f.transport(true); f.advance(); await f.tick();
  assert.equal(f.notifications.length, count + 1);
  assert.equal(f.notifications.at(-1)[2], id);
  await f.ack('lead', id);
  f.advance(); await f.tick(); assert.equal(f.notifications.length, count + 1);
});

test('a 21-item confirmed plan keeps four slots busy and replaces one without a lead prompt', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'initial-plan', tasks: Array.from({ length: 21 }, (_, i) => task('item-' + i)), concurrency: 4 });
  assert.equal(f.launches(), 4);
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Actual synthetic result', evidence: ['results/one.json'] });
  assert.equal(f.launches(), 5);
  f.restart(); await f.tick(); assert.equal(f.launches(), 5, 'restart does not duplicate registered workers');
});
test('resource preflight keeps queued work recoverable and retries after admission changes', async () => {
  const f = fixture(); f.memory(false);
  const reply = await f.call({ sessionId: 'lead', action: 'plan', planId: 'waiting-plan', tasks: [task('only')], concurrency: 1 });
  assert.equal(reply.plans[0].tasks[0].status, 'queued'); assert.equal(f.launches(), 0);
  f.restart(); f.memory(true); await f.tick(); assert.equal(f.launches(), 1);
});
test('pause lets in-flight work finish but prevents queued launches until resume', async () => {
  const f = fixture();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'pause-plan', tasks: [task('one'), task('two')], concurrency: 1 });
  const paused = await f.call({ sessionId: 'lead', action: 'pause' });
  assert.equal(paused.plans[0].schedulingPaused, true);
  assert.equal(projectDispatchContext(paused).plans[0].schedulingPaused, true);
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Finished already running work', evidence: [] });
  assert.equal(f.launches(), 1);
  f.restart(); await f.tick(); assert.equal(f.launches(), 1);
  const resumed = await f.call({ sessionId: 'lead', action: 'resume' });
  assert.equal(resumed.plans[0].schedulingPaused, false); assert.equal(f.launches(), 2);
  assert.equal(projectDispatchContext(resumed).plans[0].schedulingPaused, false);
});
test('ended history is not a default cumulative 24-task budget', async () => {
  const f = fixture();
  assert.equal(Object.hasOwn(RESEARCH_DISPATCH_LIMITS, 'maxRootTasks'), false);
  for (let i = 0; i < 26; i++) {
    await f.call({ sessionId: 'lead', action: 'plan', planId: 'plan-' + i, tasks: [task('item-' + i)] });
    await f.call({ sessionId: 'worker-' + (i + 1), action: 'report', status: 'completed', summary: 'Actual fixture receipt', evidence: [] });
    f.rows.at(-1).status = 'ended';
  }
  assert.equal(f.launches(), 26);
});

test('closing while admission is pending cannot launch a child', async () => {
  let releaseAdmission, entered;
  const admissionStarted = new Promise(resolve => { entered = resolve; });
  const admission = new Promise(resolve => { releaseAdmission = resolve; });
  let launches = 0;
  const parent = { id: 'lead', cwd: scope.cwd, status: 'idle' };
  const service = createResearchDispatchService({
    getSession: () => parent, listSessions: () => [parent], authorize: async () => ({ ...scope, parent }),
    beforeLaunch: async () => { entered(); await admission; },
    createSession: async () => { launches++; return { spawnToken: 'never' }; },
  });
  const pending = service.handle({ body: { sessionId: 'lead', action: 'plan', planId: 'closing-plan', tasks: [task('one')] } });
  await admissionStarted; service.dispose(); releaseAdmission(); await pending;
  assert.equal(launches, 0);
  await assert.rejects(service.handle({ body: { sessionId: 'lead', action: 'status' } }), /service-closed/);
});
