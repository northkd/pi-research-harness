import { requireWorkbenchRecordContext } from './workbench-context.mjs';
import { readBoundedJson, readDashboardLocalAuth } from './workbench-session-tool.mjs';
import { checkResearchRetirement } from './retirement-check.mjs';
import { createLocalRetirementProbe } from './retirement-probe.mjs';

const ACTIONS = ['send', 'pending', 'ack', 'reply', 'report', 'status', 'blackboard', 'publish_finding'];
const FIELDS = ['action', 'requestId', 'to', 'kind', 'summary', 'evidence', 'messageId', 'status', 'cursor',
  'intent', 'title', 'category', 'tags', 'disputes', 'supersedes', 'crossPlan', 'limit'];
const PEER_ERRORS = {
  'research-communication-peer-queued': { nextAction: 'send-async-memo-or-contact-parent', message: 'Peer is queued. Send progress or decision to its taskId for deferred delivery, or ask parent for an urgent decision. Queue order remains in force.' },
  'research-communication-peer-ended': { nextAction: 'contact-parent', message: 'Peer has ended. Escalate to parent using the existing scope and a new requestId.' },
  'research-communication-peer-loop-limit': { nextAction: 'contact-parent', message: 'The connected host stopped this peer exchange. Send the unresolved question to parent.' },
  'research-communication-peer-settled': { nextAction: 'contact-parent', message: 'This peer request is settled because one assignment or session ended. Escalate unresolved work to parent.' },
};
const result = (value, error = false) => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: value, ...(error ? { isError: true } : {}) });
const isPersistentSupervisorBinding = binding => {
  const rs = binding?.researchSession;
  return !!rs && rs.role === 'research-mainline-supervisor'
    && !rs.dispatchId && !rs.taskId && rs.dispatcherManaged !== true;
};

const TRANSIENT_RETRY_DELAYS_MS = [400, 1200];
const sleepMs = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(new Error('research-communication-aborted')); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(new Error('research-communication-aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

export function createResearchCommunicationClient(options = {}) {
  const maxRetries = Number.isInteger(options.maxTransientRetries) && options.maxTransientRetries >= 0 ? options.maxTransientRetries : TRANSIENT_RETRY_DELAYS_MS.length;
  const retryDelays = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : TRANSIENT_RETRY_DELAYS_MS;
  const wait = options.sleep ?? sleepMs;
  return async (ctx, params, signal) => {
    const joined = await (options.readContext ?? requireWorkbenchRecordContext)(ctx);
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    if (!joined || joined.sessionId !== sessionId) throw new Error('research-communication-session-not-joined');
    if (Object.keys(params).some(key => !FIELDS.includes(key))) throw new Error('research-communication-unknown-field');
    const auth = await (options.resolveAuth ?? (() => readDashboardLocalAuth(options.authOptions)))();
    const url = new URL('/api/res-workflow/communication', auth.baseUrl);
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) throw new Error('research-communication-destination-not-loopback');
    for (let attempt = 0; ; attempt += 1) {
      let response;
      try {
        response = await (options.fetchImpl ?? globalThis.fetch)(url, {
          method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', 'x-pi-local-token': auth.token },
          body: JSON.stringify({ ...params, sessionId }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        });
      } catch (error) {
        if (!signal?.aborted && attempt < maxRetries) {
          await wait(retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 400, signal);
          continue;
        }
        throw error;
      }
      const value = await readBoundedJson(response, 24 * 1024);
      if (response.ok && value?.status === 'ok') return value;
      const code = value?.code ?? 'research-communication-unavailable';
      const transient = (response.status >= 500 || response.status === 429) && code === 'research-communication-unavailable';
      if (transient && !signal?.aborted && attempt < maxRetries) {
        await wait(retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 400, signal);
        continue;
      }
      throw new Error(code);
    }
  };
}

export function registerWorkbenchCommunicationTool(pi, options = {}) {
  const request = options.request ?? createResearchCommunicationClient(options);
  const recovery = new Map();
  const retirements = new Map();
  const tool = {
    name: 'research_communication', label: 'Research communication',
    description: 'Durable parent, child and peer communication across plans in the same verified research workflow. Send requests, progress or decisions, reply to exact requests, acknowledge handled messages, and report results to parent. Read the shared research blackboard with blackboard and add evidence-backed findings, artifacts or open questions with publish_finding. The host verifies scope and lineage for formal research_session collaborators.',
    promptSnippet: 'Coordinate freely with verified workflow peers across plans. Share important findings on the blackboard and report assignment results to parent.',
    promptGuidelines: [
      'For formal parent-child help, send kind=request to parent; its reply resolves the exact request. HARD RULE: when hitting missing permissions, coordination questions, or temporary/recoverable blockers, send kind=request to parent and pause your turn to stay suspended waiting for parent reply — NEVER prematurely submit report(status="blocked") while awaiting parent resolution.',
      'Use research_dispatch status peers for the live plan roster (siblings that were queued at startup may now be in_progress). Proactively coordinate directly with peers on shared interfaces, schemas, parameters, cross-checks, or downstream handoffs. Send to in_progress peers by sessionId or unambiguous taskId, with crossPlan:true for peers on another plan in the verified workflow. Use intent to mark a handoff, challenge, verification, correction, conclusion, question or progress update. Report results to parent.',
      'queued peers accept only progress/decision addressed by taskId as deferred notes. They appear at scheduled startup without waking the task or changing the queue. Requests to queued peers and messages to ended peers are refused; ask parent for urgent or unresolved work.',
      'Broadcast progress or decision with action=send. Use to=peers for your plan or to=all-peers for the verified workflow. Each eligible recipient has a separate acknowledgement.',
      'Exchange evidence and questions with verified peers as often as the work requires, across plans as well as within a plan. Follow the existing assignment, scope, read-only and export permissions.',
      'Use blackboard to read shared findings. Treat blackboard entries as indexed summaries, verify cited evidence[] files before building on critical claims, and never trust [DISPUTED] entries blindly. Use publish_finding with title, category, summary and evidence paths to record conclusions, observations, dead ends, artifacts or open questions.',
      'When doubting a prior blackboard entry: (1) inspect its evidence[] files first; (2) escalate to parent via send(to="parent", kind="request", intent="challenge") — or ask the persistent research-mainline-supervisor (crossPlan:true) about prior-plan criteria — rather than reviving ended workers; (3) record the challenge with publish_finding(category="open-question", disputes="<target-entry-id>"); (4) once verified, publish the replacement with publish_finding(..., supersedes="<target-entry-id>") so the outdated entry is marked superseded and excluded from future startup digests.',
      'An unresolved peer request becomes peerSettled when either assignment or session ends. It stays visible for escalation to parent and stops holding retirement. Treat research-communication-peer-settled and research-communication-peer-ended as terminal for that peer exchange.',
      'Keep a stable requestId on retries. Changed content requires a new ID. Do not copy raw transcripts or thinking; send a concise summary and relative evidence references.',
      'Routine progress and partial checkpoints are saved silently; status includes them. Use request for help or a decision requiring action, and report completed/blocked/failed for a result. These actionable messages notify the recipient automatically.',
      'pending lists actionable unprocessed messages and unanswered requests. Read and act, then reply to requests or ack other messages. An ack alone does not resolve a request. Wait for native notifications instead of repeatedly polling inboxes, dispatch status or resources.',
      'Direct formal collaborators report completed/partial/blocked/failed here, with actual findings. Assigned dispatcher results are forwarded to their real dispatcher assignment.',
      'A direct parent may reopen and resume any non-active child (blocked, failed, completed, or exited) by sending request/reply/decision to its child sessionId here, or via research_dispatch action="reopen". The host reopens the assignment and wakes the original child session automatically after capacity admission.',
      'Each branch decides its own later decomposition within the approved scope. Coordinate scientific handoffs and review with peers. Ask the lead for decisions about scope or permissions.',
      'Preserve user stop/no-delegate, read-only, egress, resource and publication boundaries. Do not treat a reply as a grant or a reason to bypass a denied operation.',
    ],
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ACTIONS, description: 'Use send for requests, progress or decisions, reply for an exact request, report for a parent receipt, blackboard to read shared findings, and publish_finding to add a finding.' },
      requestId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9_-]+$', description: 'Stable ID for send, reply, report and publish_finding retries.' },
      to: { type: 'string', description: 'parent (default), sessionId or taskId. Use peers for a plan broadcast or all-peers for a workflow broadcast. Broadcasts and queued peer memos accept progress or decision. Report targets parent.' },
      kind: { type: 'string', enum: ['progress', 'request', 'decision'] },
      intent: { type: 'string', enum: ['handoff', 'challenge', 'verify', 'correction', 'conclusion', 'question', 'progress'] },
      summary: { type: 'string', minLength: 1, maxLength: 16000 },
      evidence: { type: 'array', maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 1024 } },
      title: { type: 'string', minLength: 1, maxLength: 160, description: 'Short title for publish_finding.' },
      category: { type: 'string', enum: ['conclusion', 'finding', 'dead-end', 'artifact', 'open-question'] },
      tags: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 64 } },
      disputes: { type: 'string', minLength: 1, maxLength: 256, description: 'For publish_finding: existing blackboard entry ID challenged by this entry. Marks target status as disputed without deleting history.' },
      supersedes: { type: 'string', minLength: 1, maxLength: 256, description: 'For publish_finding: existing blackboard entry ID replaced by this verified entry. Marks target status as superseded and excludes it from future startup digests.' },
      crossPlan: { type: 'boolean', description: 'Include other plans in the verified workflow when addressing a peer directly.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum number of findings to return from blackboard.' },
      messageId: { type: 'string', description: 'Exact received message for ack/reply.' },
      cursor: { type: 'string', description: 'For pending/status pagination, reuse nextCursor to see messages beyond a bounded page.' },
      status: { type: 'string', enum: ['completed', 'partial', 'blocked', 'failed'] },
    } },
    async execute(_id, params, signal, _update, ctx) {
      try {
        const value = await request(ctx, params, signal);
        if (params.action === 'report' && value.reportReceipt && params.status !== 'partial') {
          let persistentSupervisor = false;
          try {
            const binding = await (options.readContext ?? requireWorkbenchRecordContext)(ctx);
            persistentSupervisor = isPersistentSupervisorBinding(binding);
          } catch { /* Defer to agent_settled guard if binding lookup is unavailable here. */ }
          if (!persistentSupervisor) retirements.set(ctx.sessionManager.getSessionId(), value.reportReceipt);
        }
        return result(value);
      }
      catch (error) {
        const code = /^[a-z0-9-]+$/.test(error?.message ?? '') ? error.message : 'research-communication-unavailable';
        return result({ status: 'blocked', tool: 'research_communication', error: code,
          ...(PEER_ERRORS[code] ? { retryable: false, ...PEER_ERRORS[code] } : {}),
          ...(code === 'research-communication-awaiting-parent-reply' || code === 'research-dispatch-awaiting-parent-reply' ? {
            retryable: false, nextAction: 'wait-for-parent-reply',
            message: '当前仍有未获父 Agent 回复的 request 正在等待处理。请保持当前会话挂起等待父 Agent 回复并继续完成任务，禁止提前提交 blocked 结单。',
          } : {}),
        }, true);
      }
    },
  };
  pi.registerTool(tool);
  if (typeof pi.on === 'function') pi.on('agent_settled', async (_event, ctx) => {
    const id = ctx?.sessionManager?.getSessionId?.(), report = retirements.get(id);
    if (!report || typeof ctx.shutdown !== 'function') return;
    try {
      const binding = await (options.readContext ?? requireWorkbenchRecordContext)(ctx);
      if (isPersistentSupervisorBinding(binding)) {
        retirements.delete(id);
        return;
      }
      const checked = await checkResearchRetirement(ctx, { settled: true, binding, report,
        probe: options.retirementProbe ?? createLocalRetirementProbe({ request: body => request(ctx, body), reportId: report.id }) });
      if (checked.ready) { retirements.delete(id); ctx.shutdown(); }
      else ctx.ui?.setStatus?.('research-retirement', '交付已保存；等待回收核验：' + checked.reasons.join(', '));
    } catch { ctx.ui?.setStatus?.('research-retirement', '交付已保存；回收状态尚未核实'); }
  });
  if (typeof pi.on === 'function' && typeof pi.sendUserMessage === 'function') {
    const recover = async (event, ctx) => {
      const final = event?.messages?.findLast?.(message => message.role === 'assistant');
      if (['aborted', 'error'].includes(final?.stopReason) || event?.aborted === true || event?.willRetry === true) return;
      if (ctx?.hasPendingMessages?.()) return;
      try {
        const inbox = await request(ctx, { action: 'pending' });
        const pending = (inbox.messages ?? []).filter(message => !message.peerSettled && message.kind !== 'progress'
          && !(message.kind === 'result' && message.status === 'partial')
          && (!message.processed || message.kind === 'request' && !message.resolved));
        if (!pending.length) { recovery.delete(inbox.sessionId); return; }
        const signature = pending.map(message => message.id).join(',');
        const state = recovery.get(inbox.sessionId);
        if (state?.signature === signature && state.reminders >= 2) return;
        if (recovery.size >= 128) recovery.delete(recovery.keys().next().value);
        recovery.set(inbox.sessionId, { signature, reminders: state?.signature === signature ? state.reminders + 1 : 1 });
        pi.sendUserMessage('[research_communication recovery] Durable research messages remain unprocessed. Call research_communication pending; handle live requests, escalate peerSettled questions to parent and ack handled messages. Respect the latest user stop, assignment and scope instructions.', { deliverAs: 'followUp' });
      } catch { /* No verified membership or disconnected host: retain the server inbox. */ }
    };
    pi.on('session_start', recover);
    pi.on('agent_end', recover);
  }
  return tool;
}
