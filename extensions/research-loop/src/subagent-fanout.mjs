import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { freemem, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeDelegationEventRestrictions, tierModelCandidates } from './delegation-policy.mjs';
import { readWorkbenchRecordContext } from './workbench-context.mjs';
import { spawnResearchWorkflow } from './workflow-launch.mjs';

const roleTiers = {
  scout: 'worker', worker: 'worker', reviewer: 'commander', 'evidence-auditor': 'intelligence',
  researcher: 'worker', oracle: 'commander', delegate: 'worker', 'hpc-mail-courier': 'worker',
};
const tiers = ['worker', 'commander', 'intelligence'];
const modelPattern = '^[^/\\s]+/[^\\s]+$';
const isDelegation = name => name === 'subagent' || name === 'subagent_fanout';
const isReviewer = role => role === 'reviewer' || role === 'evidence-auditor';
const codeFile = /\.(?:py|tsx?|js|mjs|cjs|sh|rs|go|c|cc|cpp|h|hpp|java|json|ya?ml|toml|css|html|sql)$/i;
const readOnly = 'Read-only inspection. Do not modify files or run state-changing commands.';

function availableMemoryMiB() {
  if (process.platform === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync('/proc/meminfo', 'utf8'));
      if (match) return Math.floor(Number(match[1]) / 1024);
    } catch { /* Fall back to the OS free-memory estimate. */ }
  }
  return Math.floor(freemem() / 2 ** 20);
}

function concurrencyCap(memory, child) {
  if (memory >= 2560) return child ? 3 : 5;
  if (memory >= 1536) return child ? 2 : 3;
  return memory >= 1200 ? 2 : 1;
}

function batchParams(agent, tasks, limit) {
  if (tasks.length === 1) return { agent, task: tasks[0] };
  const args = { tasks: tasks.map(task => ({ agent, task })) };
  // The named resource interprets placeholders and rejects capacity overrides.
  if (limit === tasks.length && !tasks.some(t => /\{(?:task|previous|outputs\.\w+)\}/.test(t))) {
    return { workflow: 'parallel', args };
  }
  return {
    script: [
      'const children = await runs.all(args.tasks.map((item, i) => ({ ...item, key: "task-" + (i + 1) })));',
      'const failed = children.filter(child => !child.ok);',
      'if (failed.length) throw new Error(failed.map(child => child.key + ": " + child.error).join(", "));',
      'return { ok: true, children };',
    ].join('\n'),
    args, globalConcurrencyLimit: limit,
  };
}

async function launch(pi, ctx, params, tier, explicitModel, signal) {
  const candidates = explicitModel ? [explicitModel] : tierModelCandidates(tier);
  const fallbacks = [];
  for (const model of candidates) {
    signal?.throwIfAborted();
    try {
      const data = await spawnResearchWorkflow({ pi, ctx, cwd: ctx.cwd,
        params: { ...params, model, async: true, context: 'fresh' } });
      const runId = data?.details?.runId ?? data?.details?.asyncId;
      if (typeof runId !== 'string' || !runId) throw new Error('research-workflow-rpc-unconfirmed');
      return { model, runId, asyncDir: data.details.asyncDir, ...(fallbacks.length ? { fallbacks } : {}) };
    } catch (error) {
      const reason = String(error.cause?.message ?? error.message);
      const retryable = /quota|rate[-_ ]?limit|\b429\b|too many requests|model.{0,100}(?:unavailable|not (?:found|available))|unknown model/i;
      if (model === candidates.at(-1) || !error.cause || !retryable.test(`${error.cause.code} ${reason}`)) {
        throw new Error(reason, { cause: error });
      }
      fallbacks.push({ model, reason });
    }
  }
}

function receipt(details) {
  return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
}

function explorationKey(name, input) {
  if (['read', 'grep', 'find', 'ls'].includes(name)) {
    return JSON.stringify([path.normalize(input.path || '.'), input.pattern ?? '', input.glob ?? '']);
  }
  if (name !== 'bash' || typeof input.command !== 'string') return;
  const command = input.command.trim().replace(/[ \t]+/g, ' ');
  // Count straightforward inspection pipelines. Leave compound or mutating shell work alone.
  if (/[;&<>`\n]|\$\(|\|\|/.test(command)) return;
  const segments = command.split('|').map(s => s.trim());
  if (!segments.every(s => /^(?:rg|grep|find|ls|cat|head|tail|wc|sed|awk|git (?:status|diff|log))(?: |$)/.test(s))) return;
  if (segments.some(s => /^find\b.* -(?:delete|exec(?:dir)?|ok(?:dir)?|fprint\w*|fls)\b/.test(s)
    || /^sed .*?(?:-[^- ]*i|--in-place|-f |--file|(?:^|[^a-zA-Z])[we](?:\s|['"]|$))/.test(s)
    || /^awk .*?(?:-[fi] |--(?:file|include)|\bsystem\s*\()/.test(s)
    || / --(?:output|pre|ext-diff|exec-path)(?:[= ]|$)/.test(s))) return;
  return 'bash:' + segments[0];
}

function reviewSnapshot(state, cwd) {
  const edits = state.edits;
  if (!edits.length) return;
  const paths = [...new Set(edits.map(edit => edit.file))].sort();
  const sequence = edits.at(-1).sequence;
  const stats = paths.map(file => {
    try {
      const stat = statSync(path.resolve(cwd, file));
      return [file, stat.size, stat.mtimeMs];
    } catch { return [file, sequence]; }
  });
  const digest = createHash('sha256').update(JSON.stringify([edits.length, stats])).digest('hex');
  return { paths, sequence, digest };
}

function reviewed(state, snapshot) {
  if (!snapshot) return;
  state.reviewedDigest = snapshot.digest;
  state.edits = state.edits.filter(edit => edit.sequence > snapshot.sequence);
}

function requestsReview(name, input) {
  if (name === 'subagent_fanout') return isReviewer(input.role);
  if (name !== 'subagent' || input.action) return false;
  return isReviewer(input.agent) || input.workflow === 'review'
    || input.workflow === 'parallel' && Array.isArray(input.args?.tasks) && input.args.tasks.some(t => isReviewer(t?.agent))
    || Array.isArray(input.tasks) && input.tasks.some(t => isReviewer(t?.agent))
    || Array.isArray(input.chain) && input.chain.some(t => isReviewer(t?.agent)
      || Array.isArray(t?.parallel) && t.parallel.some(p => isReviewer(p?.agent)));
}

function editedPath(cwd, raw) {
  if (typeof raw !== 'string') return;
  // Pi's edit/write tools expand @paths, tilde, file URLs and pasted Unicode spaces.
  let target = raw.replace(/^@/, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
  if (target.startsWith('~/')) target = path.join(homedir(), target.slice(2));
  if (target.startsWith('file://')) target = fileURLToPath(target);
  const file = path.relative(cwd, path.resolve(cwd, target));
  if (codeFile.test(file) && !file.split(path.sep).includes('.pi')) return file;
}

export function registerSubagentFanout(pi, options = {}) {
  const sessions = new Map();
  const key = ctx => ctx?.sessionManager?.getSessionId?.() ?? ctx?.sessionManager ?? ctx;
  const child = () => (options.env ?? process.env).PI_SUBAGENT_CHILD === '1';
  function session(ctx) {
    const id = key(ctx);
    if (!sessions.has(id)) sessions.set(id, {
      targets: new Set(), edits: [], sequence: 0, explicit: new Map(), brakeTriggeredThisTurn: 0,
      hasFanout: options.defaultActive === true, hasSubagent: false,
    });
    return sessions.get(id);
  }
  const tool = {
    name: 'subagent_fanout', label: 'Subagent fan-out',
    description: 'Launch independent tasks for one role in a detached batch. Selects a tier model and limits parallel work to available memory.',
    promptSnippet: 'Batch 1–12 independent tasks for one subagent role with automatic tier model selection and memory-aware concurrency.',
    promptGuidelines: ['Use subagent_fanout for independent tasks that share a role. Give each task its own target and expected result.'],
    parameters: {
      type: 'object', required: ['role', 'tasks'], additionalProperties: false,
      properties: {
        role: { type: 'string', enum: Object.keys(roleTiers) },
        tasks: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'string', minLength: 1, pattern: '\\S' } },
        tier: { type: 'string', enum: tiers, description: 'Defaults to the tier for this role.' },
        model: { type: 'string', pattern: modelPattern, description: 'Pin a provider/model. Omit for policy selection and quota fallback.' },
        worktree: { type: 'boolean', description: 'Give each child an isolated Git worktree.' },
        concurrency: { type: 'integer', minimum: 1, maximum: 5, description: 'Optional lower limit on simultaneous children.' },
      },
    },
    async execute(_id, input, signal, _onUpdate, ctx) {
      const { role, tasks, tier = roleTiers[role], model, concurrency, worktree } = input;
      if (!Object.hasOwn(roleTiers, role) || !tiers.includes(tier) || !Array.isArray(tasks)
        || !tasks.length || tasks.length > 12 || !tasks.every(t => typeof t === 'string' && t.trim())
        || model !== undefined && (typeof model !== 'string' || !new RegExp(modelPattern).test(model))
        || concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5)
        || worktree !== undefined && typeof worktree !== 'boolean') return receipt({ status: 'blocked', error: 'invalid-parameters' });
      const record = (options.readWorkbenchRecordContext ?? readWorkbenchRecordContext)(ctx, options);
      const restricted = session(ctx).restrictions?.readOnly || record?.researchSession?.readOnly === true;
      if (restricted && role === 'worker') return receipt({ status: 'blocked', error: 'read-only-mode' });
      const memAvailableMiB = (options.readAvailableMemoryMiB ?? availableMemoryMiB)();
      const isChild = typeof options.isMultiAgentChild === 'function' ? options.isMultiAgentChild(ctx)
        : options.isMultiAgentChild ?? Boolean(record?.researchSession);
      const cap = concurrencyCap(memAvailableMiB, isChild);
      const effectiveConcurrency = Math.min(concurrency ?? cap, cap, tasks.length);
      const params = batchParams(role, restricted ? tasks.map(t => readOnly + '\n' + t) : tasks, effectiveConcurrency);
      if (worktree) params.worktree = true;
      try {
        const run = await launch(pi, ctx, params, tier, model, signal);
        return receipt({ status: 'launched', role, count: tasks.length, tier, effectiveConcurrency, memAvailableMiB, ...run });
      } catch (error) { return receipt({ status: 'failed', error: error.message }); }
    },
  };
  pi.registerTool(tool);
  pi.on('input', (event, ctx) => {
    const state = session(ctx);
    state.restrictions = mergeDelegationEventRestrictions(state.restrictions, event, true, ctx);
  });
  pi.on('before_agent_start', (event, ctx) => {
    const state = session(ctx);
    state.restrictions = mergeDelegationEventRestrictions(state.restrictions, event, false, ctx);
    const selected = event.systemPromptOptions?.selectedTools ?? pi.getActiveTools?.();
    state.hasFanout = Array.isArray(selected) ? selected.includes('subagent_fanout') : options.defaultActive === true;
    state.hasSubagent = Array.isArray(selected) && selected.includes('subagent');
    state.brakeTriggeredThisTurn = 0;
    state.wake = event.messageType === 'custom' || /^(?:Subagent updates above\.|Background task)|<background-task-notification>/.test(event.prompt ?? '');
  });
  pi.on('tool_call', (event, ctx) => {
    if (child()) return;
    const state = session(ctx), input = event.input ?? {};
    if (isDelegation(event.toolName)) {
      state.targets.clear();
      if (requestsReview(event.toolName, input)) state.explicit.set(event.toolCallId, reviewSnapshot(state, ctx.cwd));
      return;
    }
    if (!state.hasFanout && !state.hasSubagent) return;
    const target = explorationKey(event.toolName, input);
    if (!target || state.targets.has(target)) return;
    state.targets.add(target);
    if (!state.brakeTriggeredThisTurn && state.targets.size >= (options.serialExploreThreshold ?? 5)) {
      state.brakeTriggeredThisTurn++;
      const call = state.hasFanout
        ? 'subagent_fanout({ role: "scout", tasks: ["Inspect <first target>", "Inspect <second target>"] })'
        : `subagent({ workflow: "parallel", args: { tasks: [{ agent: "scout", task: "Inspect <first target>" }, { agent: "scout", task: "Inspect <second target>" }] }, model: ${JSON.stringify(tierModelCandidates('worker')[0])}, async: true, options: { context: "fresh" } })`;
      return { block: true, reason: `Batch remaining independent inspections with ${call}. You can continue a dependent inspection directly.` };
    }
  });
  pi.on('tool_result', (event, ctx) => {
    if (child()) return;
    const state = session(ctx);
    if (isDelegation(event.toolName)) {
      const snapshot = state.explicit.has(event.toolCallId) ? state.explicit.get(event.toolCallId)
        : requestsReview(event.toolName, event.input ?? {}) ? reviewSnapshot(state, ctx.cwd) : undefined;
      state.explicit.delete(event.toolCallId);
      if (!event.isError && (event.toolName !== 'subagent_fanout' || event.details?.status === 'launched')) reviewed(state, snapshot);
      return;
    }
    if (event.isError || !['edit', 'write'].includes(event.toolName)) return;
    const file = editedPath(ctx.cwd, event.input?.path);
    if (!file) return;
    state.edits.push({ file, write: event.toolName === 'write', sequence: ++state.sequence });
  });

  pi.on('agent_settled', (event, ctx) => {
    const state = session(ctx);
    if (child() || event.aborted || state.wake || state.flight || !state.edits.length) return;
    if (state.edits.length < 2 && !state.edits[0].write) return;
    const snapshot = reviewSnapshot(state, ctx.cwd);
    if (snapshot.digest === state.unconfirmedDigest) return;
    if (snapshot.digest === state.reviewedDigest) { reviewed(state, snapshot); return; }
    const task = [readOnly, 'Review the diff and these files for correctness, edge cases, regressions, and scientific or contract consistency.',
      'Return concise findings with file:line references.', ...snapshot.paths.slice(0, 20).map(file => JSON.stringify(file))].join('\n');
    // Reserve before emitting RPC. Settlement never waits for a slow or absent bridge.
    const flight = { early: new Set(), controller: new AbortController() };
    state.flight = flight;
    void launch(pi, ctx, { agent: 'reviewer', task }, 'commander', undefined, flight.controller.signal).then(run => {
      if (state.flight !== flight) return;
      reviewed(state, snapshot);
      flight.runId = run.runId;
      flight.ui = ctx.ui;
      if (flight.early.has(run.runId)) {
        state.flight = undefined;
        ctx.ui?.setStatus?.('subagent-auto-review', undefined);
        return;
      }
      flight.early.clear();
      ctx.ui?.setStatus?.('subagent-auto-review', `Read-only review · ${run.model} · ${run.runId}`);
    }).catch(error => {
      if (state.flight !== flight) return;
      state.flight = undefined;
      // A missing acknowledgment can mean the original launch succeeded.
      if (error.message === 'research-workflow-rpc-unconfirmed') state.unconfirmedDigest = snapshot.digest;
      ctx.ui?.setStatus?.('subagent-auto-review', `Review launch unconfirmed · ${error.message}`);
    });
  });
  pi.events?.on?.('subagent:async-complete', event => {
    const id = event?.runId ?? event?.id;
    if (!id) return;
    for (const state of sessions.values()) {
      const flight = state.flight;
      if (!flight) continue;
      if (!flight.runId) flight.early.add(id);
      else if (flight.runId === id) {
        state.flight = undefined;
        flight.ui?.setStatus?.('subagent-auto-review', undefined);
      }
    }
  });
  pi.on('session_shutdown', (_event, ctx) => {
    const state = sessions.get(key(ctx));
    state?.flight?.controller.abort();
    if (state) state.flight = undefined;
    sessions.delete(key(ctx));
    ctx?.ui?.setStatus?.('subagent-auto-review', undefined);
  });
  return tool;
}
