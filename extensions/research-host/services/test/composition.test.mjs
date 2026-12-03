import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResearchServices, createResearchDispatchStore, createResearchCommunicationStore, ResearchSessionError } from '../index.mjs';

function fixture(t) {
  // Process launches are synthetic. Exercise admission against a fixed host
  // memory budget so concurrent dashboard builds cannot stall the fixture.
  t.mock.method(process, 'availableMemory', () => 4 * 1024 ** 3);
  const privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'research-services-composition-'));
  t.after(() => fs.rmSync(privateDir, { recursive: true, force: true }));
  const principal = { iss: 'urn:pi-dashboard:local-operator', sub: 'local-operator' };
  const scope = { cwd: '/synthetic/project', ownerKey: JSON.stringify([principal.iss, principal.sub]),
    adoptionId: 'adopt-' + 'a'.repeat(24), charterHash: 'sha256:' + 'b'.repeat(64) };
  const rows = [{ id: 'lead', cwd: scope.cwd, status: 'idle', principalOwner: principal,
    resWorkflow: { canonicalCwd: scope.cwd, joinedAt: new Date().toISOString(), via: 'manual' } }];
  const refs = new Map(), prompts = new Map(), notifications = [];
  const spawnOptions = [];
  let launches = 0, preflights = 0, acknowledgements, unsubscribed = 0, spawnOutcome = 'registered';
  const access = { ...scope, write: true, revalidate: async () => {}, canReadHistory: async row => row.cwd === scope.cwd };
  const deps = {
    privateDir,
    getSession: id => rows.find(row => row.id === id),
    listSessions: () => rows,
    principalForSession: row => row.principalOwner ?? principal,
    isLocalOperator: value => value === principal,
    verifyParent: async ({ parent }) => ({ ...scope, cwd: parent.cwd }),
    accessFor: async () => access,
    connection: async () => ({ adopted: true }),
    readResearchScope: async ({ cwd, ownerKey }) => cwd === scope.cwd && ownerKey === scope.ownerKey ? scope : null,
    joinParticipant: async (_access, id) => {
      rows.find(row => row.id === id).resWorkflow = { canonicalCwd: scope.cwd, via: 'manual' };
    },
    detachParticipant: async (_access, id) => { delete rows.find(row => row.id === id).resWorkflow; },
    prepareSpawn: async () => ({}),
    pendingPluginRefRegistry: { file(token, value) { refs.set(token, value); return true; }, remove: token => refs.delete(token) },
    pendingPrincipalOwnerRegistry: { file: () => true, remove() {} },
    initialPrompts: { enqueue(_cwd, value, token) { prompts.set(token, value); return true; }, remove: (_cwd, token) => prompts.delete(token) },
    spawn: async (cwd, options) => {
      const { spawnToken } = options;
      spawnOptions.push(options);
      const id = 'worker-' + ++launches;
      if (spawnOutcome === 'unknown') throw new Error('synthetic process response lost');
      if (spawnOutcome === 'pending') return { success: true, spawnToken };
      const researchSession = refs.get(spawnToken).researchSession;
      rows.push({ id, cwd, status: 'idle', principalOwner: principal, researchSession,
        nativeRegistrationConfirmed: spawnOutcome !== 'prepared', resWorkflow: { canonicalCwd: cwd, via: 'spawn' } });
      return { success: true, spawnToken, pid: 1000 + launches };
    },
    beforeLaunch: async () => { preflights++; },
    notifyParent: async (...args) => { notifications.push(args); return true; },
    subscribeReceiptAcks(handler) { acknowledgements = handler; return () => { unsubscribed++; }; },
  };
  let services = createResearchServices(deps);
  t.after(() => services.dispose());
  const f = {
    scope, principal, access, deps, rows, notifications, prompts, spawnOptions,
    services: () => services,
    launches: () => launches,
    preflights: () => preflights,
    unsubscribed: () => unsubscribed,
    setSpawnOutcome: value => { spawnOutcome = value; },
    async restart() { services.dispose(); services = createResearchServices(deps); await services.tick(); },
    ack: (sessionId, promptId) => acknowledgements(sessionId, promptId),
    call: body => services.dispatch.handle({ body, principal }),
    async selectMain(maxMultiAgents = 1, maxSubagents = 1) {
      const snapshot = await services.collaboration.snapshot(access);
      const selected = await services.collaboration.mutate(access, {
        action: 'select-main', sessionId: 'lead', expectedRevision: snapshot.revision,
      }, { principal });
      await services.collaboration.mutate(access, { action: 'limits', expectedRevision: selected.revision,
        maxMultiAgents, maxSubagents }, { principal });
    },
  };
  return f;
}

const tasks = ['one', 'two'].map(id => ({ id, role: 'research-worker', task: 'Synthetic bounded task ' + id,
  stage: '2-experiment', dependsOn: [] }));

test('workflow peers exchange requests, broadcast to queued tasks, and pick up shared findings at launch', async t => {
  const f = fixture(t);
  const communication = (sessionId, body) => f.services().communication.handle({ body: { sessionId, ...body }, principal: f.principal });
  await f.selectMain(4);
  const direct = await f.services().sessions.create({ principal: f.principal, body: { parentSessionId: 'lead', role: 'theory',
    task: 'Check the main derivation', stage: '1-idea', requestId: 'direct-theory' } });
  const parentPlan = (await f.call({ sessionId: 'lead', action: 'plan', planId: 'outer', concurrency: 2, tasks })).plans[0];
  const first = parentPlan.tasks[0].sessionId, second = parentPlan.tasks[1].sessionId;
  const nested = (await f.call({ sessionId: first, action: 'plan', planId: 'inner', concurrency: 1,
    tasks: [{ ...tasks[0], id: 'inner-live', role: 'review' }, { ...tasks[1], id: 'inner-queued', role: 'numerics' }] })).plans[0];
  const [live, queued] = nested.tasks;
  assert.equal(queued.status, 'queued');
  assert.equal(f.spawnOptions[0].model, 'cliproxy/gpt-6.2-astra(xhigh)[1m]');
  assert.equal(f.spawnOptions[3].model, 'cliproxy/gpt-6.2-sol(max)[1m]');
  const roster = await f.call({ sessionId: second, action: 'status' });
  assert.deepEqual(roster.peers.map(row => row.taskId), ['one']);
  assert.ok(roster.crossPlanPeers.some(row => row.taskId === queued.id && row.planId === nested.id && row.state === 'queued'));
  assert.ok(roster.crossPlanPeers.some(row => row.sessionId === direct.sessionId));
  assert.ok((await communication(second, { action: 'status' })).crossPlanPeers.some(row => row.taskId === queued.id));
  const leadNotice = await communication('lead', { action: 'send', to: 'all-peers', intent: 'correction', requestId: 'lead-notice', summary: 'Use the agreed notation.' });
  assert.deepEqual([leadNotice.activeCount, leadNotice.queuedCount], [4, 1]);

  for (let i = 0; i < 6; i++) {
    const { message } = await communication(second, { action: 'send', kind: 'request', intent: 'verify', requestId: `request-${i}`,
      to: live.sessionId, summary: 'Verify the reviewed units.' });
    assert.equal(message.edgeKind, 'cross-plan-peer');
    assert.equal(message.sourcePlanId, parentPlan.id);
    assert.equal(message.targetPlanId, nested.id);
    assert.equal(message.intent, 'verify');
    const reply = await communication(live.sessionId, { action: 'reply', messageId: message.id, requestId: `answer-${i}`,
      intent: 'correction', summary: 'The units agree.' });
    assert.equal(reply.message.sourceTaskId, live.id);
    assert.equal(reply.message.targetTaskId, 'two');
  }
  const directMemo = await communication(direct.sessionId, { action: 'send', to: second, crossPlan: true,
    requestId: 'direct-memo', summary: 'The derivation uses the same units.' });
  assert.equal(directMemo.message.sourceRole, 'theory');
  assert.equal(directMemo.message.targetPlanId, parentPlan.id);
  assert.equal(directMemo.message.sourcePlanId, null);

  const finding = { action: 'publish_finding', requestId: 'finding-units', category: 'finding', title: 'Unit check',
    summary: 'The reference units agree.', evidence: ['results/units.json'], tags: ['units'] };
  const one = await communication(second, finding);
  const two = await communication(second, finding);
  assert.deepEqual(two.entry, one.entry);
  const broadcast = { action: 'send', to: 'all-peers', kind: 'decision', intent: 'conclusion', requestId: 'team-units', summary: 'Use the verified units.' };
  const fanout = await communication(second, broadcast);
  assert.deepEqual([fanout.activeCount, fanout.queuedCount], [3, 1]);
  assert.deepEqual(await communication(second, broadcast), fanout);
  assert.equal((await communication(second, { action: 'pending' })).messages.some(row => row.summary === broadcast.summary), false);
  const result = { action: 'report', requestId: 'report-inner', status: 'completed', summary: 'Independent verification passed.' };
  await communication(live.sessionId, result);
  const started = (await f.call({ sessionId: first, action: 'status' })).plans[0].tasks[1].sessionId;
  assert.equal(f.spawnOptions[4].model, 'cliproxy/OC-deepseek-v4.1-flash[1m]');
  const prompt = f.prompts.get(f.rows.find(row => row.id === started).researchSession.spawnToken);
  assert.match(prompt, /Shared findings[\s\S]*Use the verified units\./);
  assert.match(prompt, /Workflow peers:/);
  assert.ok((await communication(started, { action: 'pending' })).messages.some(row => row.summary === broadcast.summary));
  await f.restart();
  const board = await communication(second, { action: 'blackboard' });
  assert.equal(board.counts.total, 3);
  assert.deepEqual(new Set(board.entries.map(row => row.source)), new Set(['explicit', 'report', 'decision']));
  const snapshot = await f.services().collaboration.snapshot(f.access);
  assert.deepEqual(snapshot.blackboard, { entries: board.entries, counts: board.counts, updatedAt: board.updatedAt });
  assert.equal(snapshot.tenures[0].snapshots[direct.sessionId].modelTier, 'intelligence');
});

test('collaboration backfills scoped findings from legacy ledgers without rewriting them', async t => {
  const f = fixture(t), at = '2026-11-24T01:00:00.000Z';
  const reports = createResearchDispatchStore(path.join(f.deps.privateDir, 'dispatch'));
  const communication = createResearchCommunicationStore(path.join(f.deps.privateDir, 'communication'));
  const plan = { schema: 'pi-research-dispatch.v1', kind: 'plan', id: 'legacy-plan', ...f.scope, parentSessionId: 'lead', rootSessionId: 'lead',
    status: 'completed', createdAt: at, updatedAt: at, concurrency: 1, tasks: [{ ...tasks[0], status: 'completed', sessionId: 'archived-worker',
      finishedAt: at, summary: 'The baseline held on all three checks.', evidence: ['baseline.json'] }] };
  reports.write(plan);
  const decision = { schema: 'pi-research-communication.v1', id: 'legacy-decision', ...f.scope, from: 'archived-worker', to: 'lead',
    kind: 'decision', createdAt: at, deliveredAt: at, summary: 'Keep the baseline as a control.', fingerprint: 'legacy-fingerprint' };
  communication.write(decision);
  for (const [key, value] of Object.entries({ cwd: '/foreign', ownerKey: 'foreign-owner', adoptionId: 'foreign-adoption', charterHash: 'foreign-charter' })) {
    communication.write({ ...decision, id: `different-${key}`, [key]: value, summary: 'Different verified scope.' });
  }
  await f.restart();
  const snapshot = await f.services().collaboration.snapshot(f.access);
  assert.deepEqual(snapshot.blackboard.entries.map(row => row.id), ['legacy-decision', 'report:legacy-plan:one']);
  assert.equal(snapshot.blackboard.counts.total, 2);
  const response = await f.services().communication.handle({ principal: f.principal, body: { sessionId: 'lead', action: 'blackboard', limit: 1 } });
  assert.equal(response.entries.length, 1);
  assert.equal(response.counts.total, 2);
  assert.equal(fs.readdirSync(path.join(f.deps.privateDir, 'blackboard'), { recursive: true }).some(name => name.endsWith('.json')), false);
});

test('a selected main can record a broadcast conclusion before its peers have launched', async t => {
  const f = fixture(t);
  await f.selectMain();
  const body = { sessionId: 'lead', action: 'send', to: 'all-peers', kind: 'decision', requestId: 'early-conclusion',
    summary: 'Start from the verified baseline.' };
  const communication = () => f.services().communication.handle({ body, principal: f.principal });
  assert.deepEqual((await communication()).messages, []);
  await communication();
  await f.restart();
  const { blackboard } = await f.services().collaboration.snapshot(f.access);
  assert.equal(blackboard.counts.conclusion, 1);
  assert.equal(blackboard.entries[0].summary, body.summary);
});

test('a promoted collaborator broadcasts only to the current tenure', async t => {
  const f = fixture(t);
  await f.selectMain(2);
  const old = (await f.call({ sessionId: 'lead', action: 'plan', planId: 'old-tenure', concurrency: 2, tasks })).plans[0];
  const [promoted, oldPeer] = old.tasks.map(task => task.sessionId);
  const before = await f.services().collaboration.snapshot(f.access);
  await f.services().collaboration.mutate(f.access, { action: 'select-main', sessionId: promoted, expectedRevision: before.revision }, { principal: f.principal });
  const current = (await f.call({ sessionId: promoted, action: 'plan', planId: 'new-tenure', concurrency: 1, tasks })).plans[0];
  const broadcast = await f.services().communication.handle({ principal: f.principal, body: { sessionId: promoted, action: 'send', to: 'all-peers',
    requestId: 'current-tenure-progress', intent: 'progress', summary: 'New tenure starting.' } });
  assert.deepEqual(broadcast.messages.map(row => row.targetPlanId), [current.id, current.id]);
  assert.ok(broadcast.messages.every(row => row.targetPlanId !== old.id));
  const oldMailbox = await f.services().communication.handle({ principal: f.principal, body: { sessionId: oldPeer, action: 'pending' } });
  assert.equal(oldMailbox.messages.length, 0);
});

for (const reportTool of ['dispatch', 'communication']) {
  test(`${reportTool} accepts a branch result after its unstarted nested plan was cancelled`, async t => {
    const f = fixture(t);
    await f.selectMain(2);
    await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks });
    const sessionId = 'worker-1';
    const nested = { sessionId, planId: 'nested' };
    const queued = await f.call({ ...nested, action: 'plan', tasks });
    assert.deepEqual(queued.plans[0].tasks.map(t => [t.status, t.waitingReason]), [['queued', 'capacity'], ['queued', 'capacity']]);
    await f.call({ ...nested, action: 'cancel', reason: 'Parent asked me to finish these two checks locally' });
    await f.restart();
    const report = { sessionId, action: 'report', status: 'completed', summary: 'Verified both sources locally', evidence: ['results/checks.json'] };
    if (reportTool === 'communication') {
      const result = await f.services().communication.handle({ principal: f.principal, body: { ...report, requestId: 'verified' } });
      assert.equal(result.message.status, 'completed');
    } else {
      assert.equal((await f.call(report)).assignment.status, 'completed');
    }
    const [root] = (await f.call({ sessionId: 'lead', action: 'status' })).plans;
    assert.equal(root.tasks[0].status, 'completed');
    assert.deepEqual(root.tasks[0].evidence, report.evidence);
    assert.equal(f.launches(), 2);
  });
}

for (const failed of [false, true]) {
  test(`communication reports respect an already registered nested worker after cancellation (failed=${failed})`, async t => {
    const f = fixture(t);
    await f.selectMain(2);
    await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks: tasks.slice(0, 1) });
    const branch = { sessionId: 'worker-1', planId: 'nested' };
    await f.call({ ...branch, action: 'plan', tasks, concurrency: 1 });
    if (failed) await f.call({ sessionId: 'worker-2', action: 'report', status: 'failed', summary: 'Source could not be verified' });
    await f.call({ ...branch, action: 'cancel', reason: 'Finish locally' });
    const report = f.services().communication.handle({ principal: f.principal, body: {
      sessionId: branch.sessionId, action: 'report', requestId: 'final', status: 'completed', summary: 'Local checks finished',
    } });
    if (failed) await assert.rejects(report, { statusCode: 409, code: 'research-dispatch-child-failure-unresolved' });
    else assert.equal((await report).message.status, 'completed');
  });
}

for (const [limit, coordinators] of [[4, 3], [2, 2], [1, 1]]) {
  test(`tree quota ${limit} drains nested plans from ${coordinators} coordinators one leaf at a time`, async t => {
    const f = fixture(t);
    await f.selectMain(limit, 1);
    const rootTasks = Array.from({ length: coordinators }, (_, i) => ({ ...tasks[0], id: 'branch-' + i }));
    await f.call({ sessionId: 'lead', action: 'plan', planId: 'root-plan', concurrency: 4, tasks: rootTasks });
    const branches = f.rows.slice(1);
    assert.equal(branches.length, coordinators);
    for (const branch of branches) {
      const { plans } = await f.call({ sessionId: branch.id, action: 'plan', planId: 'nested-plan', concurrency: 2, tasks });
      assert.equal(plans[0].concurrency, Math.min(2, limit));
      if (coordinators === limit && branch !== branches.at(-1)) assert.equal(f.launches(), coordinators);
    }
    for (let i = 0; i < coordinators * tasks.length; i++) {
      const nested = f.services().dispatch.listForScope(f.scope).filter(p => p.parentSessionId !== 'lead').flatMap(p => p.tasks);
      const running = nested.filter(task => task.status === 'running');
      assert.equal(f.launches(), coordinators + i + 1);
      assert.equal(running.length, 1);
      assert.equal(nested.filter(task => task.status === 'completed').length, i);
      assert.equal(nested.filter(task => task.status === 'queued' && task.waitingReason === 'capacity').length, nested.length - i - 1);
      assert.ok(nested.every(task => !task.error));
      await assert.rejects(f.services().sessions.create({ principal: f.principal, body: {
        parentSessionId: 'lead', requestId: 'extra-root-task', role: tasks[0].role, task: 'Extra root task', stage: tasks[0].stage,
      } }), { code: 'research-session-concurrency-limit' });
      await f.call({ sessionId: running[0].sessionId, action: 'report', status: 'completed', summary: 'Leaf finished' });
      // At a saturated quota the coordinator must finish its own assignment
      // once its last leaf reports so the next waiting branch can proceed.
      if (limit === coordinators) {
        const parentId = f.deps.getSession(running[0].sessionId).researchSession.parentSessionId;
        if (!f.services().dispatch.isWaitingCoordinator(parentId)) {
          await f.call({ sessionId: parentId, action: 'report', status: 'completed', summary: 'Branch finished' });
        }
      }
      await f.services().tick();
    }
    if (limit !== coordinators) for (const branch of branches) {
      await f.call({ sessionId: branch.id, action: 'report', status: 'completed', summary: 'Branch finished' });
    }
    assert.equal((await f.call({ sessionId: 'lead', action: 'status' })).plans[0].status, 'completed');
  });
}

test('one Multi-Agent slot makes progress through all three delegation depths', async t => {
  const f = fixture(t);
  await f.selectMain(1, 4);
  let sessionId = 'lead';
  for (let depth = 1; depth <= 3; depth++) {
    const { plans } = await f.call({ sessionId, action: 'plan', planId: 'next-depth', tasks: tasks.slice(0, 1) });
    sessionId = plans[0].tasks[0].sessionId;
    assert.equal(f.deps.getSession(sessionId).researchSession.depth, depth);
  }
  for (const child of f.rows.slice(1).reverse()) {
    await f.call({ sessionId: child.id, action: 'report', status: 'completed', summary: 'Branch finished' });
  }
  assert.equal((await f.call({ sessionId: 'lead', action: 'status' })).plans[0].status, 'completed');
});

test('an unregistered deadlock-breaker keeps sibling plans queued across restart', async t => {
  const f = fixture(t);
  await f.selectMain(2, 4);
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'root', tasks });
  const branches = f.rows.slice(1);
  f.setSpawnOutcome('pending');
  await Promise.all(branches.map(branch => f.call({ sessionId: branch.id, action: 'plan', planId: 'nested', tasks })));
  await f.restart();
  const nested = f.services().dispatch.listForScope(f.scope).filter(plan => plan.parentSessionId !== 'lead').flatMap(plan => plan.tasks);
  assert.equal(f.launches(), 3);
  assert.equal(nested.filter(task => task.spawnToken && !task.sessionId).length, 1);
  assert.equal(nested.filter(task => task.status === 'queued' && task.waitingReason === 'capacity').length, 3);
});

test('native subagents and nested direct sessions acquire independent slots', async t => {
  const f = fixture(t);
  await f.selectMain(4, 1);
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'two-branches', tasks });
  const direct = (parentSessionId, requestId) => f.services().sessions.create({ principal: f.principal, body: {
    parentSessionId, requestId, role: tasks[0].role, task: tasks[0].task, stage: tasks[0].stage,
  } });
  const native = (sessionId, requestId) => f.services().collaboration.native(f.access, {
    sessionId, requestId, action: 'subagent-acquire', attemptId: 'native-attempt',
  }, { principal: f.principal });
  assert.equal((await native('worker-1', 'native-one')).status, 'acquired');
  await direct('worker-1', 'grandchild-one');
  await direct('worker-2', 'grandchild-two');
  assert.equal((await native('worker-2', 'native-one')).status, 'acquired');
  for (const id of ['worker-1', 'worker-2']) {
    assert.equal((await native(id, 'native-two')).status, 'queued');
    await assert.rejects(direct(id, 'extra-grandchild'), { code: 'research-session-concurrency-limit' });
  }
});

test('queued peer mail survives restart and is delivered when a parent report frees its slot', async t => {
  const f = fixture(t);
  await f.selectMain();
  const communicate = (sessionId, body) => f.services().communication.handle({ principal: f.principal, body: { sessionId, ...body } });
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'mailbox-plan', tasks });
  const note = { action: 'send', requestId: 'note-for-two', kind: 'decision', to: 'two', summary: 'Use the agreed units.' };
  assert.equal((await communicate('worker-1', note)).deferred, true);
  await f.restart();
  await communicate('worker-1', note);
  assert.equal(f.launches(), 1);
  await communicate('worker-1', { action: 'report', requestId: 'one-complete', to: 'parent', status: 'completed', summary: 'Units checked.' });
  assert.equal(f.launches(), 2);
  const inbox = await communicate('worker-2', { action: 'pending' });
  assert.deepEqual(inbox.messages.map(row => [row.from, row.to, row.kind, row.summary]),
    [['worker-1', 'worker-2', 'decision', note.summary]]);
  assert.ok(f.notifications.some(([to, body]) => to === 'worker-2' && body.includes('[research_communication peer')));
});

test('standalone composition retains queue, reservations and receipts across restart', async t => {
  const f = fixture(t);
  await f.selectMain();
  const first = await f.call({ sessionId: 'lead', action: 'plan', planId: 'synthetic-plan', tasks });
  assert.equal(f.launches(), 1);
  assert.equal(first.planHistory.counts.total, 2);
  const child = f.rows.find(row => row.id === 'worker-1');
  const snapshot = await f.services().collaboration.snapshot(f.access);
  const member = snapshot.tenures[0].snapshots[child.id];
  assert.equal(member.taskId, 'one');
  assert.equal(member.task, tasks[0].task);
  const launchReceipt = first.plans[0].tasks.find(row => row.id === 'one');
  assert.equal(launchReceipt.sessionId, child.id);
  assert.equal(child.researchSession.dispatchId, first.plans[0].id);
  assert.equal(child.researchSession.taskId, launchReceipt.id);
  assert.equal(launchReceipt.spawnToken, child.researchSession.spawnToken);
  assert.ok(launchReceipt.registeredAt);
  await f.restart();
  const reconnected = await f.call({ sessionId: 'lead', action: 'plan', planId: 'synthetic-plan', tasks });
  assert.equal(reconnected.plans[0].id, first.plans[0].id);
  assert.equal(reconnected.plans[0].tasks[0].sessionId, child.id);
  assert.equal(f.launches(), 1, 'same persisted plan cannot launch the registered child again');
  await f.call({ sessionId: child.id, action: 'report', status: 'completed', summary: 'Evidence saved', evidence: ['results/one.json'] });
  assert.equal(f.launches(), 2, 'one completed child frees exactly one queue slot');
  assert.ok(f.notifications.some(([id]) => id === 'lead'));
  const intermediate = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(intermediate.plans[0].status, 'running');
  assert.equal(intermediate.plans[0].tasks[0].status, 'completed');
  assert.match(f.notifications.at(-1)[1], /has a completed task delivery/);
  assert.equal(intermediate.plans[0].tasks[1].sessionId, 'worker-2');
  await f.services().tick();
  assert.equal(f.launches(), 2);
  assert.ok(f.preflights() >= 2);
  assert.ok(f.prompts.size >= 2);
  assert.ok(f.unsubscribed() >= 1);
});

test('standalone composition delivers an intermediate failure before the remaining task finishes', async t => {
  const f = fixture(t);
  await f.selectMain();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'failure-plan', tasks });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'failed', summary: 'Actual fixture failure', evidence: ['results/failure.json'] });
  const status = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(status.plans[0].status, 'running');
  assert.equal(status.plans[0].tasks[0].status, 'failed');
  assert.equal(status.plans[0].tasks[1].sessionId, 'worker-2');
  assert.match(f.notifications.at(-1)[1], /has a failed task delivery/);
  assert.equal(f.notifications.at(-1)[0], 'lead');
  const receipt = f.notifications.at(-1)[2];
  await f.services().dispatch.acknowledgeReceipt('lead', receipt);
  await f.restart();
  const afterRestart = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(afterRestart.plans[0].tasks[0].status, 'failed');
  assert.equal(afterRestart.plans[0].tasks[0].notificationId, receipt);
  assert.ok(afterRestart.plans[0].tasks[0].notifiedAt);
});

test('an unknown process result keeps its reservation across restart and never claims registration', async t => {
  const f = fixture(t);
  await f.selectMain();
  f.setSpawnOutcome('unknown');
  const first = await f.call({ sessionId: 'lead', action: 'plan', planId: 'unknown-plan', tasks });
  const uncertain = first.plans[0].tasks[0];
  assert.equal(f.launches(), 1);
  assert.equal(uncertain.status, 'recovery-required');
  assert.equal(uncertain.error, 'research-session-spawn-outcome-unknown');
  assert.equal(uncertain.sessionId, undefined);
  assert.equal(uncertain.registeredAt, undefined);
  f.setSpawnOutcome('registered');
  await f.restart();
  const current = await f.call({ sessionId: 'lead', action: 'plan', planId: 'unknown-plan', tasks });
  assert.equal(f.launches(), 1);
  assert.equal(current.plans[0].tasks[0].status, 'recovery-required');
  assert.equal(current.plans[0].tasks[1].status, 'queued');
  assert.ok(f.services().dispatch.unregisteredReservations().length);
});

test('standalone composition pauses pending launches while retaining the running task', async t => {
  const f = fixture(t);
  await f.selectMain();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'synthetic-plan', tasks });
  await f.call({ sessionId: 'lead', action: 'pause' });
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Evidence saved' });
  assert.equal(f.launches(), 1);
  await f.restart();
  assert.equal(f.launches(), 1);
  await f.call({ sessionId: 'lead', action: 'resume' });
  assert.equal(f.launches(), 2);
});

test('standalone native leases preserve the selected host concurrency', async t => {
  const f = fixture(t);
  await f.selectMain();
  const one = { sessionId: 'lead', action: 'subagent-acquire', requestId: 'native-one', attemptId: 'attempt-one', role: 'research-worker' };
  const two = { ...one, requestId: 'native-two', attemptId: 'attempt-two' };
  const acquired = await f.services().collaboration.native(f.access, one, { principal: f.principal });
  assert.equal(acquired.status, 'acquired');
  assert.equal((await f.services().collaboration.native(f.access, two, { principal: f.principal })).status, 'queued');
  await f.restart();
  assert.equal((await f.services().collaboration.native(f.access, two, { principal: f.principal })).status, 'queued');
  await f.services().collaboration.native(f.access, { ...one, action: 'subagent-release', leaseToken: acquired.leaseToken }, { principal: f.principal });
  assert.equal((await f.services().collaboration.native(f.access, two, { principal: f.principal })).status, 'acquired');
});

test('a direct session receipt returns its exact registered child identity when the host confirms it', async t => {
  const f = fixture(t);
  await f.selectMain();
  const body = { parentSessionId: 'lead', requestId: 'direct-session-request', role: 'research-worker',
    task: 'Synthetic bounded direct task', stage: '2-experiment' };
  const spawned = await f.services().sessions.create({ body, principal: f.principal });
  assert.equal(spawned.registration, 'registered');
  assert.equal(spawned.sessionId, 'worker-1');
  assert.equal(f.rows.find(row => row.id === spawned.sessionId).researchSession.spawnToken, spawned.spawnToken);
  await f.restart();
  const repeated = await f.services().sessions.create({ body, principal: f.principal });
  assert.equal(repeated.sessionId, spawned.sessionId);
  assert.equal(repeated.registration, 'registered');
  assert.equal(f.launches(), 1);
  f.rows.find(row => row.id === spawned.sessionId).nativeRegistrationConfirmed = false;
  const recovering = await f.services().sessions.create({ body, principal: f.principal });
  assert.equal(recovering.registration, 'pending');
  assert.equal(recovering.sessionId, spawned.sessionId);
  assert.equal(f.launches(), 1);
});

test('prepared metadata stays pending until the native host confirms registration', async t => {
  const f = fixture(t);
  await f.selectMain();
  f.setSpawnOutcome('prepared');
  const body = { parentSessionId: 'lead', requestId: 'direct-prepared-request', role: 'research-worker',
    task: 'Synthetic registration boundary', stage: '2-experiment' };
  const pending = await f.services().sessions.create({ body, principal: f.principal });
  assert.equal(pending.registration, 'pending');
  assert.equal(pending.sessionId, undefined);
  f.rows.find(row => row.id === 'worker-1').nativeRegistrationConfirmed = true;
  const registered = await f.services().sessions.create({ body, principal: f.principal });
  assert.equal(registered.registration, 'registered');
  assert.equal(registered.sessionId, 'worker-1');
  assert.equal(f.launches(), 1);
});

test('dispatcher confirms the child identity only after its native registration', async t => {
  const f = fixture(t);
  await f.selectMain();
  f.setSpawnOutcome('prepared');
  const first = await f.call({ sessionId: 'lead', action: 'plan', planId: 'prepared-plan', tasks: tasks.slice(0, 1) });
  assert.equal(first.plans[0].tasks[0].sessionId, undefined);
  assert.equal(first.plans[0].tasks[0].registeredAt, undefined);
  f.rows.find(row => row.id === 'worker-1').nativeRegistrationConfirmed = true;
  await f.services().tick();
  const confirmed = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(confirmed.plans[0].tasks[0].sessionId, 'worker-1');
  assert.ok(confirmed.plans[0].tasks[0].registeredAt);
  assert.equal(f.launches(), 1);
  f.rows.find(row => row.id === 'worker-1').nativeRegistrationConfirmed = false;
  await f.services().tick();
  const recovering = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(recovering.plans[0].tasks[0].status, 'recovery-required');
  assert.equal(recovering.plans[0].tasks[0].error, 'research-dispatch-native-registration-unconfirmed');
  assert.equal(f.launches(), 1);
});

test('required host verification and resource hooks are checked before service creation', () => {
  assert.throws(() => createResearchServices({ privateDir: '/tmp/synthetic-private' }), /getSession-required/);
  assert.throws(() => createResearchServices({ privateDir: 'relative' }), /private-directory-required/);
});

test('parent reply to an already-live child bypasses process-launch memory gate, while resuming a completed direct child still checks it', async t => {
  const f = fixture(t);
  await f.selectMain();
  let memoryLow = false;
  const origBeforeLaunch = f.deps.beforeLaunch;
  f.deps.beforeLaunch = async (...args) => {
    if (memoryLow) throw new ResearchSessionError(409, 'research-session-resource-budget-unavailable');
    return origBeforeLaunch(...args);
  };
  await f.restart();

  // Launch a direct child while memory is healthy.
  const spawned = await f.services().sessions.create({
    body: { parentSessionId: 'lead', requestId: 'live-reply-req', role: 'research-worker', task: 'Run check', stage: '2-experiment' },
    principal: f.principal,
  });
  const childId = spawned.sessionId;
  const childReq = await f.services().communication.handle({
    body: { sessionId: childId, action: 'send', to: 'parent', kind: 'request', requestId: 'child-asks-help', summary: 'Need guidance' },
    principal: f.principal,
  });

  // Memory drops below threshold while child is live and waiting for parent reply.
  memoryLow = true;
  const reply = await f.services().communication.handle({
    body: { sessionId: 'lead', action: 'reply', messageId: childReq.message.id, requestId: 'lead-guides-live-child', summary: 'Wait for memory and proceed' },
    principal: f.principal,
  });
  assert.equal(reply.status, 'ok');
  assert.equal(reply.persisted, true);

  // Once the direct child reports completion (releasing capacity), actually resuming it still enforces beforeLaunch.
  await f.services().communication.handle({
    body: { sessionId: childId, action: 'report', requestId: 'child-done', status: 'completed', summary: 'Finished', evidence: [] },
    principal: f.principal,
  });
  await assert.rejects(
    f.services().communication.handle({
      body: { sessionId: 'lead', action: 'send', to: childId, kind: 'decision', requestId: 'resume-while-low-mem', summary: 'Do extra work' },
      principal: f.principal,
    }),
    /resource-budget-unavailable/,
  );
});

test('child with an open parent request cannot prematurely report blocked until parent replies', async t => {
  const f = fixture(t);
  await f.selectMain();
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'wait-on-req-plan', concurrency: 1, tasks: tasks.slice(0, 1) });
  const req = await f.services().communication.handle({
    body: { sessionId: 'worker-1', action: 'send', to: 'parent', kind: 'request', requestId: 'need-perm-1', summary: 'Need permission to read extra folder' },
    principal: f.principal,
  });
  const childStatus = await f.call({ sessionId: 'worker-1', action: 'status' });
  assert.equal(childStatus.awaitingParentReply, true);

  await assert.rejects(
    f.services().communication.handle({
      body: { sessionId: 'worker-1', action: 'report', requestId: 'premature-block', status: 'blocked', summary: 'Giving up early', evidence: [] },
      principal: f.principal,
    }),
    /awaiting-parent-reply/,
  );
  await assert.rejects(
    f.call({ sessionId: 'worker-1', action: 'report', status: 'blocked', summary: 'Giving up early', evidence: [] }),
    /awaiting-parent-reply/,
  );

  // Parent replies -> request resolves -> child may continue and report cleanly.
  await f.services().communication.handle({
    body: { sessionId: 'lead', action: 'reply', messageId: req.message.id, requestId: 'parent-reply-1', summary: 'Permission granted; proceed' },
    principal: f.principal,
  });
  const afterReply = await f.call({ sessionId: 'worker-1', action: 'status' });
  assert.equal(afterReply.awaitingParentReply, false);
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'Completed after parent reply', evidence: [] });
  assert.equal((await f.call({ sessionId: 'lead', action: 'status' })).plans[0].status, 'completed');
});

test('parent can reopen blocked, completed, and exited tasks in the original child session via reopen or downward communication', async t => {
  const f = fixture(t);
  const resumedSessions = [], archive = [];
  f.deps.history = () => [...f.rows, ...archive];
  f.deps.resumeSession = async (session) => {
    resumedSessions.push(session.id);
    const row = f.rows.find(item => item.id === session.id);
    if (row) row.status = 'idle';
    else {
      const { archivedAt, ...registered } = session;
      f.rows.push({ ...registered, status: 'idle' });
    }
    return { success: true, pid: 9999 };
  };
  await f.restart();
  await f.selectMain();

  // 1. Plan with concurrency: 1 stays allowed; worker-1 reports blocked, then parent reopens it via action="reopen".
  await f.call({ sessionId: 'lead', action: 'plan', planId: 'reopen-plan', concurrency: 1, tasks: tasks.slice(0, 1) });
  assert.equal(f.launches(), 1);
  const workerRow = f.rows.find(row => row.id === 'worker-1');
  workerRow.sessionFile = '/tmp/synthetic-worker-1.jsonl';
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'blocked', summary: 'Hit temporary blocker', evidence: [] });
  assert.equal((await f.call({ sessionId: 'lead', action: 'status' })).plans[0].status, 'blocked');

  // Simulate auto-retire having exited worker-1 before parent reopens it.
  workerRow.status = 'ended';
  const reopened = await f.call({ sessionId: 'lead', action: 'reopen', planId: 'reopen-plan', taskId: tasks[0].id, reason: 'Blocker resolved; continue in original agent' });
  assert.equal(f.launches(), 1, 'must NOT spawn a brand new agent when reopening original session');
  assert.deepEqual(resumedSessions, ['worker-1']);
  assert.equal(reopened.plans[0].status, 'running');
  assert.equal(reopened.plans[0].tasks[0].status, 'running');
  assert.equal(reopened.plans[0].tasks[0].sessionId, 'worker-1');
  assert.ok(f.notifications.some(([to, body]) => to === 'worker-1' && body.includes('[research_dispatch reopen')));

  // 2. Worker-1 completes, exits again, and parent reopens the completed task via downward research_communication.
  await f.call({ sessionId: 'worker-1', action: 'report', status: 'completed', summary: 'First pass done', evidence: [] });
  assert.equal((await f.call({ sessionId: 'lead', action: 'status' })).plans[0].status, 'completed');
  const { status: _status, ...archivedWorker } = workerRow;
  archive.push({ ...archivedWorker, archivedAt: Date.now() });
  f.rows.splice(f.rows.indexOf(workerRow), 1);
  const followup = await f.services().communication.handle({
    body: { sessionId: 'lead', action: 'send', to: 'worker-1', kind: 'decision', requestId: 'reopen-via-comm', summary: 'Add one more verification column' },
    principal: f.principal,
  });
  assert.equal(followup.status, 'ok');
  assert.equal(f.launches(), 1, 'reopening via communication still reuses original agent');
  assert.deepEqual(resumedSessions, ['worker-1', 'worker-1']);
  const afterComm = await f.call({ sessionId: 'lead', action: 'status' });
  assert.equal(afterComm.plans[0].status, 'running');
  assert.equal(afterComm.plans[0].tasks[0].status, 'running');
  assert.equal(f.services().dispatch.isCompleted(workerRow.researchSession.spawnToken), false);

  // Collaboration snapshot exposes compact scoped communications for the topology live sidebar.
  const collabSnap = await f.services().collaboration.snapshot(f.access);
  assert.ok(Array.isArray(collabSnap.communications));
  assert.ok(collabSnap.communications.some(msg => msg.from === 'lead' && msg.to === 'worker-1' && msg.summary.includes('Add one more verification column')));
});
