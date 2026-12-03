import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDispatchRouter, getLatestRouterDecision, registerDispatchRouter,
  reportRouterDecisionToHost, setLatestRouterDecision,
} from '../extensions/research-loop/src/dispatch-router.mjs';
import { mergeRouterRestrictions, registerDelegationPolicy } from '../extensions/research-loop/src/delegation-policy.mjs';
import { registerWorkbenchDispatchTool } from '../extensions/research-loop/src/workbench-dispatch-tool.mjs';
import { registerWorkbenchCommunicationTool } from '../extensions/research-loop/src/workbench-communication-tool.mjs';

const MODELS = ['OC-deepseek-v4.1-flash[1m]', 'sqface-deepseek-flash-1017[1m]', 'deepseek-flash[1m]'];
const CHANNELS = ['oc', 'sqface', 'official'];
const qualified = model => 'cliproxy/' + model;
const proxyEnv = { CLIPROXY_BASE_URL: 'http://proxy.invalid/v1/', CLIPROXY_API_KEY: 'synthetic-proxy-token' };
const localAuth = () => ({ baseUrl: 'http://127.0.0.1:4131', token: 'test-dash-token' });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const restrictions = (override = {}) => ({
  noDelegate: false, readOnly: false, exportLimited: false, scope: 'none',
  resume: { delegation: false, readOnly: false, export: false }, ...override,
});
const classification = (override = {}) => ({
  schema: 'pi-research-router.v1', restrictions: restrictions(),
  route: 'research_dispatch', topology: 'open_collaboration', reason: '证据收集与复核适合分别派发。',
  confidence: 0.92, suggestedUnits: [], ...override,
});
const completion = (value = classification(), model = MODELS[0]) => json({
  model, choices: [{ message: { content: JSON.stringify(value) } }],
});
const router = (fetchImpl, options = {}) => createDispatchRouter({ env: proxyEnv, fetchImpl, ...options });
const plan = planId => ({ action: 'plan', planId, tasks: [
  { id: 'collect', role: 'research-literature', stage: '1-idea', task: 'Collect primary evidence' },
] });
let nextSession = 0;

function harness() {
  const hooks = new Map(), tools = new Map(), entries = [];
  return {
    hooks, tools, entries,
    pi: {
      on(name, fn) {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(fn);
      },
      registerTool: tool => tools.set(tool.name, tool),
      appendEntry: (customType, data) => entries.push({ type: 'custom', customType, data }),
    },
    async emit(name, event, ctx) {
      const results = [];
      for (const handler of hooks.get(name) ?? []) results.push(await handler({ ...event }, ctx));
      return results.find(value => value !== undefined);
    },
  };
}

function dispatchFixture(t, options = {}) {
  const f = harness(), calls = [], dialogs = [];
  const sessionId = 'router-fixture-' + ++nextSession;
  const joined = { sessionId, cwd: '/workspace', ownerKey: 'owner', adoptionId: 'adopt', charterHash: 'hash' };
  const ctx = { cwd: joined.cwd, hasUI: true, sessionManager: { getSessionId: () => sessionId, getEntries: () => f.entries },
    ui: { confirm: (...args) => { dialogs.push(args); return true; } } };
  const snapshot = { sessionId, status: 'ok', collaborator: false, plans: [], decisionRequired: true, declaredTasks: 0 };
  if (options.classify) registerDispatchRouter(f.pi, {
    env: proxyEnv, telemetry: false,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      return completion(options.classify(JSON.parse(body.messages[1].content).prompt), body.model);
    },
  });
  const { classify: _unused, ...dispatchOptions } = options;
  const tool = registerWorkbenchDispatchTool(f.pi, {
    readContext: () => joined,
    request: async (_ctx, body) => { calls.push(body); return snapshot; },
    env: {}, ...dispatchOptions,
  });
  registerDelegationPolicy(f.pi);
  t.after(() => setLatestRouterDecision(sessionId, undefined));
  return {
    ...f, ctx, sessionId, calls, dialogs, joined, snapshot,
    execute: body => tool.execute('call-id', body, undefined, undefined, ctx),
    gate: (toolName, input = {}) => f.emit('tool_call', { toolName, input }, ctx),
    async start(prompt, source = 'interactive', messageType = 'user') {
      if (messageType === 'user') await f.emit('input', { text: prompt, source }, ctx);
      const systemPromptOptions = { selectedTools: ['research_dispatch', 'subagent_fanout'] };
      await f.emit('before_agent_start', { messageType, prompt, systemPromptOptions }, ctx);
      return systemPromptOptions.appendSystemPrompt;
    },
  };
}

test('router uses the exact three configured channels before deterministic fail-open', async () => {
  const policy = JSON.parse(readFileSync(new URL('../extensions/research-loop/model-policy.json', import.meta.url), 'utf8')).router;
  assert.deepEqual(policy, {
    schema: 'pi-research-router-policy.v1', models: MODELS.map(qualified),
    channels: Object.fromEntries(MODELS.map((model, i) => [qualified(model), CHANNELS[i]])),
    primaryTimeoutMs: 4500, fallbackTimeoutMs: 5000, circuitBreakerMs: 60_000, maxTokens: 512, temperature: 0,
    failOpen: true, smoothAutoApprove: true,
  });
  const requests = [];
  const decide = router(async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url: url.href, method: init.method, body, authorization: init.headers.authorization, ocSession: init.headers['x-opencode-session'] });
    return json({ error: { message: 'Provider diagnostic' } }, [503, 429, 502][requests.length - 1]);
  });
  const decision = await decide('检查当前文件');
  assert.deepEqual(requests.map(({ body }) => body.model), MODELS);
  for (const { url, method, body, authorization } of requests) {
    assert.equal(url, 'http://proxy.invalid/v1/chat/completions');
    assert.equal(method, 'POST');
    assert.equal(authorization, 'Bearer synthetic-proxy-token');
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, 512);
    assert.deepEqual(body.response_format, { type: 'json_object' });
  }
  assert.deepEqual(requests[0].body.thinking, { type: 'disabled' });
  assert.ok(typeof requests[0].ocSession === 'string' && requests[0].ocSession.length > 0);
  assert.ok(requests.slice(1).every(({ body, ocSession }) => body.thinking?.type === 'disabled' && ocSession === undefined));
  assert.equal(decision.schema, 'pi-research-router.v1');
  assert.match(decision.decisionId, /^[a-f0-9-]{36}$/);
  assert.equal(new Date(decision.decidedAt).toISOString(), decision.decidedAt);
  assert.equal(decision.routerModelRequested, qualified(MODELS[0]));
  assert.equal(decision.routerModelObserved, null);
  assert.equal(decision.providerChannel, 'fallback-rule');
  assert.equal(decision.fallbackUsed, true);
  assert.equal(decision.route, 'direct');
  assert.equal(decision.requirePlanGate, false);
  assert.equal(decision.autoApproveDispatch, false);
  assert.equal(decision.encourageQueueing, true);
  assert.deepEqual(decision.attempts.map(({ model, channel, ok, status, error }) => [model, channel, ok, status, error]),
    MODELS.map((model, i) => [qualified(model), CHANNELS[i], false, [503, 429, 502][i], 'http-error']));
  assert.ok(decision.attempts.every(attempt => Number.isSafeInteger(attempt.latencyMs) && attempt.latencyMs >= 0));
  assert.ok(!JSON.stringify(decision).includes('Provider diagnostic'));
});

test('primary retries its unsupported thinking parameter once before changing models', async () => {
  for (const retryStatus of [200, 503]) {
    const requests = [];
    const decide = router(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (requests.length === 1) return new Response('Unknown parameter: thinking', { status: 400 });
      if (requests.length === 2 && retryStatus !== 200) return json({}, retryStatus);
      return completion(classification(), body.model);
    });
    const result = await decide('先做研究方案与实验设计');
    const models = retryStatus === 200 ? [MODELS[0], MODELS[0]] : [MODELS[0], MODELS[0], MODELS[1]];
    assert.deepEqual(requests.map(body => body.model), models);
    assert.deepEqual(requests[0].thinking, { type: 'disabled' });
    assert.ok(!('thinking' in requests[1]));
    if (requests[2]) assert.deepEqual(requests[2].thinking, { type: 'disabled' });
    assert.equal(result.attempts[0].error, 'thinking-unsupported');
    assert.equal(result.routerModelObserved, qualified(models.at(-1)));
    assert.equal(result.fallbackUsed, retryStatus !== 200);
  }
});

test('invalid model responses advance the chain and runtime owns the decision fields', async () => {
  const unit = { id: 'collect', channel: 'multi_agent', role: 'research-literature', stage: '1-idea', tier: 'worker',
    dependsOn: [], goalHint: '查阅一手证据', commHint: '在共享黑板记录结论' };
  const replies = [
    classification({ restrictions: restrictions({ noDelegate: 'false' }) }),
    classification({ suggestedUnits: Array.from({ length: 9 }, (_, i) => ({ ...unit, id: 'task-' + i })) }),
    classification({ suggestedUnits: [unit], autoApproveDispatch: false, requirePlanGate: false, decisionId: 'forged' }),
  ];
  const decide = router(async (_url, init) => {
    const model = JSON.parse(init.body).model;
    return completion(replies[MODELS.indexOf(model)], 'resolved-' + model);
  });
  const hit = await decide('核验科学证据');
  assert.equal(hit.providerChannel, 'official');
  assert.equal(hit.routerModelObserved, qualified('resolved-' + MODELS[2]));
  assert.deepEqual(hit.attempts.map(attempt => attempt.error), ['invalid-response', 'invalid-response', undefined]);
  assert.deepEqual(hit.suggestedUnits, [unit]);
  assert.equal(hit.requirePlanGate, true);
  assert.equal(hit.autoApproveDispatch, true);
  assert.notEqual(hit.decisionId, 'forged');
});

test('a model opens its own circuit after two transient failures and retries after 60 seconds', async () => {
  let now = Date.UTC(2026, 11, 3), primaryCalls = 0;
  const calls = [];
  const decide = router(async (_url, init) => {
    const { model } = JSON.parse(init.body);
    calls.push(model);
    if (model === MODELS[0] && ++primaryCalls <= 2) return json({}, primaryCalls === 1 ? 429 : 503);
    return completion(classification(), model);
  }, { now: () => now });

  assert.equal((await decide('阶段性科研任务')).providerChannel, 'sqface');
  assert.equal((await decide('阶段性科研任务')).providerChannel, 'sqface');
  const open = await decide('阶段性科研任务');
  assert.equal(open.attempts[0].error, 'circuit-open');
  assert.equal(open.providerChannel, 'sqface');
  now += 59_999;
  assert.equal((await decide('阶段性科研任务')).attempts[0].error, 'circuit-open');
  now += 1;
  const recovered = await decide('阶段性科研任务');
  assert.equal(recovered.providerChannel, 'oc');
  assert.equal(recovered.attempts.length, 1);
  assert.equal(recovered.fallbackUsed, false);
  assert.deepEqual(calls, [MODELS[0], MODELS[1], MODELS[0], MODELS[1], MODELS[1], MODELS[1], MODELS[0]]);
});

test('timeouts and network failures count consecutively while a 400 resets the streak', async () => {
  let primaryCalls = 0, hangingSignal;
  const decide = router(async (_url, init) => {
    const { model } = JSON.parse(init.body);
    if (model === MODELS[0]) {
      primaryCalls++;
      if (primaryCalls === 1 || primaryCalls >= 3) throw new Error('arbitrary transport text');
      if (primaryCalls === 2) return json({ error: 'Invalid model access' }, 400);
    }
    return completion(classification(), model);
  });
  assert.equal((await decide('科研任务')).attempts[0].error, 'network');
  assert.equal((await decide('科研任务')).attempts[0].error, 'http-error');
  assert.equal((await decide('科研任务')).attempts[0].error, 'network');
  assert.equal((await decide('科研任务')).attempts[0].error, 'network');
  assert.equal((await decide('科研任务')).attempts[0].error, 'circuit-open');
  const timeout = router(async (_url, init) => {
    const { model } = JSON.parse(init.body);
    if (model !== MODELS[0]) return completion(classification(), model);
    hangingSignal = init.signal;
    return new Promise(() => {});
  }, { config: { primaryTimeoutMs: 12 } });
  assert.equal((await timeout('科研任务')).attempts[0].error, 'timeout');
  assert.equal(hangingSignal.aborted, true);
  await timeout('科研任务');
  assert.equal((await timeout('科研任务')).attempts[0].error, 'circuit-open');
});

test('router resolves Pi registry values without exposing credentials in decisions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-registry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const modelsPath = join(dir, 'models.json');
  writeFileSync(modelsPath, JSON.stringify({ providers: { cliproxy: {
    baseUrl: 'http://registry.invalid/v1', apiKey: '$WAVE1A_PROXY_TEST_TOKEN',
  } } }), { mode: 0o600 });
  const observed = [];
  const fetchImpl = async (url, init) => {
    observed.push([url.href, init.headers.authorization]);
    return completion(classification({ route: 'direct', topology: 'none' }));
  };
  const env = { WAVE1A_PROXY_TEST_TOKEN: 'test-reg-token' };
  const decision = await router(fetchImpl, { env, modelsPath })('核对一个数字');
  await router(fetchImpl, { env: { ...env, ...proxyEnv }, modelsPath })('核对一个数字');
  assert.deepEqual(observed, [
    ['http://registry.invalid/v1/chat/completions', 'Bearer test-reg-token'],
    ['http://proxy.invalid/v1/chat/completions', 'Bearer synthetic-proxy-token'],
  ]);
  assert.ok(!JSON.stringify(decision).includes(env.WAVE1A_PROXY_TEST_TOKEN));
});

test('a target export ban preserves dispatch while a session-wide stop pauses it', async t => {
  const f = dispatchFixture(t, { classify: prompt => {
    if (prompt.includes('临时表')) return classification({ restrictions: restrictions({ scope: 'target_only', exportLimited: true }) });
    if (prompt.includes('禁止委派')) return classification({ restrictions: restrictions({ scope: 'session_wide', noDelegate: true }) });
    return classification({ restrictions: restrictions({ resume: { delegation: true, readOnly: false, export: false } }) });
  } });
  const guidance = await f.start('不要导出这个临时表，拆分科研任务');
  assert.match(guidance, /research_dispatch.*open_collaboration/);
  assert.match(guidance, /Multi-Agent.*排队/);
  assert.match(guidance, /跨计划.*共享研究黑板/);
  assert.equal(getLatestRouterDecision(f.sessionId).restrictions.scope, 'target_only');
  assert.equal((await f.execute(plan('target-only'))).details.status, 'ok');
  assert.deepEqual(f.calls, [plan('target-only')]);

  await f.start('整个会话禁止委派子代理');
  const stopped = getLatestRouterDecision(f.sessionId);
  assert.equal(stopped.restrictions.noDelegate, true);
  assert.equal(stopped.restrictions.scope, 'session_wide');
  assert.equal(stopped.autoApproveDispatch, false);
  assert.deepEqual(f.calls.at(-1), { action: 'pause' });
  assert.equal((await f.execute(plan('blocked'))).details.error, 'research-dispatch-user-restricted');

  await f.start('可以恢复原来的分工', 'rpc');
  assert.equal((await f.execute(plan('rpc-resume'))).details.error, 'research-dispatch-user-restricted');
  await f.start('可以恢复原来的分工');
  assert.deepEqual(f.calls.at(-1), { action: 'resume' });
  assert.equal((await f.execute(plan('interactive-resume'))).details.status, 'ok');
  assert.equal(f.dialogs.length, 0);
});

test('the local classifier preserves target-only restrictions and avoids proxy export under a global ban', async () => {
  let requests = 0;
  const decide = router(async () => { requests++; throw new Error('proxy offline'); });
  const local = await decide('不要导出这个临时表，拆分科研任务');
  assert.equal(local.route, 'research_dispatch');
  assert.equal(local.restrictions.scope, 'target_only');
  assert.equal(mergeRouterRestrictions(undefined, local, '不要导出这个临时表，拆分科研任务').blocked, false);
  const stopped = await decide('整个会话禁止委派子代理，直接检查证据');
  assert.equal(stopped.restrictions.noDelegate, true);
  assert.equal(stopped.route, 'direct');
  const previousCount = requests;
  const egress = await decide('禁止将数据外发给外部模型');
  assert.equal(egress.restrictions.exportLimited, true);
  assert.equal(egress.providerChannel, 'fallback-rule');
  assert.equal(requests, previousCount);
});

test('target scope cannot tighten any session flag and interactive resumes are per permission', () => {
  const prior = { noDelegate: true, readOnly: true, exportLimited: true };
  const target = { providerChannel: 'oc', restrictions: restrictions({
    scope: 'target_only', noDelegate: true, readOnly: true, exportLimited: true,
  }) };
  assert.deepEqual(mergeRouterRestrictions(undefined, target, '不要导出这个临时表'),
    { noDelegate: false, readOnly: false, exportLimited: false, blocked: false });
  assert.deepEqual(mergeRouterRestrictions(prior, target, '不要导出这个临时表'), { ...prior, blocked: true });
  const resume = { providerChannel: 'official', restrictions: restrictions({
    resume: { delegation: true, readOnly: false, export: true },
  }) };
  assert.deepEqual(mergeRouterRestrictions(prior, resume, '', { allowResume: false }), { ...prior, blocked: true });
  assert.deepEqual(mergeRouterRestrictions(prior, resume, '', { allowResume: true }),
    { noDelegate: false, readOnly: true, exportLimited: false, blocked: false });
});

test('fresh direct routes skip Plan-First only with zero declared tasks', async t => {
  const f = dispatchFixture(t, { classify: text => text === '检查一个值'
    ? classification({ route: 'direct', topology: 'none' }) : classification() });
  await f.start('检查一个值');
  assert.equal(getLatestRouterDecision(f.sessionId).requirePlanGate, false);
  assert.equal(await f.gate('bash'), undefined);
  assert.equal((await f.execute({ action: 'status' })).details.decisionRequired, false);

  f.snapshot.declaredTasks = 2;
  assert.equal((await f.gate('bash')).block, true);
  f.snapshot.declaredTasks = 0;
  f.snapshot.assignment = { status: 'completed' };
  assert.match((await f.gate('bash')).reason, /terminal/);
  delete f.snapshot.assignment;
  await f.start('拆分科研任务');
  assert.equal(getLatestRouterDecision(f.sessionId).requirePlanGate, true);
  assert.match((await f.gate('bash')).reason, /research_dispatch delegate|submit an already decomposed plan/);
});

test('steering keeps target restrictions local and invalidates the preceding route', async t => {
  const f = dispatchFixture(t, { smoothAutoApprove: true, classify: () => classification({ route: 'direct', topology: 'none' }) });
  await f.start('检查一个值');
  assert.equal(await f.gate('bash'), undefined);
  await f.emit('input', { text: '不要导出这个临时表', source: 'interactive', streamingBehavior: 'steer' }, f.ctx);
  assert.equal((await f.gate('bash')).block, true);
  assert.equal((await f.execute(plan('steered'))).details.status, 'ok');
  assert.ok(f.calls.every(call => call.action !== 'pause'));
});

test('wake turns skip the model and cannot reuse the preceding Plan-First bypass', async t => {
  let classifications = 0;
  const f = dispatchFixture(t, { classify: () => {
    classifications++;
    return classification({ route: 'direct', topology: 'none' });
  } });
  await f.start('检查一个值');
  const genuine = getLatestRouterDecision(f.sessionId);
  for (const [prompt, type] of [
    ['Subagent updates above.', 'user'], ['Background task completed: scout', 'user'],
    ['[research_dispatch receipt abc] Plan completed', 'user'], ['[research_communication peer abc] Question', 'user'],
    ['A receipt in a custom Pi message', 'custom'], ['<background-task-notification>', 'user'],
    ['You are a research collaborator in a fresh Pi session joined to the confirmed research workbench. Task: inspect', 'user'],
  ]) {
    const guidance = await f.start(prompt, 'extension', type);
    assert.equal(getLatestRouterDecision(f.sessionId).decisionId, genuine.decisionId);
    assert.doesNotMatch(guidance ?? '', /科研任务路由/);
    assert.equal((await f.gate('bash')).block, true);
  }
  assert.equal(classifications, 1);
});

test('router and smooth mode auto-approve plan or delegate and preserve the legacy payload', async t => {
  const f = dispatchFixture(t, { classify: () => classification() });
  await f.start('拆分科研任务');
  assert.equal(getLatestRouterDecision(f.sessionId).autoApproveDispatch, true);
  const delegate = { action: 'delegate', planId: 'delegate', task: '协调证据核验', stage: '3-review' };
  for (const body of [plan('first'), delegate]) assert.equal((await f.execute(body)).details.status, 'ok');
  assert.deepEqual(f.calls, [plan('first'), delegate]);
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.entries, []);

  const smooth = dispatchFixture(t, { smoothAutoApprove: true });
  assert.equal((await smooth.execute(plan('smooth'))).details.status, 'ok');
  assert.equal(smooth.dialogs.length, 0);
});

test('manual confirmation flags take priority over smooth approval and router advice', async t => {
  const env = { PI_RESEARCH_REQUIRE_DISPATCH_CONFIRM: '1' };
  for (const options of [{ env }, { requireManualConfirm: true }]) {
    const f = dispatchFixture(t, { classify: () => classification(), smoothAutoApprove: true, ...options });
    await f.start('拆分科研任务');
    await f.execute(plan('manual'));
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.entries[0].data.source, 'native-ui');
  }
  const decide = router(async () => completion(), { env: { ...proxyEnv, ...env } });
  assert.equal((await decide('拆分科研任务')).autoApproveDispatch, false);
});

test('disabled and default test registration do not schedule model calls', () => {
  const { pi, hooks } = harness();
  const unused = () => assert.fail('A disabled router contacted the provider');
  registerDispatchRouter(pi, { env: { PI_RESEARCH_DISABLE_ROUTER: '1' }, enabled: true, fetchImpl: unused });
  registerDispatchRouter(pi, { env: {}, routerEnabled: false, fetchImpl: unused });
  registerDispatchRouter(pi, { env: { NODE_ENV: 'test', ...proxyEnv } });
  assert.equal(hooks.size, 0);
});

test('telemetry posts authenticated loopback data and silently handles older/offline servers', async () => {
  const ctx = { sessionManager: { getSessionId: () => 'caller' } };
  const decision = await router(async () => completion())('拆分科研任务');
  const requests = [];
  for (const status of [200, 404, 'offline']) {
    await reportRouterDecisionToHost(ctx, decision, { resolveAuth: localAuth, fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (status === 'offline') throw new Error('ECONNREFUSED');
      return new Response('{}', { status });
    } });
  }
  await reportRouterDecisionToHost(ctx, decision, {
    resolveAuth: () => ({ baseUrl: 'https://remote.invalid', token: 'synthetic-token' }),
    fetchImpl: async (url, init) => { requests.push({ url, init }); },
  });
  await reportRouterDecisionToHost(ctx, decision, { resolveAuth: () => { throw new Error('missing auth'); } });
  assert.equal(requests.length, 3);
  for (const { url, init } of requests) {
    assert.equal(url.href, 'http://127.0.0.1:4131/api/res-workflow/router-decision');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['x-pi-local-token'], 'test-dash-token');
    assert.deepEqual(JSON.parse(init.body), { sessionId: 'caller', decision });
  }
});

test('the start hook does not wait for telemetry delivery', async t => {
  const f = harness(), sessionId = 'router-background-report';
  t.after(() => setLatestRouterDecision(sessionId, undefined));
  let resolveFetch, observed;
  const delivery = new Promise(resolve => { resolveFetch = resolve; });
  const ctx = { sessionManager: { getSessionId: () => sessionId } };
  registerDispatchRouter(f.pi, { env: proxyEnv, fetchImpl: async () => completion(),
    telemetry: { resolveAuth: localAuth, fetchImpl: async (_url, init) => {
      observed = JSON.parse(init.body);
      return delivery;
    } } });
  try {
    await f.emit('before_agent_start', { messageType: 'user', prompt: '拆分科研任务' }, ctx);
    assert.equal(observed.sessionId, sessionId);
    assert.equal(observed.decision.decisionId, getLatestRouterDecision(sessionId).decisionId);
  } finally {
    resolveFetch(new Response('{}'));
  }
});

test('communication forwards blackboard and cross-plan actions under the verified caller identity', async () => {
  const { pi } = harness();
  const sent = [];
  const ctx = { sessionManager: { getSessionId: () => 'actual-agent' } };
  const tool = registerWorkbenchCommunicationTool(pi, {
    readContext: () => ({ sessionId: 'actual-agent' }), resolveAuth: localAuth,
    fetchImpl: async (url, init) => {
      assert.equal(url.pathname, '/api/res-workflow/communication');
      sent.push(JSON.parse(init.body));
      return json({ status: 'ok' });
    },
  });
  assert.ok(tool.parameters.properties.action.enum.includes('blackboard'));
  assert.ok(tool.parameters.properties.action.enum.includes('publish_finding'));
  assert.deepEqual(tool.parameters.properties.intent.enum, ['handoff', 'challenge', 'verify', 'correction', 'conclusion', 'question', 'progress']);
  assert.deepEqual(tool.parameters.properties.category.enum, ['conclusion', 'finding', 'dead-end', 'artifact', 'open-question']);
  assert.match(tool.promptGuidelines.join('\n'), /all-peers.*verified workflow/);
  assert.doesNotMatch(tool.promptGuidelines.join('\n'), /8 direct|4 rounds/);
  const actions = [
    { action: 'blackboard', limit: 5 },
    { action: 'publish_finding', requestId: 'finding-1', title: 'Verified result', category: 'conclusion',
      summary: 'The artifact supports the claim.', evidence: ['results/checked.json'], tags: ['baseline'] },
    { action: 'send', requestId: 'broadcast-1', to: 'all-peers', kind: 'decision', intent: 'conclusion',
      summary: 'The conclusion is available on the blackboard.' },
    { action: 'send', requestId: 'review-1', to: 'peer-on-other-plan', kind: 'request', intent: 'verify', crossPlan: true,
      summary: 'Please verify the result.' },
  ];
  for (const body of actions) assert.equal((await tool.execute('call', body, undefined, undefined, ctx)).details.status, 'ok');
  assert.deepEqual(sent, actions.map(body => ({ ...body, sessionId: 'actual-agent' })));
  const spoof = await tool.execute('call', { action: 'blackboard', sessionId: 'another-agent' }, undefined, undefined, ctx);
  assert.equal(spoof.details.error, 'research-communication-unknown-field');
  assert.equal(sent.length, actions.length);
});
