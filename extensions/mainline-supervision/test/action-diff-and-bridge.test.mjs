// Deterministic unit & integration tests for Objective Action Diff, Host Bridge,
// Persistent Supervisor adapter integration, and research-loop persistent guards.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createActionDiffTracker,
  classifyToolAction,
  detectUserStopIntent,
  isProgressOrNotePath,
} from '../src/action-diff.mjs';
import {
  detectGoalHermesState,
  isPersistentSupervisorSession,
  postSupervisionEvent,
  postSupervisorReportState,
  fetchSupervisionStatus,
} from '../src/host-bridge.mjs';
import { loadAdapter } from '../scripts/host-env.mjs';
import { MockStore } from './mock-core.mjs';
import { checkResearchRetirement } from '../../research-loop/src/retirement-check.mjs';
import { registerWorkbenchDispatchTool } from '../../research-loop/src/workbench-dispatch-tool.mjs';
import { registerWorkbenchCommunicationTool } from '../../research-loop/src/workbench-communication-tool.mjs';

const imported = await loadAdapter();
const { createMainlineAdapter } = imported.default?.createMainlineAdapter ? imported.default : imported;
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

// ---------------------------------------------------------------------------
// 1. isProgressOrNotePath
// ---------------------------------------------------------------------------
test('isProgressOrNotePath distinguishes pure progress/note docs from substantive research artifacts', () => {
  for (const p of [
    '研究进度.md',
    'docs/研究进度.md',
    '进度.md',
    'TODO.md',
    'todo.md',
    'PLAN.md',
    'plan.md',
    'PROGRESS.md',
    'NOTES.md',
    'notes.md',
    'SUMMARY.md',
    'HANDOFF.md',
    'HANDOFF-worker-2.md',
    'handoff_phase1.md',
    'WORKLOG.md',
    'CHANGELOG.md',
    'MEMO.md',
    'MEMO_03.md',
    '.pi/research-loop/state.json',
    '.pi/mainline-supervision/state.json',
    'subdir/.pi/cache.json',
  ]) {
    assert.equal(isProgressOrNotePath(p), true, `expected note path: ${p}`);
  }

  for (const p of [
    'paper.tex',
    'sections/methods.tex',
    'reports/dft_benchmark_report.md',
    'analysis_report.md',
    'manuscript.md',
    'src/solver.py',
    'src/plan.py',
    'scripts/progress.sh',
    'scripts/run_dft.py',
    'data/summary.csv',
    'data/results.json',
    'notebooks/analysis.ipynb',
  ]) {
    assert.equal(isProgressOrNotePath(p), false, `expected substantive path: ${p}`);
  }
});

// ---------------------------------------------------------------------------
// 2. classifyToolAction
// ---------------------------------------------------------------------------
test('classifyToolAction categorizes dispatch, edits, shell commands, ask_user, and read-only calls accurately', () => {
  const cwd = '/work/proj';

  // research_dispatch
  for (const action of ['plan', 'delegate', 'reopen']) {
    assert.deepEqual(classifyToolAction('research_dispatch', { action, planId: 'p1' }, cwd), {
      category: 'dispatch',
      substantive: true,
    });
  }
  for (const action of ['status', 'atomic', 'report', 'pause', 'resume', 'cancel']) {
    assert.deepEqual(classifyToolAction('research_dispatch', { action }, cwd), {
      category: 'read_only',
      substantive: false,
    });
  }

  // research_session & subagents
  assert.deepEqual(classifyToolAction('research_session', { role: 'research-numerics' }, cwd), {
    category: 'dispatch',
    substantive: true,
  });
  assert.deepEqual(classifyToolAction('subagent', { agent: 'worker', task: 'run' }, cwd), {
    category: 'dispatch',
    substantive: true,
  });
  assert.deepEqual(classifyToolAction('subagent_fanout', { role: 'worker', tasks: ['a'] }, cwd), {
    category: 'dispatch',
    substantive: true,
  });
  assert.deepEqual(classifyToolAction('subagent_parallel', { tasks: ['a'] }, cwd), {
    category: 'dispatch',
    substantive: true,
  });
  for (const action of ['status', 'list', 'models', 'children.list']) {
    assert.deepEqual(classifyToolAction('subagent', { action }, cwd), {
      category: 'read_only',
      substantive: false,
    });
  }

  // ask_user
  assert.deepEqual(classifyToolAction('ask_user', { question: 'confirm?' }, cwd), {
    category: 'ask_user',
    substantive: false,
  });

  // write / edit / multi_edit
  assert.deepEqual(classifyToolAction('write', { path: '/work/proj/研究进度.md' }, cwd), {
    category: 'doc_note_edit',
    substantive: false,
    path: '研究进度.md',
  });
  assert.deepEqual(classifyToolAction('edit', { path: './PLAN.md' }, cwd), {
    category: 'doc_note_edit',
    substantive: false,
    path: 'PLAN.md',
  });
  assert.deepEqual(classifyToolAction('write', { path: '/work/proj/src/solver.py' }, cwd), {
    category: 'code_or_data_edit',
    substantive: true,
    path: 'src/solver.py',
  });
  assert.deepEqual(classifyToolAction('multi_edit', { files: [{ path: 'TODO.md' }, { path: 'src/kernel.py' }] }, cwd), {
    category: 'code_or_data_edit',
    substantive: true,
    path: 'src/kernel.py',
    paths: ['TODO.md', 'src/kernel.py'],
  });

  // read-only shell vs mutating shell
  for (const command of [
    'ls -la',
    'cat README.md',
    'head -n 20 logs/run.log',
    'tail -n 50 out.txt',
    'pwd',
    'echo hello',
    'stat src/solver.py',
    'wc -l data.csv',
    'find src -name "*.py"',
    'grep -rn foo src/',
    'rg pattern src/',
    'git status',
    'git log -n 5',
    'git diff HEAD~1',
    'ps aux',
    'df -h',
    'free -m',
    'whoami',
    'date',
    'ls -la && git status',
    'grep foo src/a.py | wc -l',
  ]) {
    const res = classifyToolAction('bash', { command }, cwd);
    assert.equal(res.category, 'read_only_cmd', command);
    assert.equal(res.substantive, false, command);
  }

  for (const command of [
    'echo done > flag.txt',
    'cat a.txt >> b.txt',
    'ls -la && python3 train.py',
    'git status; pytest tests/',
    'cat x.txt || touch fallback.txt',
    'find . -name "*.tmp" -delete',
    'python3 scripts/run.py',
    'node --test',
    'sbatch job.sh',
    'echo $(python3 mutate.py)',
  ]) {
    const res = classifyToolAction('bash', { command }, cwd);
    assert.equal(res.category, 'exec_cmd', command);
    assert.equal(res.substantive, true, command);
  }

  // Other execution tools
  assert.equal(classifyToolAction('bg_delegate', { task: 'run' }, cwd).substantive, true);
  assert.equal(classifyToolAction('bg_run_pi', { prompt: 'run' }, cwd).substantive, true);
  assert.equal(classifyToolAction('ctx_execute_file', { path: 'run.py' }, cwd).substantive, true);
  assert.equal(classifyToolAction('ssh-bash', { command: 'sbatch run.slurm' }, cwd).substantive, true);
  assert.equal(classifyToolAction('ssh-bash', { command: 'ls -la /scratch' }, cwd).substantive, false);
  assert.equal(classifyToolAction('slurm_submit', { script: 'job.sh' }, cwd).substantive, true);

  // Read-only tools
  for (const toolName of ['read', 'grep', 'find', 'ls', 'bg_status', 'bg_logs', 'research_communication', 'mainline_supervision']) {
    assert.deepEqual(classifyToolAction(toolName, {}, cwd), {
      category: 'read_only',
      substantive: false,
    });
  }
});

// ---------------------------------------------------------------------------
// 3. detectUserStopIntent
// ---------------------------------------------------------------------------
test('detectUserStopIntent catches explicit stop/pause prompts without false-triggering continuations', () => {
  for (const prompt of [
    '停',
    '暂停',
    '先停一下',
    '停下，别跑了',
    '先不要改代码',
    '别做了',
    'stop',
    'Stop right here',
    'pause for now',
    'hold on, let us check',
    '先讨论一下路线',
    '只回答这个问题',
    '不用继续了',
    '今天先不要做开发，梳理现状即可',
    '请先暂停一下',
    '先停下来看看结果',
    '停止推进当前分支',
    'Please stop working on this',
    'Let us pause research until tomorrow',
  ]) {
    assert.equal(detectUserStopIntent(prompt), true, `expected stop intent: ${prompt}`);
  }

  for (const prompt of [
    '继续监控 HPC 如果停了就推进',
    '如果作业暂停了就重新提交并跑完对照实验',
    '继续跑 DFT 计算并验证所有指标',
    '不要停止，继续完成剩余任务',
    '帮我分析这份收敛曲线并修复拟合脚本',
    '',
  ]) {
    assert.equal(detectUserStopIntent(prompt), false, `unexpected stop intent: ${prompt}`);
  }
});

// ---------------------------------------------------------------------------
// 4. createActionDiffTracker (lip-service, redaction, tunnel vision)
// ---------------------------------------------------------------------------
test('createActionDiffTracker detects lip-service zero-progress turns and redacts secrets', () => {
  const tracker = createActionDiffTracker({ cwd: '/proj' });
  const started = tracker.startTurn({
    prompt: '请推进计算 token=super-secret-value-123 Bearer abcdef12345',
    isCompletionWake: false,
  });
  assert.equal(started.hadUserStopIntent, false);
  assert.doesNotMatch(started.promptExcerpt, /super-secret-value-123|abcdef12345/);
  assert.match(started.promptExcerpt, /\[redacted\]/);

  tracker.recordToolCall({ toolName: 'read', toolCallId: 'c1', input: { path: 'src/solver.py' } });
  tracker.recordToolCall({ toolName: 'bash', toolCallId: 'c2', input: { command: 'git status' } });
  tracker.recordToolCall({ toolName: 'edit', toolCallId: 'c3', input: { path: '/proj/研究进度.md' } });
  tracker.recordToolResult({ toolName: 'edit', toolCallId: 'c3', input: { path: '/proj/研究进度.md' }, isError: false, resultText: 'ok' });

  const diff = tracker.finishTurn({ assistantText: '下一步我打算先检查数据 api_key=sk-secret-xyz999999999' });
  assert.equal(diff.substantiveActions, 0);
  assert.deepEqual(diff.modifiedCodeOrDataFiles, []);
  assert.deepEqual(diff.modifiedDocOrNoteFiles, ['研究进度.md']);
  assert.equal(diff.readOnlyCalls, 2);
  assert.equal(diff.askedUser, false);
  assert.equal(diff.errorCount, 0);
  assert.equal(diff.tunnelVisionSignal, null);
  assert.doesNotMatch(diff.lastAssistantSummary, /sk-secret-xyz999999999/);
});

test('createActionDiffTracker detects tunnel vision across 4 turns (file edits + repeated error, and 3 consecutive error turns)', () => {
  // Case A: same non-note file edited >= 3 times AND same error signature >= 2 times across recent 4 turns
  const trackerA = createActionDiffTracker({ cwd: '/proj' });
  for (let i = 1; i <= 3; i++) {
    trackerA.startTurn({ prompt: `attempt ${i}` });
    trackerA.recordToolCall({ toolName: 'edit', toolCallId: `e-${i}`, input: { path: 'src/solver.py' } });
    trackerA.recordToolCall({ toolName: 'bash', toolCallId: `b-${i}`, input: { command: 'python3 src/solver.py' } });
    if (i >= 2) {
      trackerA.recordToolResult({
        toolName: 'bash',
        toolCallId: `b-${i}`,
        input: { command: 'python3 src/solver.py' },
        isError: true,
        resultText: `ValueError: matrix singular at line ${100 + i} (0x7f000${i})\ntraceback...`,
      });
    }
    const diff = trackerA.finishTurn({ assistantText: `tried fix ${i}` });
    if (i < 3) {
      assert.equal(diff.tunnelVisionSignal, null);
    } else {
      assert.ok(diff.tunnelVisionSignal);
      assert.equal(diff.tunnelVisionSignal.kind, 'repeated-error-loop');
      assert.equal(diff.tunnelVisionSignal.file, 'src/solver.py');
      assert.ok(diff.tunnelVisionSignal.count >= 3);
      assert.equal(diff.repeatedErrorSignature, diff.tunnelVisionSignal.errorSignature);
    }
  }

  // Case B: >= 3 consecutive error turns on same signature without file edits
  const trackerB = createActionDiffTracker({ cwd: '/proj' });
  for (let i = 1; i <= 3; i++) {
    trackerB.startTurn({ prompt: `run ${i}` });
    trackerB.recordToolCall({ toolName: 'bash', toolCallId: `r-${i}`, input: { command: 'pytest tests/' } });
    trackerB.recordToolResult({
      toolName: 'bash',
      toolCallId: `r-${i}`,
      input: { command: 'pytest tests/' },
      isError: true,
      resultText: `ModuleNotFoundError: No module named 'ase' at /tmp/run-${i}/test.py`,
    });
    const diff = trackerB.finishTurn();
    if (i < 3) assert.equal(diff.tunnelVisionSignal, null);
    else {
      assert.ok(diff.tunnelVisionSignal);
      assert.equal(diff.tunnelVisionSignal.kind, 'repeated-error-loop');
      assert.equal(diff.tunnelVisionSignal.count, 3);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. host-bridge.mjs (Goal Hermes detection, persistent supervisor identity, loopback HTTP)
// ---------------------------------------------------------------------------
test('detectGoalHermesState handles native nested entries, flat fixtures, cleared state, and errors safely', () => {
  const nativeActiveCtx = {
    sessionManager: {
      getBranch: () => [
        { type: 'custom', customType: 'pi-goal-hermes:state', data: { goal: { status: 'paused', goal: 'Old goal' } } },
        { type: 'custom', customType: 'pi-goal-hermes:state', data: { goal: { status: 'active', goal: 'Converge NEB barrier' } } },
      ],
    },
  };
  assert.deepEqual(detectGoalHermesState(nativeActiveCtx), {
    active: true,
    status: 'active',
    goal: 'Converge NEB barrier',
  });

  const clearedCtx = {
    sessionManager: {
      getBranch: () => [
        { type: 'custom', customType: 'pi-goal-hermes:state', data: { goal: { status: 'active', goal: 'Old' } } },
        { type: 'custom', customType: 'pi-goal-hermes:state', data: { goal: { status: 'cleared', goal: 'Old' } } },
      ],
    },
  };
  assert.deepEqual(detectGoalHermesState(clearedCtx), {
    active: false,
    status: 'cleared',
    goal: null,
  });

  const flatCtx = {
    sessionManager: {
      getBranch: () => [
        { type: 'custom', customType: 'pi-goal-hermes:state', data: { status: 'active', goal: 'x'.repeat(300) } },
      ],
    },
  };
  const flat = detectGoalHermesState(flatCtx);
  assert.equal(flat.active, true);
  assert.equal(flat.status, 'active');
  assert.equal(flat.goal.length, 240);

  const throwingCtx = { sessionManager: { getBranch: () => { throw new Error('boom'); } } };
  assert.deepEqual(detectGoalHermesState(throwingCtx), { active: false, status: null, goal: null });
});

test('isPersistentSupervisorSession distinguishes tenure-persistent supervisor from dispatcher tasks and other roles', () => {
  const mkInspect = result => () => result;
  assert.equal(
    isPersistentSupervisorSession({}, {
      inspectContext: mkInspect({
        status: 'ready',
        context: { researchSession: { role: 'research-mainline-supervisor', dispatcherManaged: false } },
      }),
    }),
    true,
  );
  assert.equal(
    isPersistentSupervisorSession({}, {
      inspectContext: mkInspect({
        status: 'ready',
        context: { researchSession: { role: 'research-mainline-supervisor', dispatchId: 'plan-1', taskId: 't1' } },
      }),
    }),
    false,
  );
  assert.equal(
    isPersistentSupervisorSession({}, {
      inspectContext: mkInspect({
        status: 'ready',
        context: { researchSession: { role: 'research-mainline-supervisor', dispatcherManaged: true } },
      }),
    }),
    false,
  );
  assert.equal(
    isPersistentSupervisorSession({}, {
      inspectContext: mkInspect({
        status: 'ready',
        context: { researchSession: { role: 'research-numerics', dispatcherManaged: false } },
      }),
    }),
    false,
  );
  assert.equal(
    isPersistentSupervisorSession({}, {
      inspectContext: mkInspect({ status: 'not-joined', error: 'research-workbench-session-not-joined' }),
    }),
    false,
  );
});

test('host-bridge loopback HTTP helpers post events, bind sessionId on report-state, fetch status, and fail open', async () => {
  const calls = [];
  const ctx = { cwd: '/work/proj', sessionManager: { getSessionId: () => 'sess-main-1' } };
  const resolveAuth = () => ({ baseUrl: 'http://127.0.0.1:4199', token: 'local-secret-tok' });
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes('/supervision/event')) {
      return new Response(JSON.stringify({ status: 'ok', persistentSupervisorActive: true, supervision: { status: 'monitoring' } }), { status: 200 });
    }
    if (String(url).includes('/supervision/report-state')) {
      return new Response(JSON.stringify({ status: 'ok', supervision: { status: 'waiting_external', diagnosis: { category: 'RESOURCE_EXTERNAL_WAIT' } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ status: 'ok', supervision: { status: 'standby' } }), { status: 200 });
  };

  const evRes = await postSupervisionEvent({
    ctx,
    eventType: 'turn_settled',
    payload: { actionDiff: { substantiveActions: 0 } },
    fetchImpl,
    resolveAuth,
  });
  assert.equal(evRes.ok, true);
  assert.equal(evRes.persistentSupervisorActive, true);
  assert.equal(calls[0].url, 'http://127.0.0.1:4199/api/res-workflow/supervision/event');
  assert.equal(calls[0].headers['x-pi-local-token'], 'local-secret-tok');
  assert.equal(calls[0].body.sessionId, 'sess-main-1');
  assert.equal(calls[0].body.eventType, 'turn_settled');

  const repRes = await postSupervisorReportState({
    ctx,
    report: { sessionId: 'spoofed-id', category: 'RESOURCE_EXTERNAL_WAIT', summary: 'Waiting on Slurm', externalWaitMinutes: 20 },
    fetchImpl,
    resolveAuth,
  });
  assert.equal(repRes.ok, true);
  assert.equal(calls[1].url, 'http://127.0.0.1:4199/api/res-workflow/supervision/report-state');
  assert.equal(calls[1].body.sessionId, 'sess-main-1', 'sessionId must come from ctx, never spoofed report');
  assert.equal(calls[1].body.category, 'RESOURCE_EXTERNAL_WAIT');

  const stRes = await fetchSupervisionStatus({ ctx, fetchImpl, resolveAuth });
  assert.equal(stRes.ok, true);
  assert.equal(calls[2].url, 'http://127.0.0.1:4199/api/res-workflow/supervision?cwd=%2Fwork%2Fproj');
  assert.equal(calls[2].method, 'GET');

  // Non-loopback host rejected fail-open without ever calling fetch
  let remoteFetched = false;
  const remoteRes = await postSupervisionEvent({
    ctx,
    eventType: 'session_start',
    resolveAuth: () => ({ baseUrl: 'https://evil.example.com', token: 'tok' }),
    fetchImpl: async () => { remoteFetched = true; return new Response('{}'); },
  });
  assert.equal(remoteRes.ok, false);
  assert.equal(remoteFetched, false);

  // Network failure fails open cleanly
  const failRes = await postSupervisionEvent({
    ctx,
    eventType: 'session_start',
    resolveAuth,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(failRes.ok, false);
});

// ---------------------------------------------------------------------------
// 6. index.ts adapter integration: Main session telemetry + Persistent supervisor report_state
// ---------------------------------------------------------------------------
function adapterHarness(t, { isSupervisor = false, persistentSupervisorActive = true, goalHermes = { active: false, status: null, goal: null } } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mainline-bridge-test-'));
  const hooks = new Map();
  const listeners = new Map();
  const rpcSpawns = [];
  const statuses = [];
  const postedEvents = [];
  const postedReports = [];
  let tool;

  const events = {
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    emit(name, payload) {
      for (const fn of listeners.get(name) ?? []) fn(payload);
    },
  };
  events.on('subagents:rpc:v1:request', req => {
    if (req.method === 'ping') {
      events.emit('subagents:rpc:v1:reply:' + req.requestId, {
        version: 1, requestId: req.requestId, method: 'ping', success: true,
        data: { version: 1, capabilities: { asyncSpawn: true }, events: { asyncComplete: 'subagent:async-complete' } },
      });
    } else if (req.method === 'spawn') {
      rpcSpawns.push(req);
    }
  });

  const ctx = {
    cwd,
    hasUI: true,
    sessionManager: {
      getSessionId: () => (isSupervisor ? 'sup-sess-1' : 'main-sess-1'),
      getSessionFile: () => path.join(cwd, 'session.jsonl'),
    },
    ui: {
      confirm: async () => true,
      setStatus: (key, text) => statuses.push({ key, text }),
      notify: () => {},
    },
  };
  const pi = {
    events,
    on: (name, fn) => hooks.set(name, fn),
    registerTool: v => { tool = v; },
    registerCommand: () => {},
    sendMessage: () => {},
  };

  createMainlineAdapter(pi, {
    Store: MockStore,
    env: {},
    enableHostBridge: true,
    hostBridge: {
      detectGoalHermesState: () => goalHermes,
      isPersistentSupervisorSession: () => isSupervisor,
      postSupervisionEvent: async ({ eventType, payload }) => {
        postedEvents.push({ eventType, payload });
        return {
          ok: true,
          persistentSupervisorActive,
          supervision: { status: 'monitoring', activeGoalHermes: goalHermes.active },
        };
      },
      postSupervisorReportState: async ({ report }) => {
        postedReports.push(report);
        return {
          ok: true,
          supervision: { status: 'waiting_external', diagnosis: { category: report.category, summary: report.summary } },
        };
      },
    },
  });

  const fire = (name, event = {}) => hooks.get(name)?.(event, ctx);
  const act = p => tool.execute('call', p, null, null, ctx);
  t.after(() => {
    fire('session_shutdown');
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, ctx, fire, act, rpcSpawns, statuses, postedEvents, postedReports };
}

test('Main session emits session_start, user_prompt, and turn_settled Action Diff and skips legacy ephemeral spawns when persistent host is active', async t => {
  const h = adapterHarness(t, { isSupervisor: false, persistentSupervisorActive: true, goalHermes: { active: true, status: 'active', goal: 'Run benchmark' } });
  h.fire('session_start');
  await flush();

  assert.equal(h.postedEvents.length, 1);
  assert.equal(h.postedEvents[0].eventType, 'session_start');
  assert.equal(h.postedEvents[0].payload.goalHermesActive, true);
  assert.ok(h.statuses.some(s => s.text.startsWith('主线监督：') && s.text.includes('常驻监督中')));

  // Configure legacy store as well to prove persistentHostActive suppresses legacy RPC spawn!
  await h.act({ action: 'configure', coreText: 'Run benchmark', approvedPaths: ['src/solver.py'], authorized: true });
  await flush();
  assert.equal(h.rpcSpawns.length, 0, 'legacy ephemeral subagent spawn must be skipped when persistent host supervisor is active');

  // Ordinary turn with only note edit -> Action Diff substantiveActions=0
  h.fire('before_agent_start', { prompt: '请继续推进数值求解' });
  await flush();
  assert.equal(h.postedEvents.some(e => e.eventType === 'user_prompt'), true);
  const userEv = h.postedEvents.find(e => e.eventType === 'user_prompt');
  assert.equal(userEv.payload.hadUserStopIntent, false);
  assert.equal(userEv.payload.goalHermesActive, true);

  h.fire('tool_call', { toolName: 'edit', toolCallId: 'note-1', input: { path: '研究进度.md' } });
  h.fire('tool_result', { toolName: 'edit', toolCallId: 'note-1', input: { path: '研究进度.md' }, content: [{ type: 'text', text: 'updated' }], isError: false });
  h.fire('agent_end', { messages: [{ role: 'assistant', content: [{ type: 'text', text: '已更新研究进度文档，下一步将执行训练。' }] }] });
  h.fire('agent_settled');
  await flush();

  const settledEv = h.postedEvents.find(e => e.eventType === 'turn_settled');
  assert.ok(settledEv);
  assert.equal(settledEv.payload.actionDiff.substantiveActions, 0);
  assert.deepEqual(settledEv.payload.actionDiff.modifiedDocOrNoteFiles, ['研究进度.md']);
  assert.equal(h.rpcSpawns.length, 0);

  // Non-supervisor session cannot invoke report_state
  await assert.rejects(
    h.act({ action: 'report_state', category: 'ON_TRACK', summary: 'forged' }),
    /Only the persistent research-mainline-supervisor session may call report_state/,
  );
});

test('Persistent supervisor session never emits self-recursion events and can call report_state', async t => {
  const h = adapterHarness(t, { isSupervisor: true, persistentSupervisorActive: true });
  h.fire('session_start');
  h.fire('before_agent_start', { prompt: '[mainline-supervisor-wakeup] check progress' });
  h.fire('tool_call', { toolName: 'read', toolCallId: 'r1', input: { path: '.pi/research-loop/state.json' } });
  h.fire('agent_end', { messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Reviewed.' }] }] });
  h.fire('agent_settled');
  await flush();

  assert.equal(h.postedEvents.length, 0, 'persistent supervisor must not emit stall/prompt events back to host');
  assert.equal(h.rpcSpawns.length, 0, 'persistent supervisor must never spawn legacy ephemeral subagents');

  const res = await h.act({
    action: 'report_state',
    category: 'RESOURCE_EXTERNAL_WAIT',
    summary: 'Waiting on Slurm DFT job 48291',
    evidence: ['slurm/48291.out'],
    nextAction: 'Recheck job completion in 20 minutes',
    externalWaitMinutes: 20,
    externalWaitReason: 'Slurm DFT job running on compute node',
    targetSessionIds: ['main-sess-1'],
  });
  assert.equal(h.postedReports.length, 1);
  assert.equal(h.postedReports[0].category, 'RESOURCE_EXTERNAL_WAIT');
  assert.equal(h.postedReports[0].externalWaitMinutes, 20);
  assert.equal(res.details.status, 'waiting_external');
});

// ---------------------------------------------------------------------------
// 7. research-loop surgical guards for persistent supervisor
// ---------------------------------------------------------------------------
test('research-loop allows report_state under read-only and blocks persistent supervisor auto-retirement', async () => {
  // 7a. workbench-dispatch-tool.mjs L435 allows mainline_supervision report_state under readOnly
  const handlers = new Map();
  const supCtx = { cwd: '/workspace', sessionManager: { getSessionId: () => 'sup-1' } };
  registerWorkbenchDispatchTool(
    { registerTool: () => {}, on: (name, fn) => handlers.set(name, fn) },
    {
      readContext: async () => ({
        sessionId: 'sup-1',
        researchSession: { origin: 'research_session', parentSessionId: 'main-1', role: 'research-mainline-supervisor', readOnly: true, dispatcherManaged: false },
      }),
      request: async () => ({
        status: 'ok', sessionId: 'sup-1', collaborator: true, plans: [], assignment: null, decisionRequired: false, childrenPending: false, declaredTasks: 0,
      }),
    },
  );
  const reportStateDecision = await handlers.get('tool_call')({
    toolName: 'mainline_supervision',
    input: { action: 'report_state', category: 'ON_TRACK', summary: 'Aligned' },
  }, supCtx);
  assert.equal(reportStateDecision, undefined, 'read-only persistent supervisor may call mainline_supervision report_state');
  const writeDecision = await handlers.get('tool_call')({
    toolName: 'write',
    input: { path: 'src/foo.py', content: 'x' },
  }, supCtx);
  assert.equal(writeDecision.block, true, 'read-only persistent supervisor remains blocked from editing files');

  // 7b. retirement-check.mjs refuses persistent supervisor readiness without calling probe
  let probeCalled = 0;
  const adoptionId = 'adopt-' + 'a'.repeat(24);
  const charterHash = 'sha256:' + 'b'.repeat(64);
  const supBinding = {
    sessionId: 'sup-1', adoptionId, charterHash,
    researchSession: { origin: 'research_session', parentSessionId: 'main-1', role: 'research-mainline-supervisor', dispatcherManaged: false },
  };
  const reportReceipt = {
    id: 'rep-1', sessionId: 'sup-1', parentSessionId: 'main-1', adoptionId, charterHash, status: 'completed', persisted: true,
  };
  const retired = await checkResearchRetirement(
    { cwd: '/workspace', isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => 'sup-1', getEntries: () => [] } },
    {
      settled: true,
      binding: supBinding,
      report: reportReceipt,
      probe: async () => { probeCalled += 1; return {}; },
    },
  );
  assert.equal(retired.ready, false);
  assert.ok(retired.reasons.includes('persistent-supervisor-tenure-scoped'));
  assert.equal(probeCalled, 0);

  // 7c. workbench-communication-tool.mjs never auto-shuts down persistent supervisor on agent_settled
  let shutdowns = 0;
  const commHooks = new Map();
  let commTool;
  registerWorkbenchCommunicationTool(
    { registerTool: v => { commTool = v; }, on: (name, fn) => commHooks.set(name, fn) },
    {
      request: async () => ({ status: 'ok', reportReceipt }),
      readContext: async () => supBinding,
      retirementProbe: async () => { throw new Error('probe should not run for persistent supervisor'); },
    },
  );
  const commCtx = {
    cwd: '/workspace',
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'sup-1', getEntries: () => [] },
    shutdown: () => { shutdowns += 1; },
  };
  await commTool.execute('rep', { action: 'report', requestId: 'r-1', status: 'completed', summary: 'Attempted self-retire' }, undefined, undefined, commCtx);
  await commHooks.get('agent_settled')({}, commCtx);
  assert.equal(shutdowns, 0, 'persistent supervisor must never auto-shutdown on agent_settled');
});
