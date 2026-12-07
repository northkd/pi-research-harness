import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as flush } from 'node:timers/promises';
import { registerSubagentFanout } from '../extensions/research-loop/src/subagent-fanout.mjs';
import { setLatestRouterDecision } from '../extensions/research-loop/src/dispatch-router-state.mjs';
import { buildDelegationGuidance, buildSubagentRoutingAddendum, tierModelCandidates } from '../extensions/research-loop/src/delegation-policy.mjs';
import { taskPermissionAllowsOperation } from '../extensions/research-loop/src/task-permissions.mjs';

const requestEvent = 'subagents:rpc:v1:request';
const makeTasks = n => Array.from({ length: n }, (_, i) => 'Inspect file ' + i);
function fixture(options = {}, { bridge = true, cwd = process.cwd() } = {}) {
  const hooks = new Map(), requests = [], statuses = [], bus = new EventEmitter();
  const ctx = { cwd, sessionManager: { getSessionId: () => 'session-A' }, ui: { setStatus: (...args) => statuses.push(args) } };
  const events = {
    on(name, fn) { bus.on(name, fn); return () => bus.off(name, fn); },
    emit: (name, data) => bus.emit(name, data),
  };
  const f = { ctx, requests, statuses, events, bus };
  const pi = { events, on: (name, fn) => hooks.set(name, fn), registerTool: tool => { f.tool = tool; } };
  const tool = registerSubagentFanout(pi, { env: {}, readAvailableMemoryMiB: () => 3000, ...options });
  events.on(requestEvent, req => {
    requests.push(req);
    if (bridge) f.reply(req);
  });
  f.reply = (req, error) => {
    const id = 'run-' + requests.indexOf(req);
    events.emit('subagents:rpc:v1:reply:' + req.requestId, {
      version: 1, method: 'spawn', requestId: req.requestId, success: !error,
      ...(error ? { error: { code: 'execution_failed', message: error } } : { data: { details: { asyncId: id, asyncDir: '/tmp/' + id } } }),
    });
  };
  f.emit = (name, event, caller = ctx) => hooks.get(name)(event, caller);
  f.start = (extra = {}, caller = ctx) => f.emit('before_agent_start', {
    prompt: 'Continue', messageType: 'user', systemPromptOptions: { selectedTools: ['subagent_fanout'] }, ...extra,
  }, caller);
  f.call = (toolName, input, toolCallId = 'call') => f.emit('tool_call', { toolName, input, toolCallId });
  f.result = (toolName, input, extra = {}) => f.emit('tool_result', { toolName, input, toolCallId: 'call', isError: false, ...extra });
  f.settle = async (extra = {}) => { f.emit('agent_settled', { aborted: false, ...extra }); await flush(); };
  f.run = async input => (await tool.execute('fan', input, undefined, undefined, ctx)).details;
  f.start();
  return f;
}

test('one child uses flat detached RPC fields and the policy default for each role', async () => {
  for (const [role, tier] of Object.entries({
    scout: 'worker', worker: 'worker', researcher: 'worker', delegate: 'worker',
    reviewer: 'commander', oracle: 'commander', 'evidence-auditor': 'intelligence',
  })) {
    const f = fixture();
    const result = await f.run({ role, tasks: ['Inspect'], worktree: true });
    const model = tierModelCandidates(tier)[0];
    assert.deepEqual(result, { status: 'launched', role, count: 1, tier, effectiveConcurrency: 1, memAvailableMiB: 3000, model, runId: 'run-0', asyncDir: '/tmp/run-0' });
    const [req] = f.requests;
    assert.equal(req.version, 1); assert.equal(req.method, 'spawn'); assert.ok(req.requestId);
    assert.deepEqual(req.params, { agent: role, task: 'Inspect', model, async: true, context: 'fresh', worktree: true });
  }
});

test('native named batch carries exactly the requested children and optional overrides', async () => {
  const f = fixture(), tasks = makeTasks(2);
  const r = await f.run({ role: 'worker', tasks, tier: 'commander', model: 'test/explicit', worktree: true });
  assert.equal(r.tier, 'commander');
  assert.deepEqual(f.requests[0].params, { workflow: 'parallel', args: { tasks: tasks.map(task => ({ agent: 'worker', task })) },
    async: true, context: 'fresh', model: 'test/explicit', worktree: true });
});

test('adaptive ceilings at each threshold preserve all twelve tasks on main and child sessions', async () => {
  for (const [memory, main, child] of [[3000,5,3], [2560,5,3], [2559,3,2], [1536,3,2], [1535,2,2], [1200,2,2], [1199,1,1], [0,1,1]]) {
    for (const [isChild, cap] of [[false, main], [true, child]]) {
      const f = fixture({ readAvailableMemoryMiB: () => memory, isMultiAgentChild: () => isChild });
      const tasks = makeTasks(12);
      for (const concurrency of [undefined, 5, 1]) {
        const r = await f.run({ role: 'scout', tasks, concurrency });
        assert.equal(r.memAvailableMiB, memory);
        assert.equal(r.effectiveConcurrency, Math.min(concurrency ?? cap, cap));
        const p = f.requests.at(-1).params;
        assert.equal(p.globalConcurrencyLimit, r.effectiveConcurrency);
        assert.deepEqual(p.args.tasks.map(t => t.task), tasks);
        assert.equal(p.worktree, undefined);
      }
    }
  }
});

const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), '.pi', 'agent');
const native = path.join(agentDir, 'npm/node_modules/pi-subagents/src');
const versionFile = path.join(agentDir, 'install/current-version');

test('fanout declares a prompt snippet and compact tool guidelines', () => {
  const { promptSnippet, promptGuidelines } = fixture().tool;
  assert.ok(promptSnippet?.trim());
  assert.ok(Array.isArray(promptGuidelines) && promptGuidelines.length >= 1 && promptGuidelines.length <= 2);
  for (const rule of promptGuidelines) assert.ok(rule.trim());
});

test('Pi renders the selected fanout declaration in tools and rules', async t => {
  const entry = 'node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js';
  const candidates = [new URL('../' + entry, import.meta.url)];
  if (existsSync(versionFile)) {
    candidates.push(pathToFileURL(path.join(agentDir, 'install/releases', readFileSync(versionFile, 'utf8').trim(), entry)));
  }
  const builder = candidates.find(candidate => existsSync(candidate));
  if (!builder) return t.skip('Pi prompt builder is not installed');
  const { buildSystemPromptSections } = await import(builder.href);
  const { name, promptSnippet, promptGuidelines } = fixture().tool;
  const sections = buildSystemPromptSections({
    cwd: process.cwd(), selectedTools: [name], toolSnippets: { [name]: promptSnippet }, toolGuidelines: { [name]: promptGuidelines },
  });
  assert.ok(sections.tools.split('\n').includes(`- ${name}: ${promptSnippet}`));
  for (const rule of promptGuidelines) assert.ok(sections.rules.split('\n').includes(`- ${rule}`));
});

// Exercise the installed private spawnParams through its PUBLIC event bridge.
// Managed Pi provides the package's peer dependencies from its own install.
test('installed spawnParams, named resource, and native workflow semaphore accept and drain the emitted batches', {
  skip: !existsSync(path.join(native, 'extension/rpc.js')) && 'pi-subagents is not installed',
}, async t => {
  if (existsSync(versionFile)) {
    const sdk = pathToFileURL(path.join(agentDir, 'install/releases', readFileSync(versionFile, 'utf8').trim(), 'package.json')).href;
    const loader = registerHooks({ resolve(name, context, next) {
      return next(name, /^(?:typebox(?:\/|$)|@earendil-works\/)/.test(name) ? { ...context, parentURL: sdk } : context);
    } });
    t.after(() => loader.deregister());
  }
  const { registerSubagentRpcBridge } = await import(path.join(native, 'extension/rpc.js'));
  const { resolveWorkflowResource } = await import(path.join(native, 'workflows/workflow-resources.js'));
  const { runWorkflowScript, validateWorkflowScript } = await import(path.join(native, 'workflows/scripted-workflow.js'));
  const f = fixture({}, { bridge: false });
  const accepted = [];
  const rpc = registerSubagentRpcBridge({ events: f.events, getContext: () => f.ctx, execute: async (_id, p) => {
    accepted.push(p);
    return { content: [], details: { runId: 'native', asyncDir: '/tmp/native' } };
  } });
  t.after(() => rpc.dispose());
  for (const [count, cap] of [[1,1], [2,2], [12,2], [12,1]]) {
    const tasks = makeTasks(count);
    if (count > 2) tasks[0] += ' including the literal {task} and a "quote"';
    const result = await f.run({ role: 'worker', tasks, concurrency: cap, worktree: true });
    assert.equal(result.status, 'launched', result.error);
    const p = accepted.at(-1);
    assert.equal(p.context, 'fresh'); assert.equal(p.worktree, true); assert.equal(p.async, true);
    if (count === 1) { assert.equal(p.output, true); continue; }
    const script = p.workflowScript ?? resolveWorkflowResource(p.workflow, p.args).resource.script;
    assert.deepEqual(validateWorkflowScript(script, { maxSubagentSpawnsPerRun: 24 }).errors, []);
    let active = 0, peak = 0;
    const seen = [];
    // Hold the first wave until every permitted slot is occupied.
    const firstWave = Promise.withResolvers();
    await runWorkflowScript({ script, args: p.args, globalConcurrencyLimit: p.globalConcurrencyLimit ?? 5, timeoutMs: 5000,
      async launch(key, params) {
        peak = Math.max(peak, ++active);
        seen.push(params.task); assert.equal(params.agent, 'worker');
        if (active === cap) firstWave.resolve();
        await firstWave.promise; await flush(); active--;
        return { key, ok: true, output: 'ok' };
      },
    });
    assert.deepEqual(seen.sort(), [...tasks].sort());
    assert.equal(peak, cap);
  }
  const bad = { ...f.requests[1], params: { ...f.requests[1].params, globalConcurrencyLimit: 1 } };
  const rejection = new Promise(resolve => f.bus.once('subagents:rpc:v1:reply:' + bad.requestId, resolve));
  f.events.emit(requestEvent, bad);
  assert.match((await rejection).error.message, /capacity overrides/i);
});

test('auto model fallback follows the tier chain only for definite quota or model rejections', async () => {
  for (const message of ['quota exhausted', 'Rate limit', 'HTTP 429', 'model-unavailable', 'model not found']) {
    const f = fixture({}, { bridge: false });
    f.events.on(requestEvent, req => f.reply(req, f.requests.length === 1 ? message : undefined));
    const r = await f.run({ role: 'scout', tier: 'commander', tasks: ['inspect'] });
    const models = tierModelCandidates('commander');
    assert.deepEqual(f.requests.map(req => req.params.model), models.slice(0, 2));
    assert.equal(r.model, models[1]); assert.deepEqual(r.fallbacks, [{ model: models[0], reason: message }]);
  }
  for (const [model, error] of [['test/pinned', 'quota exhausted'], [undefined, 'invalid worktree']]) {
    const f = fixture({}, { bridge: false });
    f.events.on(requestEvent, req => f.reply(req, error));
    assert.deepEqual(await f.run({ role: 'worker', tasks: ['fix'], model }), { status: 'failed', error });
    assert.equal(f.requests.length, 1);
  }
});

test('schema limits and direct invocation reject invalid inputs before RPC', async () => {
  const f = fixture(), schema = f.tool.parameters;
  assert.deepEqual(schema.required, ['role', 'tasks']);
  assert.equal(schema.properties.tasks.maxItems, 12);
  for (const patch of [{ tasks: [] }, { tasks: makeTasks(13) }, { tasks: ['  '] }, { role: 'other' },
    { tier: 'heavy' }, { model: 'bare' }, { concurrency: 0 }, { concurrency: 2.5 }, { concurrency: 6 }, { worktree: 'yes' }]) {
    assert.equal((await f.run({ role: 'worker', tasks: ['fix'], ...patch })).error, 'invalid-parameters');
  }
  assert.equal(f.requests.length, 0);
});

test('prompt and verified workbench read-only modes constrain each child, survive neutral turns and block workers', async () => {
  for (const joined of [false, true]) {
    const f = fixture({ readWorkbenchRecordContext: () => joined ? { researchSession: { readOnly: true } } : null });
    if (!joined) { f.start({ prompt: 'Read-only mode.' }); f.start(); }
    assert.deepEqual(await f.run({ role: 'worker', tasks: ['fix'] }), { status: 'blocked', error: 'read-only-mode' });
    assert.equal(f.requests.length, 0);
    const r = await f.run({ role: 'delegate', tasks: makeTasks(5) });
    assert.equal(r.effectiveConcurrency, joined ? 3 : 5);
    for (const { task } of f.requests[0].params.args.tasks) assert.match(task, /^Read-only inspection\..*\nInspect/);
    f.emit('input', { source: 'interactive', text: 'You may edit files.' });
    assert.equal((await f.run({ role: 'worker', tasks: ['fix'] })).status, joined ? 'blocked' : 'launched');
  }
});

test('brake counts distinct targets, resets on either delegation tool, and blocks once per turn', () => {
  for (const delegate of ['subagent', 'subagent_fanout']) {
    const f = fixture();
    for (const target of ['a', 'a', 'b', 'c', 'd']) assert.equal(f.call('read', { path: target }), undefined);
    f.call(delegate, {});
    for (const name of ['ls', 'grep', 'find', 'read']) assert.equal(f.call(name, { path: name }), undefined);
    const decision = f.call('bash', { command: 'rg needle src | head' });
    assert.equal(decision.block, true); assert.match(decision.reason, /subagent_fanout\(\{ role: "scout"/);
    f.call(delegate, {});
    for (const task of makeTasks(8)) assert.equal(f.call('read', { path: task }), undefined);
    f.start();
    assert.equal(f.call('grep', { path: '.', pattern: 'new-pattern' }).block, true);
  }
});

test('brake recommends the exact batch call available in the current tool selection', () => {
  const f = fixture({ serialExploreThreshold: 1, defaultActive: true });
  f.start({ systemPromptOptions: { selectedTools: ['read', 'subagent_fanout', 'subagent'] } });
  const fresh = f.call('read', { path: 'a' });
  assert.equal(fresh.block, true);
  assert.ok(fresh.reason.includes('subagent_fanout({ role: "scout", tasks: ["Inspect <first target>", "Inspect <second target>"] })'));

  f.start({ systemPromptOptions: { selectedTools: ['read', 'subagent'] } });
  const legacy = f.call('read', { path: 'b' });
  const policy = JSON.parse(readFileSync(new URL('../extensions/research-loop/model-policy.json', import.meta.url), 'utf8'));
  assert.equal(legacy.block, true);
  assert.doesNotMatch(legacy.reason, /subagent_fanout/);
  assert.ok(legacy.reason.includes(`subagent({ workflow: "parallel", args: { tasks: [{ agent: "scout", task: "Inspect <first target>" }, { agent: "scout", task: "Inspect <second target>" }] }, model: "${policy.tiers.worker.models[0]}", async: true, options: { context: "fresh" } })`));
});

test('only direct inspection trips the brake, with active delegation, outside native children', () => {
  const f = fixture({ serialExploreThreshold: 1 });
  for (const name of ['research_dispatch', 'research_communication', 'research_loop', 'ask_user', 'edit', 'write', 'mainline_supervision', 'subagent', 'subagent_fanout']) {
    assert.equal(f.call(name, {}), undefined);
  }
  for (const command of ['npm test', 'sed -i s/a/b/ foo', "sed '1w copy' a", "awk -i inplace '{print}' a", 'cat a > b', 'find . -delete', 'ls && make', 'rg x | tee file']) {
    assert.equal(f.call('bash', { command }), undefined, command);
  }
  for (const command of ['rg x', 'grep x a', 'find .', 'ls', 'cat a', 'head a', 'tail a', "sed -n '1p' a", "awk '{print $1}' a", 'wc -l a', 'git status', 'git diff', 'git log']) {
    f.start(); f.call('subagent_fanout', {});
    assert.equal(f.call('bash', { command })?.block, true, command);
  }
  for (const options of [{ env: { PI_SUBAGENT_CHILD: '1' } }, {}]) {
    const g = fixture({ serialExploreThreshold: 1, ...options });
    g.start({ systemPromptOptions: { selectedTools: options.env ? ['subagent'] : ['read'] } });
    assert.equal(g.call('read', { path: 'a' }), undefined);
  }
  f.start({ systemPromptOptions: {} });
  assert.equal(f.call('read', { path: 'a' }), undefined);
  const g = fixture({ serialExploreThreshold: 1, defaultActive: true });
  g.start({ systemPromptOptions: {} });
  assert.match(g.call('read', { path: 'a' }).reason, /subagent_fanout\(/);
  g.start({ systemPromptOptions: { selectedTools: [] } });
  assert.equal(g.call('read', { path: 'b' }), undefined);
});

test('review is incremental, read-only, project-relative and deduplicated through completion', async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-review-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'a.js'), 'x');
  const f = fixture({}, { cwd });
  f.result('edit', { path: path.join(cwd, 'a.js') });
  await f.settle(); assert.equal(f.requests.length, 0);
  f.result('edit', { path: 'sub/b.sh' });
  await f.settle(); await f.settle();
  const p = f.requests[0].params;
  assert.equal(p.agent, 'reviewer'); assert.equal(p.model, tierModelCandidates('commander')[0]);
  assert.equal(p.context, 'fresh'); assert.equal(p.async, true);
  assert.match(p.task, /Do not modify files/); assert.match(p.task, /file:line/);
  assert.match(p.task, /"a.js"\n"sub\/b.sh"/); assert.ok(!p.task.includes(cwd));
  assert.deepEqual(f.statuses.at(-1).slice(0,1), ['subagent-auto-review']);
  f.events.emit('subagent:async-complete', { runId: 'run-0' });
  await f.settle(); assert.equal(f.requests.length, 1);
  f.result('write', { path: 'new.sql' });
  await f.settle(); assert.equal(f.requests.length, 2);
  assert.ok(!f.requests[1].params.task.includes('a.js'));
});

test('edit results during spawn and while in flight survive until the matching completion', async () => {
  const f = fixture({}, { bridge: false });
  f.result('write', { path: 'a.json' }); await f.settle();
  f.result('write', { path: 'b.toml' }); await f.settle();
  assert.equal(f.requests.length, 1);
  f.reply(f.requests[0]); await flush();
  f.events.emit('subagent:async-complete', { runId: 'unrelated' }); await f.settle();
  assert.equal(f.requests.length, 1);
  f.events.emit('subagent:async-complete', { id: 'run-0' }); await f.settle();
  assert.equal(f.requests.length, 2); assert.match(f.requests[1].params.task, /b.toml/);
  f.events.emit('subagent:async-complete', { runId: 'run-1' }); // completion before RPC reply
  f.reply(f.requests[1]); await flush();
  f.result('write', { path: 'c.java' }); await f.settle(); assert.equal(f.requests.length, 3);
  f.emit('session_shutdown', {}); f.reply(f.requests[2]); await flush();
  assert.equal(f.statuses.at(-1)[1], undefined);
});

test('explicit successful review covers only changes preceding dispatch, including mixed-role parallel review', async () => {
  for (const [tool, input] of [['subagent', { agent: 'reviewer' }], ['subagent', { workflow: 'review' }],
    ['subagent', { workflow: 'parallel', args: { tasks: [{ agent: 'worker' }, { agent: 'evidence-auditor' }] } }],
    ['subagent_fanout', { role: 'reviewer' }]]) {
    const f = fixture();
    f.result('write', { path: 'earlier.py' }); f.call(tool, input);
    f.result('write', { path: 'later.ts' }); f.result(tool, input, { details: { status: 'launched' } });
    await f.settle();
    assert.equal(f.requests.length, 1); assert.ok(!f.requests[0].params.task.includes('earlier.py'));
    assert.match(f.requests[0].params.task, /later.ts/);
    const g = fixture();
    g.result('write', { path: 'only.ts' }); g.call(tool, input); g.result(tool, input, { details: { status: 'launched' } });
    await g.settle(); assert.equal(g.requests.length, 0);
  }
  for (const extra of [{ isError: true }, { details: { status: 'failed' } }]) {
    const f = fixture();
    f.result('write', { path: 'retry.ts' }); f.call('subagent_fanout', { role: 'reviewer' });
    f.result('subagent_fanout', { role: 'reviewer' }, extra);
    await f.settle(); assert.equal(f.requests.length, 1);
  }
});

test('documentation, internal state, failed edits, child sessions, aborted turns and completion wakes skip review', async () => {
  const f = fixture();
  for (const name of ['README.md', 'a.txt', 'a.log', '.pi/state.json', 'tmp/.pi/tool.js']) f.result('write', { path: name });
  f.result('write', { path: 'bad.py' }, { isError: true });
  await f.settle(); assert.equal(f.requests.length, 0);
  f.result('write', { path: 'ok.go' }); await f.settle({ aborted: true });
  for (const event of [{ prompt: 'Subagent updates above. More' }, { prompt: 'Background task completed' },
    { prompt: 'prefix <background-task-notification>' }, { messageType: 'custom' }]) {
    f.start(event); await f.settle(); assert.equal(f.requests.length, 0);
  }
  f.start(); await f.settle(); assert.equal(f.requests.length, 1);
  const g = fixture({ env: { PI_SUBAGENT_CHILD: '1' } });
  g.result('write', { path: 'child.ts' }); await g.settle(); assert.equal(g.requests.length, 0);
});

test('review caps disclosed paths at twenty, retries commander quota and reports RPC refusal without delaying settlement', async () => {
  const f = fixture({}, { bridge: false });
  for (let i = 0; i < 25; i++) f.result('edit', { path: 'code-' + i + '.rs' });
  await f.settle(); f.reply(f.requests[0], 'quota exhausted'); await flush();
  assert.equal(f.requests[0].params.task.match(/\.rs"/g).length, 20);
  assert.deepEqual(f.requests.map(r => r.params.model), tierModelCandidates('commander').slice(0,2));
  f.reply(f.requests[1], 'RPC is unavailable'); await flush();
  assert.match(f.statuses.at(-1)[1], /RPC is unavailable/);
  await f.settle(); f.reply(f.requests[2]); await flush();
  assert.match(f.statuses.at(-1)[1], /run-2/);
});

test('session edits, exploration, and shutdown are isolated by session ID', async () => {
  const f = fixture({ serialExploreThreshold: 2 });
  const other = { ...f.ctx, sessionManager: { getSessionId: () => 'session-B' } };
  f.start({}, other);
  f.call('read', { path: 'A' });
  assert.equal(f.emit('tool_call', { toolName: 'ls', input: { path: 'B' } }, other), undefined);
  assert.equal(f.call('read', { path: 'B' }).block, true);
  f.result('edit', { path: 'a.py' });
  f.emit('tool_result', { toolName: 'edit', input: { path: 'b.py' }, isError: false }, other);
  f.emit('session_shutdown', {}, other);
  await f.settle(); assert.equal(f.requests.length, 0);
  f.result('edit', { path: '@a.py' }); await f.settle();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.requests[0].params.task.split('\n').slice(3), ['"a.py"']);
});

test('unchanged stats deduplicate identical write results, and a changed file gets a new review', async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'pi-digest-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'real.ts'), f = fixture({}, { cwd });
  writeFileSync(file, 'first');
  f.result('write', { path: pathToFileURL(file).href }); await f.settle();
  f.events.emit('subagent:async-complete', { id: 'run-0' });
  f.result('write', { path: file }); await f.settle();
  assert.equal(f.requests.length, 1);
  writeFileSync(file, 'second state');
  f.result('write', { path: file }); await f.settle();
  assert.equal(f.requests.length, 2);
});

test('missing RPC acknowledgment releases the pending request without redispatching the same digest', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture({}, { bridge: false });
  f.result('write', { path: 'new.mjs' });
  await f.settle();
  t.mock.timers.tick(30_000);
  await flush();
  assert.match(f.statuses.at(-1)[1], /unconfirmed/);
  await f.settle(); assert.equal(f.requests.length, 1);
  assert.equal(f.bus.listenerCount('subagents:rpc:v1:reply:' + f.requests[0].requestId), 0);
});

test('batch guidance and permissions apply to the fanout-only tool loadout', () => {
  for (const build of [buildDelegationGuidance, buildSubagentRoutingAddendum]) {
    const text = build({ selectedTools: ['subagent_fanout'] });
    assert.match(text, /Batch-First/); assert.match(text, /subagent_fanout\(/);
    assert.match(text, /read-only reviewer at settlement/); assert.doesNotMatch(text, /subagent\(\{/);
    assert.match(build({ selectedTools: ['subagent', 'subagent_fanout'] }), /workflow: "parallel"/);
  }
  assert.equal(taskPermissionAllowsOperation({ status: 'active', capabilities: { delegation: false } },
    { toolName: 'subagent_fanout', input: { role: 'worker' } }), true);
});

test('substantive markdown and latex research documents trigger auto-reviewer while boilerplate docs skip review', async () => {
  const f = fixture();
  for (const name of ['README.md', 'CHANGELOG.md', 'AGENTS.md', 'LICENSE.md', '.pi/notes.md']) {
    f.result('write', { path: name });
  }
  await f.settle();
  assert.equal(f.requests.length, 0);

  f.result('write', { path: '基金申请材料/01_电池材料逆向设计.md' });
  await f.settle();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].params.agent, 'reviewer');
  assert.match(f.requests[0].params.task, /基金申请材料\/01_电池材料逆向设计\.md/);

  f.events.emit('subagent:async-complete', { runId: 'run-0' });
  f.result('write', { path: 'paper/main.tex' });
  await f.settle();
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1].params.task, /paper\/main\.tex/);
});

test('web_search and fetch_content count toward the exploration brake and recommend researcher fanout', () => {
  const f = fixture();
  assert.equal(f.call('web_search', { query: 'Na-ion solid electrolyte' }), undefined);
  assert.equal(f.call('web_search', { query: '  Na-ion   solid electrolyte ' }), undefined); // duplicate normalized
  assert.equal(f.call('web_search', { queries: ['NASICON conductivity', 'halide electrolyte'] }), undefined);
  assert.equal(f.call('fetch_content', { url: 'https://example.org/paper-1' }), undefined);
  assert.equal(f.call('fetch_content', { urls: ['https://example.org/paper-2', 'https://example.org/paper-3'] }), undefined);
  const blocked = f.call('web_search', { query: 'crystal diffusion generative model' });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /subagent_fanout\(\{ role: "researcher"/);

  const g = fixture({ serialExploreThreshold: 1 });
  g.start({ systemPromptOptions: { selectedTools: ['fetch_content', 'subagent'] } });
  const legacy = g.call('fetch_content', { url: 'https://example.org/paper-4' });
  assert.equal(legacy.block, true);
  assert.doesNotMatch(legacy.reason, /subagent_fanout/);
  assert.match(legacy.reason, /"agent":"researcher"|agent: "researcher"/);
});

test('router subagent_fanout and subagent_parallel decisions enforce lowered exploration threshold and once-per-turn write brake', t => {
  const f = fixture();
  const sessionId = f.ctx.sessionManager.getSessionId();
  t.after(() => setLatestRouterDecision(sessionId, undefined));

  // subagent_fanout lowers exploration brake to 2 distinct targets and resets once delegated.
  setLatestRouterDecision(sessionId, { decisionId: 'd-fanout-1', route: 'subagent_fanout', requirePlanGate: true });
  f.start({ systemPromptOptions: { selectedTools: ['web_search', 'write', 'subagent_fanout', 'subagent'] } });
  assert.equal(f.call('web_search', { query: 'topic A' }), undefined);
  const second = f.call('web_search', { query: 'topic B' });
  assert.equal(second.block, true);
  assert.match(second.reason, /routed to subagent_fanout/);
  assert.match(second.reason, /subagent_fanout\(\{ role: "researcher"/);
  f.call('subagent_fanout', { role: 'researcher', tasks: ['topic A', 'topic B'] });
  assert.equal(f.call('write', { path: 'reports/synthesis.md' }), undefined);

  // Direct write before delegation triggers once-per-turn worker fanout brake, without deadlocking retry.
  setLatestRouterDecision(sessionId, { decisionId: 'd-fanout-2', route: 'subagent_fanout', requirePlanGate: true });
  f.start({ systemPromptOptions: { selectedTools: ['write', 'subagent_fanout', 'subagent'] } });
  const writeBlocked = f.call('write', { path: '基金申请材料/01.md' });
  assert.equal(writeBlocked.block, true);
  assert.match(writeBlocked.reason, /routed to subagent_fanout/);
  assert.match(writeBlocked.reason, /subagent_fanout\(\{ role: "worker"/);
  assert.equal(f.call('write', { path: '基金申请材料/01.md' }), undefined);

  // subagent_parallel recommends mixed-role parallel workflow when subagent is available.
  setLatestRouterDecision(sessionId, { decisionId: 'd-parallel-1', route: 'subagent_parallel', requirePlanGate: true });
  f.start({ systemPromptOptions: { selectedTools: ['read', 'subagent_fanout', 'subagent'] } });
  assert.equal(f.call('read', { path: 'a.py' }), undefined);
  const parallelBlocked = f.call('read', { path: 'b.py' });
  assert.equal(parallelBlocked.block, true);
  assert.match(parallelBlocked.reason, /routed to subagent_parallel/);
  assert.match(parallelBlocked.reason, /workflow: "parallel"/);
  assert.match(parallelBlocked.reason, /agent: "reviewer"/);

  // direct route does not lower threshold or block writes.
  setLatestRouterDecision(sessionId, { decisionId: 'd-direct', route: 'direct', requirePlanGate: false });
  f.start({ systemPromptOptions: { selectedTools: ['read', 'write', 'subagent_fanout'] } });
  f.call('subagent_fanout', {});
  assert.equal(f.call('write', { path: 'direct.md' }), undefined);
  assert.equal(f.call('read', { path: 'one.md' }), undefined);
  assert.equal(f.call('read', { path: 'two.md' }), undefined);
});
