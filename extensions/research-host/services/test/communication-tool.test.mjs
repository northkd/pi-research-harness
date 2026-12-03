import test from 'node:test';
import assert from 'node:assert/strict';
import { registerWorkbenchCommunicationTool, createResearchCommunicationClient } from '../../../releases/harness-0.20-ee2e0e0/extensions/research-loop/src/workbench-communication-tool.mjs';
import { registerWorkbenchDispatchTool } from '../../../releases/harness-0.20-ee2e0e0/extensions/research-loop/src/workbench-dispatch-tool.mjs';

function toolFixture(request) {
  const tools = new Map(), hooks = new Map(), wakes = [];
  registerWorkbenchCommunicationTool({ registerTool: tool => tools.set(tool.name, tool), on: (name, fn) => hooks.set(name, fn), sendUserMessage: (...args) => wakes.push(args) }, { request });
  return { tools, hooks, wakes };
}
test('recovery wakes unprocessed durable messages after restart/turn end and stops bounded reminders', async () => {
  const inbox = { status: 'ok', sessionId: 'lead', messages: [{ id: 'message-test', processed: false }] };
  const f = toolFixture(async () => inbox);
  await f.hooks.get('session_start')({}, {});
  await f.hooks.get('agent_end')({}, {});
  await f.hooks.get('agent_end')({}, {});
  assert.equal(f.wakes.length, 2);
  inbox.messages[0].processed = true;
  await f.hooks.get('agent_end')({}, {});
  assert.equal(f.wakes.length, 2);
});
test('explicit user abort does not auto-resume messages', async () => {
  const f = toolFixture(async () => ({ sessionId: 'lead', messages: [{ id: 'one', processed: false }] }));
  await f.hooks.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'aborted' }] }, {});
  assert.equal(f.wakes.length, 0);
});
test('recovery ignores routine progress and partial results even from an older host', async () => {
  const f = toolFixture(async () => ({ sessionId: 'lead', messages: [
    { id: 'progress', kind: 'progress', processed: false },
    { id: 'checkpoint', kind: 'result', status: 'partial', processed: false },
  ] }));
  await f.hooks.get('session_start')({}, {});
  await f.hooks.get('agent_end')({}, {});
  assert.equal(f.wakes.length, 0);
});
test('an interrupted or retrying turn cannot queue a stale inbox reminder', async () => {
  const f = toolFixture(async () => ({ sessionId: 'lead', messages: [{ id: 'request', kind: 'request', processed: false }] }));
  await f.hooks.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'error' }] }, {});
  await f.hooks.get('agent_end')({ willRetry: true, messages: [{ role: 'assistant', stopReason: 'stop' }] }, {});
  assert.equal(f.wakes.length, 0);
  await f.hooks.get('agent_end')({ messages: [{ role: 'assistant', stopReason: 'stop' }] }, {});
  assert.equal(f.wakes.length, 1);
});
test('an already queued notification or user turn does not get a duplicate recovery wakeup', async () => {
  let reads = 0;
  const f = toolFixture(async () => { reads++; return { sessionId: 'lead', messages: [{ id: 'result', kind: 'result', status: 'completed', processed: false }] }; });
  await f.hooks.get('agent_end')({}, { hasPendingMessages: () => true });
  assert.equal(reads, 0); assert.equal(f.wakes.length, 0);
  await f.hooks.get('agent_end')({}, { hasPendingMessages: () => false });
  assert.equal(f.wakes.length, 1, 'unhandled delivery still recovers once the queue is clear');
});
test('a received and acknowledged request still recovers until an actual reply resolves it', async () => {
  const f = toolFixture(async () => ({ sessionId: 'lead', messages: [{ id: 'waiting-request', kind: 'request', processed: true, resolved: false }] }));
  await f.hooks.get('session_start')({}, {});
  assert.equal(f.wakes.length, 1);
});
test('native communication derives caller identity; tool parameters cannot impersonate another session', async () => {
  let sent;
  const client = createResearchCommunicationClient({ readContext: async () => ({ sessionId: 'actual' }),
    resolveAuth: () => ({ baseUrl: 'http://127.0.0.1:8000', token: 'synthetic' }),
    fetchImpl: async (_url, options) => { sent = JSON.parse(options.body); return new Response(JSON.stringify({ status: 'ok' })); } });
  const ctx = { sessionManager: { getSessionId: () => 'actual' } };
  await assert.rejects(client(ctx, { action: 'pending', sessionId: 'victim' }), /unknown-field/);
  await client(ctx, { action: 'pending' }); assert.equal(sent.sessionId, 'actual');
});
test('one lead approval covers retries, delegates and headless reloads of the same workbench', async () => {
  const requests = [], entries = [];
  const context = { sessionId: 'lead', cwd: '/synthetic/project', ownerKey: 'owner', charterHash: 'charter', adoptionId: 'adoption' };
  const tasks = Array.from({ length: 21 }, (_, i) => ({
    id: 'task-' + i, role: 'research-worker', task: 'Independent item ' + i, stage: '2-experiment',
  }));
  let prompts = 0;
  for (const hasUI of [false, true, false]) {
    let tool;
    const ctx = { hasUI, ui: { confirm() { prompts++; return true; } },
      sessionManager: { getSessionId: () => context.sessionId, getEntries: () => entries } };
    registerWorkbenchDispatchTool({ registerTool: value => { tool = value; },
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }) }, {
      readContext: async () => ({ ...context }),
      request: async (_ctx, body) => { requests.push(body); return { status: 'ok', sessionId: context.sessionId, plans: [] }; },
    });
    if (!hasUI && !entries.length) {
      const reply = await tool.execute('test', { action: 'plan', planId: 'initial', tasks }, undefined, undefined, ctx);
      assert.equal(reply.details.error, 'research-dispatch-initial-plan-confirmation-required');
      assert.equal(requests.length, 0);
      continue;
    }
    for (const body of [{ action: 'plan', planId: 'initial', tasks }, { action: 'plan', planId: 'initial', tasks },
      { action: 'delegate', planId: 'coordinator', task: 'Coordinate the investigation', stage: '2-experiment' }]) {
      const reply = await tool.execute('test', body, undefined, undefined, ctx);
      assert.equal(reply.details.status, 'ok', reply.details.error);
    }
  }
  assert.deepEqual(requests.map(r => r.action), ['plan', 'plan', 'delegate', 'plan', 'plan', 'delegate']);
  assert.deepEqual(requests[0].tasks, tasks);
  assert.equal(prompts, 1);
  assert.deepEqual(entries.map(e => e.customType), ['research-dispatch-scope-approval']);
});

test('a readonly branch automatically passes its restriction to new plans and coordinators', async () => {
  let tool; const requests = [];
  const ctx = { sessionManager: { getSessionId: () => 'branch' } };
  registerWorkbenchDispatchTool({ registerTool: value => { tool = value; } }, {
    readContext: async () => ({ sessionId: 'branch', researchSession: { parentSessionId: 'lead', readOnly: true } }),
    request: async (_ctx, body) => { requests.push(body); return { status: 'ok', plans: [] }; },
  });
  for (const action of ['plan', 'delegate']) await tool.execute('test', { action, planId: 'jobs' }, undefined, undefined, ctx);
  assert.deepEqual(requests.map(body => body.readOnly), [true, true]);
});

test('automatic planning refuses a mismatched native session before dispatch', async () => {
  let tool, calls = 0;
  registerWorkbenchDispatchTool({ registerTool: value => { tool = value; } }, {
    readContext: async () => ({ sessionId: 'foreign', charterHash: 'hash' }),
    request: async () => { calls++; return { status: 'ok', plans: [] }; },
  });
  const reply = await tool.execute('test', { action: 'plan', planId: 'initial', tasks: [] }, undefined, undefined,
    { sessionManager: { getSessionId: () => 'lead' } });
  assert.equal(reply.details.error, 'research-dispatch-session-not-joined'); assert.equal(calls, 0);
});

test('verified clean formal child uses native graceful shutdown only after settled', async () => {
  let shutdowns = 0;
  const binding = { sessionId: 'worker', adoptionId: 'adopt-' + 'a'.repeat(24), charterHash: 'sha256:' + 'b'.repeat(64),
    researchSession: { origin: 'research_session', parentSessionId: 'lead' } };
  const reportReceipt = { id: 'report-native', sessionId: 'worker', parentSessionId: 'lead',
    adoptionId: binding.adoptionId, charterHash: binding.charterHash, status: 'completed', persisted: true };
  const hooks = new Map(); let tool;
  registerWorkbenchCommunicationTool({ registerTool: value => { tool = value; }, on: (name, fn) => hooks.set(name, fn) }, {
    request: async () => ({ status: 'ok', reportReceipt }), readContext: async () => binding,
    retirementProbe: async ({ scope }) => ({ ...scope, complete: true, observedAt: Date.now(), backgroundTasks: [], subagents: [],
      formalChildren: [], supervisorRequests: [], descendantProcesses: [], heldLocks: [], unknownTools: [] }),
  });
  const ctx = { cwd: '/synthetic/project', sessionManager: { getSessionId: () => 'worker', getEntries: () => [] },
    isIdle: () => true, hasPendingMessages: () => false, shutdown: () => { shutdowns++; } };
  await tool.execute('report-tool', { action: 'report', requestId: 'actual-result', status: 'completed', summary: 'Scoped work finished' }, undefined, undefined, ctx);
  assert.equal(shutdowns, 0);
  await hooks.get('agent_settled')({}, ctx);
  assert.equal(shutdowns, 1);
  await hooks.get('agent_settled')({}, ctx);
  assert.equal(shutdowns, 1);
});
