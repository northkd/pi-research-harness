import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResearchRouterStore } from '../research-router-store.mjs';
import { createResearchBlackboardService, findingFromMessage, findingFromReport } from '../research-blackboard-service.mjs';
import { buildResearchSessionInitialPrompt, loadResearchModelPolicy, resolveRoleModel, validateResearchTasks } from '../research-session-service.mjs';
import { createResearchDispatchService } from '../research-dispatch-service.mjs';
import { createResearchCommunicationService } from '../research-communication-service.mjs';

const scope = { cwd: '/synthetic/workspace', ownerKey: 'owner-a', adoptionId: 'adopt-a', charterHash: 'charter-a' };
const temporary = t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'research-wave1b-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const start = Date.parse('2026-11-28T00:00:00.000Z');
const timestamp = ms => new Date(start + ms).toISOString();
const model = 'cliproxy/OC-deepseek-v4.1-flash[1m]';
const decision = index => ({
  schema: 'pi-research-router.v1', decisionId: `decision-${index}`, decidedAt: timestamp(index * 1000),
  restrictions: { noDelegate: false, readOnly: false, exportLimited: false, scope: 'none', resume: { delegation: false, readOnly: false, export: false } },
  route: 'research_dispatch', topology: 'staged_handoff', requirePlanGate: true, autoApproveDispatch: true,
  encourageQueueing: true, reason: 'Split independent checks.', confidence: 0.9,
  suggestedUnits: [{ id: 'checks', channel: 'multi_agent', role: 'research-numerics', stage: '2-experiment', tier: 'worker', dependsOn: [], goalHint: 'Verify inputs' }],
  routerModelRequested: model, routerModelObserved: model, providerChannel: 'oc', fallbackUsed: false,
  latencyMs: 7, attempts: [{ model, channel: 'oc', ok: true, status: 200, latencyMs: 7 }],
});

test('router caps persisted history, retains count, and links only a recent decision from the exact session and scope', t => {
  const directory = temporary(t);
  let store = createResearchRouterStore(directory);
  for (let i = 55; i >= 1; i--) store.record(scope, i === 54 ? 'other-session' : 'lead', decision(i));
  store.record(scope, 'lead', decision(55));
  assert.throws(() => store.record(scope, 'other-session', decision(55)), /decision-conflict/);
  assert.throws(() => store.record(scope, 'lead', { ...decision(56), confidence: 2 }), /decision-invalid/);
  store = createResearchRouterStore(directory);
  const state = store.snapshot(scope);
  assert.equal(state.totalDecisions, 55);
  assert.equal(state.activeChannel, 'oc');
  assert.deepEqual(state.recentDecisions.map(row => row.decisionId), Array.from({ length: 20 }, (_, i) => `decision-${55 - i}`));
  assert.equal(state.latestDecision.sessionId, 'lead');
  assert.equal(store.recentForSession(scope, 'other-session', timestamp(233_999)).decisionId, 'decision-54');
  assert.equal(store.recentForSession(scope, 'other-session', timestamp(234_001)), null);
  assert.equal(store.recentForSession(scope, 'lead', timestamp(54_999)).decisionId, 'decision-53');
  for (const different of [{ ownerKey: 'owner-b' }, { adoptionId: 'adopt-b' }, { charterHash: 'charter-b' }, { cwd: '/elsewhere' }]) {
    assert.equal(store.snapshot({ ...scope, ...different }).totalDecisions, 0);
  }
  const revised = { ...scope, charterHash: 'charter-b' };
  store.record(revised, 'lead', decision(56));
  assert.equal(store.snapshot(scope).latestDecision.decisionId, 'decision-55');
  assert.equal(store.snapshot(revised).totalDecisions, 1);
  assert.equal(store.snapshot(revised).latestDecision.decisionId, 'decision-56');
  assert.equal(fs.readdirSync(directory).length, 1);
  const [file] = fs.readdirSync(directory);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8')).decisions.length, 50);
});

test('blackboard merges historical reports and decisions by identity and persists explicit updates across restart', t => {
  const directory = temporary(t);
  const plan = { id: 'plan-a', updatedAt: timestamp(0) };
  const terminal = findingFromReport(plan, { id: 'task-a', role: 'research-numerics', sessionId: 'worker', status: 'failed',
    summary: 'The initial fit diverged.', finishedAt: timestamp(1), evidence: ['fit.csv'] });
  const oldDecision = findingFromMessage({ id: 'historic-message', from: 'worker', sourceRole: 'research-numerics',
    kind: 'decision', summary: 'Use a simpler fit.', evidence: [], createdAt: timestamp(2) });
  const historical = [terminal, oldDecision, terminal];
  let ms = 3;
  let service = createResearchBlackboardService({ directory, now: () => new Date(start + ms), historical: () => historical });
  const author = { sessionId: 'worker', role: 'research-numerics', planId: 'plan-a', taskId: 'task-a' };
  const input = { requestId: 'figure', title: 'Residual plot', category: 'artifact', summary: 'Residuals stay bounded.',
    tags: ['fit'], evidence: ['plots/residuals.png'] };
  const first = service.publish(scope, author, input);
  assert.deepEqual(service.publish(scope, author, input), first);
  ms++;
  const revised = service.publish(scope, author, { ...input, title: 'Final residual plot' });
  assert.equal(revised.id, first.id);
  assert.equal(revised.createdAt, first.createdAt);
  assert.equal(revised.updatedAt, timestamp(4));
  service.harvest(scope, terminal);
  service = createResearchBlackboardService({ directory, historical: candidate => candidate.ownerKey === scope.ownerKey ? historical : [] });
  const board = service.snapshot(scope, 2);
  assert.deepEqual(board.entries.map(row => row.title), [revised.title, oldDecision.title]);
  assert.deepEqual(board.counts, { total: 3, conclusion: 1, finding: 0, deadEnd: 1, artifact: 1, openQuestion: 0 });
  assert.equal(board.updatedAt, revised.updatedAt);
  assert.equal(service.snapshot({ ...scope, ownerKey: 'owner-b' }).counts.total, 0);
});

test('role model policy resolves aliases and falls back only to configured tier models', t => {
  const policy = loadResearchModelPolicy(temporary(t));
  assert.deepEqual(resolveRoleModel('theory', policy), { model: 'cliproxy/gpt-6.2-astra(xhigh)[1m]', modelTier: 'intelligence' });
  for (const role of ['critic', 'review', 'research-coordinator']) {
    assert.deepEqual(resolveRoleModel(role, policy), { model: 'cliproxy/gpt-6.2-sol(max)[1m]', modelTier: 'commander' });
  }
  for (const role of ['numerics', 'validation', 'analysis', 'literature']) {
    assert.deepEqual(resolveRoleModel(role, policy), { model, modelTier: 'worker' });
  }
  assert.deepEqual(resolveRoleModel('research-ssh', policy), { model: 'cliproxy/OC-glm-5.3-flash[1m]', modelTier: 'worker' });
  assert.equal(resolveRoleModel('unknown', policy), null);
  assert.equal(resolveRoleModel('theory', { provider: 'cliproxy', roles: { 'research-theory': { model: '--bad', tier: 'intelligence' } } }), null);
});

test('cross-plan discovery and delivery require the exact scope and tenure', async () => {
  const records = [], sessions = new Map(), notices = [];
  function plan(id, changes = {}, taskStatus = 'running', sessionStatus = 'idle') {
    const binding = { ...scope, tenureId: 'tenure-one', ...changes };
    const sessionId = `worker-${id}`, parentSessionId = `parent-${id}`, spawnToken = `launch-${id}`;
    records.push({ kind: 'plan', id, ...binding, parentSessionId, rootSessionId: 'main', status: 'running',
      tasks: [{ id: 'same-task', role: 'research-numerics', stage: '2-experiment', status: taskStatus, spawnToken,
        ...(taskStatus !== 'queued' ? { sessionId } : {}) }] });
    if (taskStatus !== 'queued') sessions.set(sessionId, { id: sessionId, cwd: binding.cwd, status: sessionStatus, scope: binding,
      researchSession: { workflowCwd: binding.cwd, charterHash: binding.charterHash, adoptionId: binding.adoptionId,
        parentSessionId, tenureId: binding.tenureId, dispatchId: id, taskId: 'same-task', spawnToken } });
  }
  plan('own'); plan('live'); plan('queued', {}, 'queued'); plan('ended', {}, 'running', 'ended');
  plan('foreign-cwd', { cwd: '/different' }); plan('foreign-owner', { ownerKey: 'another' });
  plan('foreign-adoption', { adoptionId: 'another' }); plan('foreign-charter', { charterHash: 'another' });
  plan('foreign-tenure', { tenureId: 'another' });
  const getSession = id => sessions.get(id), listSessions = () => [...sessions.values()];
  const dispatch = createResearchDispatchService({ store: { readAll: () => records }, getSession, listSessions });
  const communication = createResearchCommunicationService({ getSession, listSessions, getPeerContext: dispatch.getPeerContext,
    getPeerTask: dispatch.getPeerTask, authorize: async ({ sessionId }) => ({ parent: getSession(sessionId), ...getSession(sessionId).scope }),
    notifyParent: async id => { notices.push(id); return true; } });
  const send = (to, requestId, opts = {}) => communication.handle({ body: { sessionId: 'worker-own', action: 'send',
    to, requestId, kind: 'progress', summary: 'Verified measurement units.', ...opts } });
  assert.deepEqual(dispatch.getPeerContext('worker-own', scope).crossPlanPeers.map(row => row.planId), ['live', 'queued']);
  for (const foreign of [...sessions.keys()].filter(id => id.startsWith('worker-foreign') || id === 'worker-ended')) {
    await assert.rejects(send(foreign, foreign, { crossPlan: true }), /relationship-invalid/);
  }
  await assert.rejects(send('same-task', 'ambiguous', { crossPlan: true }), /relationship-invalid/);
  assert.equal((await send('queued:same-task', 'qualified-target')).deferred, true);
  const fanout = await send('all-peers', 'all', { intent: 'correction' });
  assert.deepEqual(fanout.messages.map(row => [row.targetPlanId, row.deferred]), [['live', false], ['queued', true]]);
  assert.deepEqual(notices, ['worker-live']);
  assert.deepEqual(communication.listForScope(scope).map(row => row.edgeKind), ['cross-plan-peer', 'cross-plan-peer', 'cross-plan-peer']);
});

test('blackboard disputes and supersedes entries including historical reports, preserves lifecycle across restart, and excludes superseded from startup snapshots', async t => {
  const directory = temporary(t);
  const plan = { id: 'plan-1', updatedAt: timestamp(0) };
  const historicReport = findingFromReport(plan, {
    id: 'calc-1', role: 'research-numerics', sessionId: 'worker-1', status: 'completed',
    summary: 'Initial barrier estimated at 0.42 eV.', finishedAt: timestamp(10), evidence: ['results/barrier_v1.csv'],
  });
  let ms = 20;
  let blackboard = createResearchBlackboardService({
    directory,
    now: () => new Date(start + ms),
    historical: () => [historicReport],
  });
  const sessions = new Map([
    ['worker-2', { id: 'worker-2', cwd: scope.cwd, status: 'idle', scope,
      researchSession: { workflowCwd: scope.cwd, charterHash: scope.charterHash, adoptionId: scope.adoptionId, parentSessionId: 'main', role: 'research-critic', dispatchId: 'plan-2', taskId: 'check-1' } }],
  ]);
  const communication = createResearchCommunicationService({
    getSession: id => sessions.get(id), listSessions: () => [...sessions.values()],
    authorize: async ({ sessionId }) => ({ parent: sessions.get(sessionId), ...sessions.get(sessionId).scope }),
    blackboard,
  });

  // Missing target returns 404; both disputes and supersedes returns 400; self-target returns 400.
  assert.throws(
    () => blackboard.publish(scope, { sessionId: 'worker-2', role: 'research-critic' }, {
      requestId: 'bad-missing', category: 'open-question', title: 'Challenge missing', summary: 'Missing target.', disputes: 'non-existent',
    }),
    err => err.statusCode === 404 && err.code === 'research-blackboard-target-not-found',
  );
  assert.throws(
    () => blackboard.publish(scope, { sessionId: 'worker-2', role: 'research-critic' }, {
      requestId: 'bad-both', category: 'open-question', title: 'Both links', summary: 'Invalid.', disputes: historicReport.id, supersedes: historicReport.id,
    }),
    err => err.statusCode === 400 && err.code === 'research-blackboard-finding-invalid',
  );

  // Dispute the historical report through the communication service allowlist.
  const challengeRes = await communication.handle({
    body: {
      sessionId: 'worker-2', action: 'publish_finding', requestId: 'challenge-1', category: 'open-question',
      title: 'Barrier v1 used unconverged k-mesh', summary: 'Evidence file barrier_v1.csv used 1x1x1 k-grid.',
      evidence: ['results/kmesh_audit.log'], disputes: historicReport.id,
    },
  });
  assert.equal(challengeRes.status, 'ok');
  assert.equal(challengeRes.entry.disputes, historicReport.id);

  // Idempotent retry does not duplicate disputedBy.
  const retryChallenge = await communication.handle({
    body: {
      sessionId: 'worker-2', action: 'publish_finding', requestId: 'challenge-1', category: 'open-question',
      title: 'Barrier v1 used unconverged k-mesh', summary: 'Evidence file barrier_v1.csv used 1x1x1 k-grid.',
      evidence: ['results/kmesh_audit.log'], disputes: historicReport.id,
    },
  });
  assert.deepEqual(retryChallenge.entry, challengeRes.entry);

  const afterDispute = blackboard.snapshot(scope, 10);
  const disputedTarget = afterDispute.entries.find(row => row.id === historicReport.id);
  assert.equal(disputedTarget.status, 'disputed');
  assert.deepEqual(disputedTarget.disputedBy, [challengeRes.entry.id]);
  assert.equal(disputedTarget.updatedAt, historicReport.updatedAt, 'disputing does not bump target updatedAt');

  // Supersede with a verified replacement conclusion.
  ms = 40;
  const replacementRes = await communication.handle({
    body: {
      sessionId: 'worker-2', action: 'publish_finding', requestId: 'replace-1', category: 'conclusion',
      title: 'Converged barrier is 0.29 eV', summary: 'Recomputed with 4x4x4 k-mesh; supersedes unconverged 0.42 eV estimate.',
      evidence: ['results/barrier_v2.csv'], supersedes: historicReport.id,
    },
  });
  assert.equal(replacementRes.entry.supersedes, historicReport.id);

  // Re-harvesting the old report & restarting the service must preserve superseded + disputedBy metadata.
  blackboard.harvest(scope, { ...historicReport, updatedAt: timestamp(50) });
  blackboard = createResearchBlackboardService({ directory, historical: () => [historicReport] });

  const fullBoard = blackboard.snapshot(scope, 10);
  assert.equal(fullBoard.counts.total, 3);
  const supersededTarget = fullBoard.entries.find(row => row.id === historicReport.id);
  assert.equal(supersededTarget.status, 'superseded');
  assert.equal(supersededTarget.supersededBy, replacementRes.entry.id);
  assert.deepEqual(supersededTarget.disputedBy, [challengeRes.entry.id]);

  // Startup digest snapshot excludes superseded entries while keeping active & disputed entries.
  const startupBoard = blackboard.snapshot(scope, 5, Infinity, ['conclusion', 'finding'], { excludeSuperseded: true });
  assert.deepEqual(startupBoard.entries.map(row => row.id), [replacementRes.entry.id]);
});

test('validateResearchTasks and workflowDigest expose commHint and DAG peer tags without leaking private task bodies', async () => {
  const validated = validateResearchTasks([
    { id: 'producer', role: 'research-numerics', stage: '2-experiment', task: 'PRIVATE_PRODUCER_BODY', commHint: '  Publish schema memo to consumer  ' },
    { id: 'consumer', role: 'research-critic', stage: '3-review', task: 'PRIVATE_CONSUMER_BODY', dependsOn: ['producer'], commHint: 'Cross-check barrier units with producer' },
  ]);
  assert.equal(validated[0].commHint, 'Publish schema memo to consumer');
  assert.throws(() => validateResearchTasks([{ id: 'bad', role: 'research-critic', stage: '3-review', task: 'ok', commHint: '   ' }]), /task-invalid/);
  assert.throws(() => validateResearchTasks([{ id: 'bad', role: 'research-critic', stage: '3-review', task: 'ok', commHint: 'x'.repeat(241) }]), /task-invalid/);

  const plan = {
    schema: 'pi-research-dispatch.v1', kind: 'plan', id: 'plan-peer', parentSessionId: 'lead', rootSessionId: 'lead', ...scope,
    status: 'running', concurrency: 2, createdAt: timestamp(0),
    tasks: [
      { ...validated[0], status: 'running', spawnToken: 'tok-p', sessionId: 'sess-p', requestId: 'req-p' },
      { ...validated[1], status: 'queued', requestId: 'req-c' },
    ],
  };
  const rows = [
    { id: 'lead', status: 'idle' },
    { id: 'sess-p', status: 'idle', researchSession: { ...scope, workflowCwd: scope.cwd, parentSessionId: 'lead', dispatchId: 'plan-peer', taskId: 'producer', spawnToken: 'tok-p', requestId: 'req-p' } },
  ];
  const dispatch = createResearchDispatchService({
    store: { readAll: () => [plan], write() {} },
    listSessions: () => rows, getSession: id => rows.find(row => row.id === id),
    authorize: async ({ sessionId }) => ({ ...scope, parent: rows.find(row => row.id === sessionId) }),
  });
  const peers = dispatch.startupPeers(scope, { dispatchId: 'plan-peer', taskId: 'producer' });
  assert.equal(peers.length, 1);
  assert.deepEqual(peers[0].dependsOn, ['producer']);
  assert.equal(peers[0].commHint, 'Cross-check barrier units with producer');
  assert.equal(JSON.stringify(peers).includes('PRIVATE_'), false);

  const prompt = buildResearchSessionInitialPrompt(
    { ...scope, parentSessionId: 'lead', role: 'research-numerics', stage: '2-experiment', task: 'Compute baseline', dispatchId: 'plan-peer', taskId: 'producer' },
    { dispatchId: 'plan-peer', taskId: 'producer', commHint: validated[0].commHint, prerequisiteResults: [] },
    {
      peers,
      entries: [
        { id: 'old-1', title: 'Stale claim', summary: 'Should be skipped.', status: 'superseded', evidence: ['old.csv'] },
        { id: 'disp-1', title: 'Disputed claim', summary: 'Verify k-mesh first.', status: 'disputed', evidence: ['kmesh.csv'] },
        { id: 'ok-1', title: 'Verified claim', summary: 'Ready for reuse.', evidence: ['ok.csv'] },
      ],
    },
  );
  assert.equal(prompt.includes('Stale claim'), false);
  assert.match(prompt, /\[DISPUTED\] \[disp-1\] Disputed claim: Verify k-mesh first\. \(evidence: kmesh\.csv\)/);
  assert.match(prompt, /\[ok-1\] Verified claim: Ready for reuse\. \(evidence: ok\.csv\)/);
  assert.match(prompt, /Peer coordination note: Publish schema memo to consumer/);
  assert.match(prompt, /\[consumer\] research-critic \(queued, 3-review\) plan-peer:consumer \[depends on you; accepts async decision\/progress memo via taskId\] — coord: Cross-check barrier units with producer/);
  assert.match(prompt, /Blackboard doubt SOP:/);
  assert.match(prompt, /supersedes="<entry-id>"/);
  dispatch.dispose();
});
