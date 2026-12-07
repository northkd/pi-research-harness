import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResearchServices, SUPERVISOR_ROLE, isPersistentSupervisorProvenance } from '../index.mjs';

function makeHarness({ autoProvisionSupervisor = true, idleHibernateMs = 1800_000, externalWaitHibernateMs = 120_000, periodicCheckMs = 360_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-supervisor-test-'));
  const cwd = path.join(dir, 'project');
  const privateDir = path.join(dir, 'private');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });

  let clockMs = Date.parse('2026-12-07T02:00:00.000Z');
  const now = () => new Date(clockMs);
  const advanceMs = ms => { clockMs += ms; };

  const ownerKey = '["host","inert-operator"]';
  const principal = { iss: 'host', sub: 'inert-operator' };
  const adoptionId = 'adopt-' + 'a'.repeat(24);
  const charterHash = 'sha256:' + 'b'.repeat(64);

  const liveSessions = new Map();
  const historySessions = new Map();
  const pendingRefs = new Map();
  const pendingOwners = new Map();
  const initialPrompts = new Map();
  const notifications = [];
  const spawnCalls = [];
  const resumeCalls = [];
  const terminatedIds = [];
  let nextSeq = 1;

  function makeSessionFile(id) {
    const file = path.join(dir, `${id}.jsonl`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ type: 'session', id, cwd }) + '\n');
    return file;
  }

  function addMain(id) {
    const row = {
      id, cwd, status: 'idle', live: true, sessionFile: makeSessionFile(id),
      principalOwner: principal,
      resWorkflow: { canonicalCwd: cwd, adoptionId, charterHash, via: 'manual' },
    };
    liveSessions.set(id, row);
    return row;
  }
  addMain('main-1');
  addMain('main-2');

  const access = {
    cwd,
    ownerKey,
    write: true,
    async revalidate() {},
    async canReadHistory() { return true; },
  };

  const services = createResearchServices({
    privateDir,
    autoProvisionSupervisor,
    supervisorIdleHibernateMs: idleHibernateMs,
    supervisorExternalWaitHibernateMs: externalWaitHibernateMs,
    supervisorPeriodicCheckMs: periodicCheckMs,
    getSession: id => liveSessions.get(id),
    listSessions: () => [...liveSessions.values()],
    history: () => [...liveSessions.values(), ...historySessions.values()],
    accessFor: async () => access,
    connection: async () => ({ adopted: true, adoptionId, charterHash }),
    joinParticipant: async (_acc, id) => {
      const s = liveSessions.get(id);
      if (s) s.resWorkflow = { canonicalCwd: cwd, adoptionId, charterHash, via: 'manual' };
      return { ok: true };
    },
    detachParticipant: async () => ({ ok: true }),
    verifyParent: async ({ parent }) => {
      if (!parent) throw new Error('missing-parent');
      return { cwd: parent.cwd, ownerKey, adoptionId, charterHash };
    },
    prepareSpawn: async (_cwd, _id, verified) => ({
      canonicalCwd: cwd, adoptionId, charterHash,
      ...(verified?.researchSession ? { researchSession: verified.researchSession } : {}),
    }),
    pendingPluginRefRegistry: {
      file(token, ref) { pendingRefs.set(token, ref); return true; },
      remove(token) { pendingRefs.delete(token); },
    },
    pendingPrincipalOwnerRegistry: {
      file(token, owner) { pendingOwners.set(token, owner); return true; },
      remove(token) { pendingOwners.delete(token); },
    },
    initialPrompts: {
      enqueue(_cwd, prompt, token) { initialPrompts.set(token, prompt); return true; },
      remove(_cwd, token) { initialPrompts.delete(token); },
    },
    spawn: async (_cwd, options) => {
      const ref = pendingRefs.get(options.spawnToken);
      const id = `${ref?.researchSession?.role === SUPERVISOR_ROLE ? 'sup' : 'worker'}-${nextSeq++}`;
      const row = {
        id, cwd, status: 'idle', live: true, sessionFile: makeSessionFile(id),
        principalOwner: pendingOwners.get(options.spawnToken) ?? principal,
        resWorkflow: { canonicalCwd: cwd, adoptionId, charterHash, via: 'spawn' },
        researchSession: ref?.researchSession,
      };
      liveSessions.set(id, row);
      spawnCalls.push({ id, role: ref?.researchSession?.role, options, prompt: initialPrompts.get(options.spawnToken) });
      return { success: true, pid: 10000 + nextSeq };
    },
    resumeSession: async (session, opts) => {
      resumeCalls.push({ id: session.id, sessionFile: session.sessionFile, opts });
      const hist = historySessions.get(session.id) ?? liveSessions.get(session.id);
      if (!hist) return { success: false };
      const revived = { ...hist, status: 'idle', live: true };
      liveSessions.set(session.id, revived);
      historySessions.delete(session.id);
      return { success: true };
    },
    isSessionProcessGone: id => !liveSessions.has(id) || liveSessions.get(id)?.status === 'ended',
    terminateSession: async id => {
      terminatedIds.push(id);
      const row = liveSessions.get(id);
      if (row) {
        liveSessions.delete(id);
        historySessions.set(id, { ...row, status: 'ended', live: false });
      }
      return { terminated: true, outcome: 'terminated' };
    },
    sendShutdownHint: () => true,
    markManualClose: () => {},
    beforeLaunch: async () => {},
    notifyParent: (sessionId, text, promptId) => {
      notifications.push({ sessionId, text, promptId, at: now().toISOString() });
      return true;
    },
    principalForSession: s => s?.principalOwner ?? principal,
    isLocalOperator: () => true,
    availableMemory: () => 4 * 1024 * 1024 * 1024,
  });

  // Override Date.now inside supervisor service indirectly? No, createResearchServices doesn't pass `now`,
  // so for time-sensitive tests we can also construct createResearchSupervisorService directly or inspect timestamps.
  return {
    dir, cwd, privateDir, access, principal, services,
    liveSessions, historySessions, notifications, spawnCalls, resumeCalls, terminatedIds,
    cleanup() {
      services.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('default-on persistent supervisor spans multiple plans, exempt from Multi-Agent capacity, and is replaced ONLY when Main Agent changes', async () => {
  const h = makeHarness({ autoProvisionSupervisor: true });
  try {
    const snap0 = await h.services.collaboration.snapshot(h.access);
    const snap1 = await h.services.collaboration.mutate(h.access, {
      action: 'select-main', sessionId: 'main-1', expectedRevision: snap0.revision,
    }, { principal: h.principal });

    // Supervisor is provisioned automatically for tenure-1
    assert.ok(snap1.supervision);
    assert.equal(snap1.supervision.enabled, true);
    assert.equal(snap1.supervision.mainSessionId, 'main-1');
    const sup1Id = snap1.supervision.supervisorSessionId;
    assert.ok(sup1Id, 'expected persistent supervisor sessionId');
    assert.equal(h.spawnCalls.length, 1);
    assert.equal(h.spawnCalls[0].role, SUPERVISOR_ROLE);
    assert.match(h.spawnCalls[0].prompt, /tenure-persistent Research Mainline & Progress Supervisor/);

    // Limit Multi-Agent concurrency to 1: the persistent supervisor MUST NOT consume that slot!
    const snap2 = await h.services.collaboration.mutate(h.access, {
      action: 'limits', maxMultiAgents: 1, maxSubagents: 2, expectedRevision: snap1.revision,
    }, { principal: h.principal });

    // Dispatch Plan 1 (1 worker) — succeeds despite maxMultiAgents=1 because supervisor is capacity-exempt
    const plan1 = await h.services.dispatch.handle({
      body: {
        sessionId: 'main-1', action: 'plan', planId: 'p1', concurrency: 1,
        tasks: [{ id: 't1', role: 'research-numerics', task: 'Run benchmark 1', stage: '2-experiment' }],
      },
      principal: h.principal,
    });
    assert.equal(plan1.plans.length, 1);
    assert.equal(plan1.plans[0].tasks[0].status, 'running');
    const worker1Id = plan1.plans[0].tasks[0].sessionId;
    assert.ok(worker1Id);

    // Supervisor can inspect ALL tenure plans via research_dispatch status (and is never gated by decisionRequired)
    const supDispatchStatus = await h.services.dispatch.handle({
      body: { sessionId: sup1Id, action: 'status' },
      principal: h.principal,
    });
    assert.equal(supDispatchStatus.decisionRequired, false);
    assert.equal(supDispatchStatus.childrenPending, false);
    assert.equal(supDispatchStatus.plans.length, 1);
    assert.equal(supDispatchStatus.plans[0].clientPlanId, 'p1');
    assert.ok(supDispatchStatus.crossPlanPeers.some(peer => peer.sessionId === worker1Id));

    // Supervisor wakeup received plan_dispatched event after tick
    await h.services.tick();
    assert.ok(h.notifications.some(n => n.sessionId === sup1Id && n.text.includes('plan_dispatched')));

    // Worker 1 completes Plan 1 -> Main dispatches Plan 2 -> SAME supervisor persists!
    await h.services.dispatch.handle({
      body: { sessionId: worker1Id, action: 'report', status: 'completed', summary: 'Benchmark 1 complete', evidence: ['out.json'] },
      principal: h.principal,
    });
    const plan2 = await h.services.dispatch.handle({
      body: {
        sessionId: 'main-1', action: 'plan', planId: 'p2', concurrency: 1,
        tasks: [{ id: 't2', role: 'research-critic', task: 'Audit benchmark 1', stage: '3-review' }],
      },
      principal: h.principal,
    });
    assert.equal(plan2.plans[0].clientPlanId, 'p2');
    const snapAfterP2 = await h.services.collaboration.snapshot(h.access);
    assert.equal(snapAfterP2.supervision.supervisorSessionId, sup1Id, 'same supervisor must persist across Plan 1 -> Plan 2');

    // Switch Main Agent to main-2 -> old supervisor is retired & terminated, NEW supervisor created for tenure-2!
    const snapMain2 = await h.services.collaboration.mutate(h.access, {
      action: 'select-main', sessionId: 'main-2', expectedRevision: snapAfterP2.revision,
    }, { principal: h.principal });
    assert.ok(h.terminatedIds.includes(sup1Id), 'old supervisor process must terminate on Main Agent switch');
    const sup2Id = snapMain2.supervision.supervisorSessionId;
    assert.ok(sup2Id && sup2Id !== sup1Id, 'new Main Agent must get a fresh persistent supervisor');
  } finally {
    h.cleanup();
  }
});

test('cold hibernation preserves cross-plan peer visibility and transparently wakes supervisor on worker message', async () => {
  // Set idleHibernateMs=0 so idle supervisor immediately hibernates on tick when no pending events exist
  const h = makeHarness({ autoProvisionSupervisor: true, idleHibernateMs: 0 });
  try {
    const snap0 = await h.services.collaboration.snapshot(h.access);
    const snap1 = await h.services.collaboration.mutate(h.access, {
      action: 'select-main', sessionId: 'main-1', expectedRevision: snap0.revision,
    }, { principal: h.principal });
    const supId = snap1.supervision.supervisorSessionId;
    assert.ok(supId);

    // Tick with 0 pending events and idleHibernateMs=0 -> supervisor hibernates!
    await h.services.tick();
    const snapHib = await h.services.collaboration.snapshot(h.access);
    assert.equal(snapHib.supervision.status, 'hibernated');
    assert.equal(h.services.supervisor.isHibernatedSupervisor(supId), true);
    assert.equal(h.liveSessions.has(supId), false, 'hibernated supervisor process should be stopped to save RAM');

    // Dispatch a plan worker while supervisor is hibernated
    const p1 = await h.services.dispatch.handle({
      body: {
        sessionId: 'main-1', action: 'plan', planId: 'p-hib', concurrency: 1,
        tasks: [{ id: 'w1', role: 'research-numerics', task: 'Compute DFT energies', stage: '2-experiment' }],
      },
      principal: h.principal,
    });
    const workerId = p1.plans[0].tasks[0].sessionId;

    // Worker still sees hibernated supervisor in crossPlanPeers!
    const wStatus = await h.services.dispatch.handle({
      body: { sessionId: workerId, action: 'status' },
      principal: h.principal,
    });
    const supPeer = wStatus.crossPlanPeers.find(peer => peer.sessionId === supId);
    assert.ok(supPeer, 'hibernated supervisor must remain visible in crossPlanPeers');
    assert.equal(supPeer.state, 'in_progress');
    assert.equal(supPeer.rawStatus, 'hibernated');

    // Worker sends a peer request to the hibernated supervisor -> succeeds AND transparently wakes supervisor!
    const sent = await h.services.communication.handle({
      body: {
        sessionId: workerId, action: 'send', to: supId, crossPlan: true,
        kind: 'request', requestId: 'req-wake-sup-1',
        summary: 'Confirming whether Ba-doped structure check matches current stage',
      },
      principal: h.principal,
    });
    assert.equal(sent.status, 'ok');
    assert.ok(h.resumeCalls.some(c => c.id === supId), 'messaging hibernated supervisor must trigger resumeSession');
    assert.equal(h.liveSessions.has(supId), true, 'supervisor should be live again after resume');
  } finally {
    h.cleanup();
  }
});

test('stall diagnosis: 3-round lip-service auto-fuse, user_prompt unlock, pi-goal-hermes mutual exclusion, and supervisor report_state', async () => {
  const h = makeHarness({ autoProvisionSupervisor: true });
  try {
    const snap0 = await h.services.collaboration.snapshot(h.access);
    const snap1 = await h.services.collaboration.mutate(h.access, {
      action: 'select-main', sessionId: 'main-1', expectedRevision: snap0.revision,
    }, { principal: h.principal });
    const supId = snap1.supervision.supervisorSessionId;

    const zeroDiff = {
      substantiveActions: 0,
      dispatchedPlans: [],
      executedCommands: [],
      modifiedCodeOrDataFiles: [],
      modifiedDocOrNoteFiles: ['研究进度.md'],
      readOnlyCalls: 2,
      askedUser: false,
      errorCount: 0,
      repeatedErrorSignature: null,
      tunnelVisionSignal: null,
      lastAssistantSummary: '好的，我已更新研究进度.md，接下来我会推进计算。',
      hadUserStopIntent: false,
    };

    // Mutual exclusion: when pi-goal-hermes is active, zero-action turn_settled MUST NOT trigger stall push
    const hermesRes = await h.services.supervisor.handleExtensionEvent({
      body: { sessionId: 'main-1', eventType: 'turn_settled', payload: { actionDiff: zeroDiff, goalHermesActive: true } },
      principal: h.principal,
    });
    assert.equal(hermesRes.supervision.activeGoalHermes, true);
    assert.equal(hermesRes.supervision.stallRounds, 0);

    // Disable pi-goal-hermes -> Rounds 1, 2, 3 trigger stall_check, lip_service_alert, final_escalation
    for (const [round, marker] of [[1, 'stall_check'], [2, 'lip_service_alert'], [3, 'final_escalation']]) {
      h.notifications.length = 0;
      const res = await h.services.supervisor.handleExtensionEvent({
        body: { sessionId: 'main-1', eventType: 'turn_settled', payload: { actionDiff: zeroDiff, goalHermesActive: false } },
        principal: h.principal,
      });
      // Reset delivery throttle by acknowledging receipt
      const notif = h.notifications.find(n => n.sessionId === supId);
      assert.ok(notif, `expected supervisor wakeup at round ${round}`);
      assert.match(notif.text, new RegExp(marker));
      h.services.supervisor.acknowledgeReceipt(supId, notif.promptId);
      assert.equal(res.supervision.stallRounds, round);
      assert.equal(res.supervision.fused, false);
    }

    // Round 4 -> AUTO-FUSE into status='stalled', diagnosis='LIP_SERVICE_STALL', NO more supervisor wakeup!
    h.notifications.length = 0;
    const fusedRes = await h.services.supervisor.handleExtensionEvent({
      body: { sessionId: 'main-1', eventType: 'turn_settled', payload: { actionDiff: zeroDiff, goalHermesActive: false } },
      principal: h.principal,
    });
    assert.equal(fusedRes.supervision.fused, true);
    assert.equal(fusedRes.supervision.status, 'stalled');
    assert.equal(fusedRes.supervision.diagnosis.category, 'LIP_SERVICE_STALL');
    assert.equal(h.notifications.filter(n => n.sessionId === supId).length, 0);

    // New user_prompt clears fuse automatically!
    const unlocked = await h.services.supervisor.handleExtensionEvent({
      body: { sessionId: 'main-1', eventType: 'user_prompt', payload: { promptExcerpt: '请立刻拉取真实 Ba 数据并跑分析', hadUserStopIntent: false, goalHermesActive: false } },
      principal: h.principal,
    });
    assert.equal(unlocked.supervision.fused, false);
    assert.equal(unlocked.supervision.stallRounds, 0);

    // Only supervisor may call report_state
    await assert.rejects(
      () => h.services.supervisor.handleSupervisorReport({
        body: { sessionId: 'main-1', category: 'ON_TRACK', summary: 'Spoofed' },
        principal: h.principal,
      }),
      err => err.code === 'research-supervisor-only',
    );

    // Supervisor schedules RESOURCE_EXTERNAL_WAIT (HPC queue)
    const extWait = await h.services.supervisor.handleSupervisorReport({
      body: {
        sessionId: supId,
        category: 'RESOURCE_EXTERNAL_WAIT',
        summary: 'HPC Ba-doping job 4821 running; no parallel local blocker left',
        externalWaitMinutes: 15,
        externalWaitReason: 'HPC Slurm job 4821 running',
        evidence: ['研究进度.md'],
      },
      principal: h.principal,
    });
    assert.equal(extWait.supervision.status, 'waiting_external');
    assert.ok(extWait.supervision.nextExternalCheckAt);
    assert.equal(extWait.supervision.externalWaitReason, 'HPC Slurm job 4821 running');

    // Supervisor records MAIN_ASSERTED_COMPLETE -> moves to standby and suppresses further stall pushes
    const completeRes = await h.services.supervisor.handleSupervisorReport({
      body: {
        sessionId: supId,
        category: 'MAIN_ASSERTED_COMPLETE',
        summary: 'Main Agent insisted stage goals are satisfied with rationale; respecting decision and standing by.',
      },
      principal: h.principal,
    });
    assert.equal(completeRes.supervision.status, 'standby');
    assert.equal(completeRes.supervision.diagnosis.category, 'MAIN_ASSERTED_COMPLETE');

    const quietTurn = await h.services.supervisor.handleExtensionEvent({
      body: { sessionId: 'main-1', eventType: 'turn_settled', payload: { actionDiff: zeroDiff, goalHermesActive: false } },
      principal: h.principal,
    });
    assert.equal(quietTurn.supervision.stallRounds, 0, 'settled MAIN_ASSERTED_COMPLETE must suppress further stall pushes');
  } finally {
    h.cleanup();
  }
});
