import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
const localAuth = () => ({ baseUrl: 'http://127.0.0.1:4131', token: 'synthetic-dashboard-token' });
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
const reply = (message, model = MODELS[0]) => json({ model, choices: [{ message }] });
const completion = (value = classification(), model = MODELS[0]) => reply({ content: JSON.stringify(value) }, model);
const encoder = new TextEncoder();
const frame = (delta, model) => `data: ${JSON.stringify({ model, choices: [{ delta }] })}\n\n`;
const DONE = 'data: [DONE]\n\n';
const sse = body => new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
const toolCall = (name, args, id = 'call-' + name) => ({
  id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const toolNames = body => body.tools?.map(tool => tool.function.name);
const toolResult = (body, id) => JSON.parse(body.messages.find(message => message.tool_call_id === id).content);
const router = (fetchImpl, options = {}) => createDispatchRouter({ env: proxyEnv, fetchImpl, ...options });
const plan = planId => ({ action: 'plan', planId, tasks: [
  { id: 'collect', role: 'research-literature', stage: '1-idea', task: 'Collect primary evidence' },
] });
let nextSession = 0;

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-router-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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
    primaryTimeoutMs: null, fallbackTimeoutMs: null, circuitBreakerMs: 60_000,
    maxTokens: null, thinking: { type: 'enabled' }, reasoningEffort: 'max', maxAgentTurns: null, temperature: 0,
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
    assert.equal(body.stream, true);
    assert.ok(!Object.hasOwn(body, 'max_tokens'));
    assert.ok(!Object.hasOwn(body, 'tools'));
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.reasoning_effort, 'max');
    assert.deepEqual(body.response_format, { type: 'json_object' });
  }
  assert.ok(typeof requests[0].ocSession === 'string' && requests[0].ocSession.length > 0);
  assert.ok(requests.slice(1).every(({ ocSession }) => ocSession === undefined));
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

test('router only sends max_tokens for an explicit positive integer', async () => {
  for (const maxTokens of [null, 0, -1, 1.5, '64', 64]) {
    let body;
    const decide = router(async (_url, init) => {
      body = JSON.parse(init.body);
      return completion();
    }, { config: { maxTokens } });
    assert.equal((await decide('核对一个数字')).providerChannel, 'oc');
    if (maxTokens === 64) assert.equal(body.max_tokens, 64);
    else assert.ok(!Object.hasOwn(body, 'max_tokens'));
  }
});

test('unsupported reasoning falls back to thinking only and then omits both parameters', async () => {
  for (const retryStatus of [200, 400, 503]) {
    const requests = [];
    const decide = router(async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ body, signal: init.signal });
      if (requests.length === 1) return json({ error: 'reasoning_effort is not supported' }, 400);
      if (requests.length === 2 && retryStatus !== 200) return json({ error: 'Unexpected field: thinking' }, retryStatus);
      return completion(classification(), body.model);
    });
    const result = await decide('先做研究方案与实验设计');
    const models = retryStatus === 200 ? [MODELS[0], MODELS[0]]
      : [MODELS[0], MODELS[0], MODELS[retryStatus === 400 ? 0 : 1]];
    assert.deepEqual(requests.map(({ body }) => body.model), models);
    assert.deepEqual(requests.map(({ body }) => [body.thinking?.type, body.reasoning_effort]), [
      ['enabled', 'max'], ['enabled', undefined],
      ...(retryStatus === 400 ? [[undefined, undefined]] : retryStatus === 503 ? [['enabled', 'max']] : []),
    ]);
    assert.equal(new Set(requests.map(({ signal }) => signal)).size, requests.length);
    const retryErrors = retryStatus === 400 ? ['thinking-unsupported'] : retryStatus === 503 ? ['http-error'] : [];
    assert.deepEqual(result.attempts.map(attempt => attempt.error), ['thinking-unsupported', ...retryErrors, undefined]);
    assert.deepEqual(result.attempts.map(attempt => attempt.ok), [...models.slice(1).map(() => false), true]);
    assert.equal(result.routerModelObserved, qualified(models.at(-1)));
    assert.equal(result.fallbackUsed, retryStatus === 503);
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

test('parses fenced and prose-wrapped decisions and normalizes model text', async () => {
  const reason = '  对照 {基线} 和 "复核项"。\n先检查数据。\t\u0000再运行实验。  ';
  const unit = { id: ' check ', channel: ' multi_agent ', role: ' research-numerics ', stage: 1, tier: ' worker ',
    dependsOn: [], goalHint: ' 核验数据 ', commHint: ' 记录结论 ' };
  const raw = JSON.stringify(classification({ reason, suggestedUnits: [unit] }));
  for (const content of ['```json\n' + raw + '\n```', '拟定路线（字段示例 {route}）。' + raw + ' 以上。']) {
    const decision = await router(async () => reply({ content }))('安排实验');
    assert.equal(decision.providerChannel, 'oc');
    assert.equal(decision.reason, '对照 {基线} 和 "复核项"。 先检查数据。 再运行实验。');
    assert.deepEqual(decision.suggestedUnits, [{ id: 'check', channel: 'multi_agent', role: 'research-numerics', stage: '1',
      tier: 'worker', dependsOn: [], goalHint: '核验数据', commHint: '记录结论' }]);
  }
  const long = classification({ reason: '核'.repeat(159) + '𠮷，再核对基线。' });
  const decision = await router(async () => completion(long))('安排实验');
  assert.equal(decision.providerChannel, 'oc');
  assert.equal(decision.reason, '核'.repeat(159));
});

test('the router inspects the workspace, replays reasoning, and corrects a final tool submission', async t => {
  const cwd = workspace(t), requests = [];
  writeFileSync(join(cwd, 'run.txt'), 'Run report\nseed=42\nend\n');
  const list = { content: '先确认文件。', reasoning_content: '需要确认运行记录在哪里。', tool_calls: [toolCall('list_workspace', {})] };
  const read = { content: null, reasoning_content: '读取运行记录的第二行。', tool_calls: [
    toolCall('read_file_excerpt', { path: 'run.txt', startLine: 2, maxLines: 1 }),
  ] };
  const invalid = { content: null, tool_calls: [toolCall('submit_routing_decision', classification({ confidence: 2 }))] };
  const decide = router(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ body, signal: init.signal });
    if (requests.length <= 3) return reply([list, read, invalid][requests.length - 1], body.model);
    const evidence = toolResult(body, 'call-read_file_excerpt').text;
    const decision = classification({
      reason: '可按运行记录分工核验。',
      suggestedUnits: [{ id: 'verify', channel: 'multi_agent', role: 'research-numerics', stage: 2, tier: 'worker',
        dependsOn: [], goalHint: '核验 ' + evidence }],
    });
    const submit = toolCall('submit_routing_decision', decision);
    submit.function.arguments = decision;
    return reply({ tool_calls: [submit] }, body.model);
  });

  const decision = await decide('根据运行记录拆分实验核验任务', { cwd });
  assert.equal(decision.providerChannel, 'oc');
  assert.equal(decision.suggestedUnits[0].stage, '2');
  assert.equal(decision.suggestedUnits[0].goalHint, '核验 seed=42');
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests.map(({ signal }) => signal)).size, requests.length);
  assert.deepEqual(decision.attempts.map(attempt => attempt.ok), [true, true, true, true]);
  const [first, second, third, final] = requests.map(request => request.body);
  const inspections = ['list_workspace', 'read_file_excerpt', 'inspect_research_state', 'submit_routing_decision'];
  for (const body of [first, second, third, final]) assert.deepEqual(toolNames(body), inspections);
  for (const body of [first, second, third, final]) {
    assert.deepEqual(body.thinking, { type: 'enabled' });
    assert.equal(body.reasoning_effort, 'max');
    assert.ok(!Object.hasOwn(body, 'max_tokens'));
    assert.ok(!Object.hasOwn(body, 'response_format'));
  }
  assert.deepEqual(final.tools.at(-1).function.parameters.required, Object.keys(classification()));
  for (const { body } of requests) {
    assert.ok(!Object.hasOwn(body, 'response_format'));
    assert.ok(!Object.hasOwn(body, 'max_tokens'));
    assert.equal(body.reasoning_effort, 'max');
  }
  assert.deepEqual(second.messages[2], { role: 'assistant', ...list });
  assert.deepEqual(third.messages[4], { role: 'assistant', ...read });
  assert.deepEqual(toolResult(second, 'call-list_workspace').entries, [{ name: 'run.txt', type: 'file' }]);
  assert.deepEqual(toolResult(third, 'call-read_file_excerpt'), { startLine: 2, text: 'seed=42', truncated: true });
  assert.match(toolResult(final, 'call-submit_routing_decision').error, /pi-research-router\.v1/);
});

test('SSE reassembles UTF-8 text, reasoning, and interleaved tool calls across ReAct turns', async t => {
  const cwd = workspace(t), requests = [];
  writeFileSync(join(cwd, 'run.txt'), 'seed=42\n');
  const firstTurn = [
    frame({ role: 'assistant', reasoning_content: '先查', reasoning: 'ignored', content: '正在' }),
    frame({ reasoning: '运行记录。', content: '核对。', tool_calls: [
      { index: 1, id: 'call-', type: 'func', function: { name: 'list_', arguments: '{' } },
      { index: 0, id: 'call-read', type: 'function', function: { name: 'read_file_', arguments: '{"path":"' } },
    ] }),
    frame({ tool_calls: [
      { index: 0, function: { name: 'excerpt', arguments: 'run.txt"}' } },
      { index: 1, id: 'list', type: 'tion', function: { name: 'workspace', arguments: '}' } },
    ] }),
    DONE,
  ].join('').replaceAll('\n', '\r\n');
  const bytes = encoder.encode(firstTurn);
  const splitUtf8 = encoder.encode(firstTurn.slice(0, firstTurn.indexOf('先'))).length + 1;
  const splitCRLF = bytes.indexOf(13) + 1;
  const decision = classification({ reason: '已核对运行记录。' });
  const output = JSON.stringify(decision);
  const decide = router(async (_url, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return sse(new ReadableStream({
      start(controller) {
        for (const part of [bytes.slice(0, splitUtf8), bytes.slice(splitUtf8, splitCRLF), bytes.slice(splitCRLF)]) {
          controller.enqueue(part);
        }
        controller.close();
      },
    }));
    return sse(frame({ reasoning: '已取得证据。' }, 'observed-sse-model')
      + frame({ content: output.slice(0, 20) }) + frame({ content: output.slice(20) }) + DONE);
  });

  const result = await decide('查看运行记录', { cwd });
  assert.equal(result.providerChannel, 'oc');
  assert.equal(result.routerModelObserved, qualified('observed-sse-model'));
  assert.equal(result.reason, decision.reason);
  assert.deepEqual(result.attempts.map(attempt => attempt.ok), [true, true]);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => request.stream === true));
  assert.deepEqual(requests[1].messages[2], {
    role: 'assistant', reasoning_content: '先查运行记录。', content: '正在核对。',
    tool_calls: [toolCall('read_file_excerpt', { path: 'run.txt' }, 'call-read'), toolCall('list_workspace', {}, 'call-list')],
  });
  assert.equal(toolResult(requests[1], 'call-read').text, 'seed=42\n');
  assert.deepEqual(toolResult(requests[1], 'call-list').entries, [{ name: 'run.txt', type: 'file' }]);
});

test('SSE accepts deep reasoning beyond the JSON response cap', async () => {
  const reasoning = 'a'.repeat(2 * 1024 * 1024);
  const decide = router(async () =>
    sse(frame({ reasoning_content: reasoning }) + frame({ content: JSON.stringify(classification()) }) + DONE));
  assert.equal((await decide('核对一个数字')).providerChannel, 'oc');
});

test('workspace tools contain paths, skip credentials, and bound file and directory output', async t => {
  const parent = workspace(t), cwd = join(parent, 'project');
  mkdirSync(cwd);
  const outside = join(parent, 'secret'), apiKey = proxyEnv.CLIPROXY_API_KEY;
  writeFileSync(outside, 'OUTSIDE_SECRET');
  const forbidden = ['.env', 'auth.json', 'models.json', 'providers.json', 'id_rsa', 'id_ed25519', 'private.pem', 'private.key', '.env.local'];
  for (const file of forbidden) writeFileSync(join(cwd, file), 'FORBIDDEN_SECRET');
  for (const dir of ['.git', 'node_modules', 'bulk']) mkdirSync(join(cwd, dir));
  symlinkSync(outside, join(cwd, 'escape'));
  symlinkSync(parent, join(cwd, 'escape-dir'), 'dir');
  symlinkSync(join(cwd, 'auth.json'), join(cwd, 'secret-alias'));
  writeFileSync(join(cwd, 'notes.txt'), '结果 ' + apiKey);
  symlinkSync(join(cwd, 'notes.txt'), join(cwd, 'notes-alias'));
  writeFileSync(join(cwd, 'bytes.txt'), 'x' + '核'.repeat(2400));
  writeFileSync(join(cwd, 'lines.txt'), Array.from({ length: 151 }, (_, i) => 'line ' + (i + 1)).join('\n'));
  for (let i = 0; i < 82; i++) writeFileSync(join(cwd, 'bulk', String(i)), '');
  const denied = ['../secret', outside, 'escape', 'escape-dir/secret', 'secret-alias', ...forbidden];
  const calls = denied.map((path, i) => toolCall('read_file_excerpt', { path }, 'denied-' + i));
  calls.push(
    toolCall('read_file_excerpt', { path: 'notes-alias' }, 'notes'),
    toolCall('read_file_excerpt', { path: 'bytes.txt' }, 'bytes'),
    toolCall('read_file_excerpt', { path: 'lines.txt', startLine: 31, maxLines: 300 }, 'lines'),
    toolCall('list_workspace', {}, 'root'),
    toolCall('list_workspace', { subdir: 'bulk' }, 'bulk'),
    toolCall('list_workspace', { subdir: 'escape-dir' }, 'outside-list'),
  );
  const requests = [];
  const decide = router(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return requests.length === 1 ? reply({ tool_calls: calls }) : completion(classification({ route: 'direct' }));
  });
  assert.equal((await decide('查看运行日志', { cwd })).route, 'direct');
  assert.equal(requests.length, 2);
  const next = requests[1];
  for (const call of calls.slice(0, denied.length)) assert.ok(toolResult(next, call.id).error, call.id);
  assert.ok(toolResult(next, 'outside-list').error);
  assert.equal(toolResult(next, 'notes').text, '结果 [redacted]');
  assert.ok(!JSON.stringify(next).includes(apiKey));
  assert.doesNotMatch(JSON.stringify(next), /OUTSIDE_SECRET|FORBIDDEN_SECRET/);
  const byteExcerpt = toolResult(next, 'bytes');
  assert.equal(byteExcerpt.text, 'x' + '核'.repeat(2047));
  assert.equal(byteExcerpt.truncated, true);
  const lineExcerpt = toolResult(next, 'lines').text.split('\n');
  assert.equal(lineExcerpt.length, 120);
  assert.equal(lineExcerpt[0], 'line 31');
  assert.equal(lineExcerpt.at(-1), 'line 150');
  assert.deepEqual(toolResult(next, 'root').entries.map(entry => entry.name).sort(), ['bulk', 'bytes.txt', 'lines.txt', 'notes.txt']);
  assert.equal(toolResult(next, 'bulk').entries.length, 80);
});

test('the start hook includes recent conversation and research state, and the state tool returns recent events', async t => {
  const cwd = workspace(t), records = join(cwd, '.pi', 'research-loop');
  mkdirSync(records, { recursive: true });
  const state = { charter: { objective: '核验收敛性' }, phase: 2, claims: [{ id: 'converges', statement: '结果趋于稳定', status: 'undetermined' }] };
  const messages = [
    ['user', '更早的请求'], ['assistant', '较早的回复'], ['user', '先试小样本'],
    ['toolResult', '隐藏的工具结果'], ['assistant', '小样本已经运行。'],
    ['user', 'Background task completed: worker'], ['user', '继续阶段二'],
  ];
  const entries = messages.map(([role, text]) => ({ type: 'message', message: { role, content: [
    { type: 'text', text }, { type: 'thinking', thinking: '隐藏的推理' },
  ] } }));
  writeFileSync(join(records, 'state.json'), JSON.stringify({ ...state, ignored: '未公开内部字段' }));
  writeFileSync(join(records, 'events.jsonl'), Array.from({ length: 12 }, (_, seq) => JSON.stringify({
    seq, detail: seq === 11 ? proxyEnv.CLIPROXY_API_KEY + '核'.repeat(30_000) : '已记录',
  })).join('\n') + '\n');
  const f = harness(), requests = [], sessionId = 'router-workspace-context';
  t.after(() => setLatestRouterDecision(sessionId, undefined));
  const ctx = { cwd, sessionManager: { getSessionId: () => sessionId, getEntries: () => entries } };
  registerDispatchRouter(f.pi, { env: proxyEnv, fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return requests.length === 1 ? reply({ tool_calls: [toolCall('inspect_research_state', {})] }) : completion();
  } });
  await f.emit('before_agent_start', { messageType: 'user', prompt: '继续阶段二', systemPromptOptions: { selectedTools: ['research_dispatch'] } }, ctx);
  assert.equal(getLatestRouterDecision(sessionId).providerChannel, 'oc');
  assert.equal(requests.length, 2);
  const { recentTurns, researchState, availableTools, prompt } = JSON.parse(requests[0].messages[1].content);
  assert.equal(prompt, '继续阶段二');
  assert.deepEqual(availableTools, ['research_dispatch']);
  assert.deepEqual(recentTurns, [
    { role: 'user', content: '更早的请求' }, { role: 'assistant', content: '较早的回复' },
    { role: 'user', content: '先试小样本' }, { role: 'assistant', content: '小样本已经运行。' },
  ]);
  const expected = { objective: state.charter.objective, phase: state.phase, claims: state.claims };
  assert.deepEqual(researchState, expected);
  const { events, ...summary } = toolResult(requests[1], 'call-inspect_research_state');
  assert.deepEqual(summary, expected);
  assert.deepEqual(events.map(line => Number(/"seq":(\d+)/.exec(line)[1])), [4, 5, 6, 7, 8, 9, 10, 11]);
  assert.ok(events.every(line => line.length <= 400));
  assert.match(events.at(-1), /\[redacted\]/);
  assert.ok(!JSON.stringify(requests).includes(proxyEnv.CLIPROXY_API_KEY));
});

test('workspace tools are optional and simple tool-enabled requests can finish on the first turn', async t => {
  const cwd = workspace(t);
  for (const [options, context, toolsEnabled] of [
    [{}, { cwd }, true],
    [{ agentTools: false }, { cwd }, false],
    [{}, { cwd, agentTools: false }, false],
    [{}, { cwd: join(cwd, 'missing') }, false],
    [{}, { cwd: join(cwd, 'missing') }, false],
  ]) {
    const requests = [];
    const decide = router(async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return completion(classification({ route: 'direct' }));
    }, options);
    assert.equal((await decide('核对数字', context)).providerChannel, 'oc');
    assert.equal(requests.length, 1);
    assert.equal(Object.hasOwn(requests[0], 'tools'), toolsEnabled);
    assert.equal(Object.hasOwn(requests[0], 'response_format'), !toolsEnabled);
  }
});

test('target-only export restrictions still allow routing with the current request', async t => {
  const cwd = workspace(t);
  let body;
  const decide = router(async (_url, init) => {
    body = JSON.parse(init.body);
    return completion(classification({ restrictions: restrictions({ scope: 'target_only', exportLimited: true }) }));
  });
  const decision = await decide('不要导出这个临时表，拆分科研任务', {
    cwd, recentTurns: [{ role: 'user', content: '临时表中的数据' }], researchState: { objective: '临时表' },
  });
  assert.equal(decision.providerChannel, 'oc');
  assert.equal(decision.route, 'research_dispatch');
  assert.equal(body.tools, undefined);
  assert.deepEqual(JSON.parse(body.messages[1].content), { prompt: '不要导出这个临时表，拆分科研任务' });
});

test('model failover retains the newest eight attempts and only offers submission on the last turn', async t => {
  const cwd = workspace(t), requests = [], perModel = new Map();
  const decide = router(async (_url, init) => {
    const body = JSON.parse(init.body);
    const count = (perModel.get(body.model) ?? 0) + 1;
    perModel.set(body.model, count);
    requests.push(body);
    const call = body.model === MODELS[2] && count === 3
      ? toolCall('submit_routing_decision', classification()) : toolCall('list_workspace', {});
    return reply({ tool_calls: [call] }, body.model);
  }, { config: { maxAgentTurns: 3 } });
  const hit = await decide('检查工作区', { cwd });
  assert.deepEqual([...perModel], MODELS.map(model => [model, 3]));
  for (const body of requests.filter((_, i) => i % 3 === 2)) assert.deepEqual(toolNames(body), ['submit_routing_decision']);
  assert.equal(hit.providerChannel, 'official');
  assert.equal(hit.fallbackUsed, true);
  assert.equal(hit.attempts.length, 8);
  assert.deepEqual(hit.attempts.map(attempt => attempt.error), [
    undefined, 'invalid-response', undefined, undefined, 'invalid-response', undefined, undefined, undefined,
  ]);
  assert.equal(hit.attempts.at(-1).ok, true);
});

test('a credential echoed in reasoning or escaped tool arguments is never replayed', async t => {
  const key = proxyEnv.CLIPROXY_API_KEY, requests = [];
  const decide = router(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (body.model === MODELS[0]) return reply({ reasoning_content: key, tool_calls: [toolCall('list_workspace', {})] }, body.model);
    if (body.model === MODELS[1]) {
      const submit = toolCall('submit_routing_decision', classification({ reason: '核对 ' + key }));
      submit.function.arguments = submit.function.arguments.replace(key, '\\u0073' + key.slice(1));
      return reply({ tool_calls: [submit] }, body.model);
    }
    return completion(classification(), body.model);
  });
  const decision = await decide('核验实验', { cwd: workspace(t) });
  assert.deepEqual(requests.map(body => body.model), MODELS);
  assert.equal(decision.providerChannel, 'official');
  assert.deepEqual(decision.attempts.map(attempt => attempt.error), ['invalid-response', 'invalid-response', undefined]);
  assert.ok(!JSON.stringify(requests).includes(key));
  assert.ok(!JSON.stringify(decision).includes(key));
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
      if (primaryCalls === 2) return json({ error: 'Unknown parameter: response_format' }, 400);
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

test('active reasoning and content keep SSE alive past the idle timeout', { timeout: 2000 }, async t => {
  const primaryTimeoutMs = 75;
  const output = JSON.stringify(classification());
  const chunks = [
    frame({ reasoning_content: '先' }), frame({ reasoning_content: '检查' }), frame({ reasoning: '证据' }),
    frame({ reasoning: '。' }), frame({ content: output.slice(0, 20) }), frame({ content: output.slice(20) }), DONE,
  ];
  let timer, cancelled = false;
  t.after(() => clearInterval(timer));
  const decide = router(async () => sse(new ReadableStream({
    start(controller) {
      let index = 0;
      const emit = () => {
        controller.enqueue(encoder.encode(chunks[index++]));
        if (index === chunks.length) clearInterval(timer);
      };
      timer = setInterval(emit, 25);
      emit();
    },
    cancel() {
      cancelled = true;
      clearInterval(timer);
    },
  })), { config: { primaryTimeoutMs, models: [qualified(MODELS[0])] } });

  const decision = await decide('检查证据');
  assert.equal(decision.providerChannel, 'oc');
  assert.equal(decision.attempts.length, 1);
  assert.ok(decision.attempts[0].latencyMs > primaryTimeoutMs);
  assert.equal(cancelled, true);
});

test('a non-SSE JSON response keeps the same idle watchdog active while body bytes arrive', { timeout: 2000 }, async () => {
  const primaryTimeoutMs = 75;
  const body = JSON.stringify({ model: MODELS[0], choices: [{ message: { content: JSON.stringify(classification()) } }] });
  const chunks = [body.slice(0, 15), body.slice(15, 30), body.slice(30, 45), body.slice(45, 60), body.slice(60)];
  const decide = router(async () => {
    let index = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await delay(25);
        controller.enqueue(encoder.encode(chunks[index++]));
        if (index === chunks.length) controller.close();
      },
    }), { headers: { 'content-type': 'application/json' } });
  }, { config: { primaryTimeoutMs, models: [qualified(MODELS[0])] } });

  const decision = await decide('检查证据');
  assert.equal(decision.providerChannel, 'oc');
  assert.ok(decision.attempts[0].latencyMs > primaryTimeoutMs);
});

test('SSE falls back after stalling before the first token or mid-stream', { timeout: 2000 }, async t => {
  for (const beforeFirstToken of [true, false]) {
    await t.test(beforeFirstToken ? 'empty heartbeats before the first token' : 'silence after reasoning starts', async t => {
      const requests = [];
      let primarySignal, cancelled = false, heartbeatTimer;
      t.after(() => clearInterval(heartbeatTimer));
      const decide = router(async (_url, init) => {
        const { model } = JSON.parse(init.body);
        requests.push(model);
        if (model !== MODELS[0]) return completion(classification(), model);
        primarySignal = init.signal;
        return sse(new ReadableStream({
          start(controller) {
            if (beforeFirstToken) {
              const heartbeat = encoder.encode(': ping\n\ndata:\n\n' + frame({ content: '', reasoning_content: '', tool_calls: [] }));
              controller.enqueue(heartbeat);
              heartbeatTimer = setInterval(() => controller.enqueue(heartbeat), 10);
            } else {
              controller.enqueue(encoder.encode(frame({ reasoning: '正在检查证据' })));
            }
          },
          cancel() {
            cancelled = true;
            clearInterval(heartbeatTimer);
          },
        }));
      }, { config: { primaryTimeoutMs: 70 } });

      const decision = await decide('检查证据');
      assert.deepEqual(requests, MODELS.slice(0, 2));
      assert.equal(decision.providerChannel, 'sqface');
      assert.equal(decision.attempts[0].status, 200);
      assert.equal(decision.attempts[0].error, 'timeout');
      assert.equal(primarySignal.aborted, true);
      assert.equal(cancelled, true);
    });
  }
});

test('a model timeout aborts a pending tool follow-up and falls back to a fresh transcript', async t => {
  const cwd = workspace(t), requests = [], signals = [];
  const decide = router(async (_url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    signals.push(init.signal);
    if (requests.length === 1) return reply({ tool_calls: [toolCall('list_workspace', {})] }, body.model);
    if (body.model === MODELS[0]) return new Promise(() => {});
    return completion(classification(), body.model);
  }, { config: { primaryTimeoutMs: 250 } });
  const hit = await decide('检查工作区', { cwd });
  assert.deepEqual(requests.map(body => body.model), [MODELS[0], MODELS[0], MODELS[1]]);
  assert.equal(hit.providerChannel, 'sqface');
  assert.equal(hit.attempts[1].error, 'timeout');
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
  assert.notEqual(signals[1], signals[2]);
  assert.equal(requests[1].messages.at(-1).role, 'tool');
  assert.deepEqual(requests[2].messages, requests[0].messages);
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
  const env = { WAVE1A_PROXY_TEST_TOKEN: 'synthetic-registry-token' };
  const decision = await router(fetchImpl, { env, modelsPath })('核对一个数字');
  await router(fetchImpl, { env: { ...env, ...proxyEnv }, modelsPath })('核对一个数字');
  assert.deepEqual(observed, [
    ['http://registry.invalid/v1/chat/completions', 'Bearer synthetic-registry-token'],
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

test('steering prevents an in-flight route from inspecting the workspace or posting a follow-up', async t => {
  const f = harness(), sessionId = 'router-steered-inspection';
  const cwd = workspace(t), ctx = { cwd, sessionManager: { getSessionId: () => sessionId } };
  t.after(() => setLatestRouterDecision(sessionId, undefined));
  let arrived, respond, calls = 0;
  const posted = new Promise(resolve => { arrived = resolve; });
  const replyPending = new Promise(resolve => { respond = resolve; });
  registerDispatchRouter(f.pi, { env: proxyEnv, fetchImpl: async () => {
    calls++;
    arrived();
    return replyPending;
  } });
  const turn = f.emit('before_agent_start', { messageType: 'user', prompt: '查看实验文件' }, ctx);
  await posted;
  await f.emit('input', { text: '禁止将数据外发给外部模型', source: 'interactive', streamingBehavior: 'steer' }, ctx);
  await turn;
  respond(reply({ tool_calls: [toolCall('list_workspace', {})] }));
  assert.equal(calls, 1);
  assert.equal(getLatestRouterDecision(sessionId), undefined);
});

test('steering and the host turn signal cancel active SSE without trying another channel', { timeout: 2000 }, async t => {
  for (const source of ['steering', 'host signal']) {
    await t.test(source, async t => {
      const f = harness(), sessionId = 'router-stream-abort-' + ++nextSession;
      const controller = new AbortController();
      const ctx = { signal: controller.signal, sessionManager: { getSessionId: () => sessionId } };
      t.after(() => setLatestRouterDecision(sessionId, undefined));
      let reading, requestSignal, calls = 0, cancelled = false;
      const pendingRead = new Promise(resolve => { reading = resolve; });
      registerDispatchRouter(f.pi, { env: proxyEnv, fetchImpl: async (_url, init) => {
        calls++;
        requestSignal = init.signal;
        return sse(new ReadableStream({
          start(stream) { stream.enqueue(encoder.encode(frame({ reasoning_content: '正在核对' }))); },
          pull() { reading(); },
          cancel() { cancelled = true; },
        }));
      } });
      const turn = f.emit('before_agent_start', { messageType: 'user', prompt: '检查证据' }, ctx);
      await pendingRead;
      if (source === 'steering') {
        await f.emit('input', { text: '停止核对', source: 'interactive', streamingBehavior: 'steer' }, ctx);
      } else {
        controller.abort();
      }
      assert.equal(requestSignal.aborted, true);
      await turn;
      assert.equal(cancelled, true);
      assert.equal(calls, 1);
      assert.equal(getLatestRouterDecision(sessionId), undefined);
    });
  }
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
    ['Subagent updates above.', 'user'], ['Inspect subagent updates above. Answer pending supervisor requests within your authority.', 'user'],
    ['Background task completed: scout', 'user'],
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
    assert.equal(init.headers['x-pi-local-token'], 'synthetic-dashboard-token');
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
  assert.equal(tool.parameters.properties.disputes.type, 'string');
  assert.equal(tool.parameters.properties.supersedes.type, 'string');
  assert.deepEqual(tool.parameters.properties.intent.enum, ['handoff', 'challenge', 'verify', 'correction', 'conclusion', 'question', 'progress']);
  assert.deepEqual(tool.parameters.properties.category.enum, ['conclusion', 'finding', 'dead-end', 'artifact', 'open-question']);
  assert.match(tool.promptGuidelines.join('\n'), /all-peers.*verified workflow/);
  assert.match(tool.promptGuidelines.join('\n'), /supersedes=/);
  assert.doesNotMatch(tool.promptGuidelines.join('\n'), /8 direct|4 rounds/);
  const actions = [
    { action: 'blackboard', limit: 5 },
    { action: 'publish_finding', requestId: 'finding-1', title: 'Verified result', category: 'conclusion',
      summary: 'The artifact supports the claim.', evidence: ['results/checked.json'], tags: ['baseline'] },
    { action: 'publish_finding', requestId: 'finding-2', title: 'Challenge prior fit', category: 'open-question',
      summary: 'Needs denser mesh.', disputes: 'finding-old' },
    { action: 'publish_finding', requestId: 'finding-3', title: 'Corrected fit', category: 'conclusion',
      summary: 'Dense mesh converges.', supersedes: 'finding-old' },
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

test('per-turn research_dispatch routing enforces Plan-First even after completed historical plans', async t => {
  const f = dispatchFixture(t, { classify: text => text.includes('直接回答')
    ? classification({ route: 'direct', topology: 'none' })
    : classification({ route: 'research_dispatch', topology: 'staged_handoff' }) });
  f.snapshot.decisionRequired = false;
  f.snapshot.childrenPending = false;
  f.snapshot.plans = [{ id: 'completed-prior', status: 'completed', tasks: [{ id: 'done', status: 'completed' }] }];

  await f.start('两份内容按照国自然的标准各写一份基金申请书');
  assert.equal((await f.execute({ action: 'status' })).details.decisionRequired, true);
  for (let i = 0; i < 3; i++) assert.equal(await f.gate('read', { path: `doc-${i}.md` }), undefined);
  const blockedRead = await f.gate('read', { path: 'doc-3.md' });
  assert.equal(blockedRead.block, true);
  assert.match(blockedRead.reason, /routed to research_dispatch/);
  assert.match(blockedRead.reason, /research_dispatch delegate|submit an already decomposed plan/);
  assert.equal((await f.gate('write', { path: '基金申请材料/01.md' })).block, true);

  assert.equal((await f.execute(plan('nsfc-round-2'))).details.status, 'ok');
  assert.equal((await f.execute({ action: 'status' })).details.decisionRequired, false);
  assert.equal(await f.gate('write', { path: '基金申请材料/01.md' }), undefined);

  // A subsequent research_dispatch turn re-arms the per-turn gate and can be satisfied by atomic.
  await f.start('再规划一轮新实验方案');
  assert.equal((await f.gate('write', { path: 'plan.md' })).block, true);
  assert.equal((await f.execute({ action: 'atomic', reason: 'Confirmed indivisible after inspection' })).details.status, 'ok');
  assert.equal(await f.gate('write', { path: 'plan.md' }), undefined);

  // Direct turns, wake turns, and turns with active pending children are not blocked.
  await f.start('直接回答一个概念问题');
  assert.equal((await f.execute({ action: 'status' })).details.decisionRequired, false);
  assert.equal(await f.gate('write', { path: 'notes.md' }), undefined);

  await f.start('[research_dispatch receipt abc] Plan completed', 'extension', 'user');
  assert.equal(await f.gate('write', { path: 'final.md' }), undefined);

  f.snapshot.childrenPending = true;
  await f.start('再拆分一批实验任务');
  assert.equal((await f.execute({ action: 'status' })).details.decisionRequired, false);
  assert.equal(await f.gate('write', { path: 'summary.md' }), undefined);
});

test('default policy removes maxAgentTurns and response wait timeout caps while preserving abort cancellation', async t => {
  const cwd = workspace(t);
  writeFileSync(join(cwd, 'notes.txt'), 'line1\n');
  let turns = 0;
  const decide = router(async (_url, init) => {
    turns++;
    const body = JSON.parse(init.body);
    if (turns <= 5) return reply({ tool_calls: [toolCall('list_workspace', {}, `call-${turns}`)] }, body.model);
    await delay(40);
    return reply({ tool_calls: [toolCall('submit_routing_decision', classification({ reason: '六轮深度核对后派发。' }))] }, body.model);
  });
  const decision = await decide('多轮检查工作区后再拆分科研任务', { cwd });
  assert.equal(turns, 6);
  assert.equal(decision.providerChannel, 'oc');
  assert.equal(decision.reason, '六轮深度核对后派发。');
  assert.equal(decision.attempts.length, 6);
  assert.ok(decision.attempts.every(attempt => attempt.ok));

  // Without a wait timeout, an explicit turnSignal still aborts immediately.
  const controller = new AbortController();
  let seenSignal;
  const waiting = router(async (_url, init) => {
    seenSignal = init.signal;
    return new Promise(() => {});
  })('等待取消', { turnSignal: controller.signal });
  await delay(20);
  assert.equal(seenSignal.aborted, false);
  controller.abort();
  assert.equal(await waiting, undefined);
  assert.equal(seenSignal.aborted, true);
});
