import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, maybeJson, privateDir } from '../session-host/files.mjs';
import { ResearchSessionError } from './research-session-service.mjs';

const SCHEMA = 'pi-research-router.v1';
const RETAINED = 50;
const MAX_AGE_MS = 180_000;
const ROUTES = ['direct', 'subagent_fanout', 'subagent_parallel', 'research_dispatch'];
const TOPOLOGIES = ['none', 'independent_fanout', 'staged_handoff', 'open_collaboration', 'blind_then_critique'];
const CHANNELS = ['oc', 'sqface', 'official'];
const POLICY_MODELS = [
  { id: 'cliproxy/OC-deepseek-v4.1-flash[1m]', channel: 'oc', label: 'OC DeepSeek Flash' },
  { id: 'cliproxy/sqface-deepseek-flash-1017[1m]', channel: 'sqface', label: 'Sqface DeepSeek Flash' },
  { id: 'cliproxy/deepseek-flash[1m]', channel: 'official', label: 'DeepSeek 官方 Flash' },
];
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const modelId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/()[\]+-]{0,167}$/.test(value);
const boolean = value => typeof value === 'boolean';
const latency = value => Number.isSafeInteger(value) && value >= 0;
const fail = (status, code) => { throw new ResearchSessionError(status, 'research-router-' + code); };

function normalizeDecision(decision) {
  if (!object(decision)) fail(400, 'decision-invalid');
  const { schema, decisionId, decidedAt, restrictions, route, topology, requirePlanGate, autoApproveDispatch,
    encourageQueueing, reason, confidence, suggestedUnits, routerModelRequested, routerModelObserved, providerChannel,
    fallbackUsed, latencyMs, attempts } = decision;
  const date = typeof decidedAt === 'string' ? Date.parse(decidedAt) : NaN;
  if (schema !== SCHEMA || !id(decisionId) || !Number.isFinite(date) || new Date(date).toISOString() !== decidedAt
      || !ROUTES.includes(route) || !TOPOLOGIES.includes(topology) || !text(reason, 160)
      || ![requirePlanGate, autoApproveDispatch, encourageQueueing, fallbackUsed].every(boolean)
      || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 || !latency(latencyMs)
      || ![...CHANNELS, 'fallback-rule'].includes(providerChannel)
      || ![routerModelRequested, routerModelObserved].every(model => model === null || modelId(model))
      || !object(restrictions) || !object(restrictions.resume) || !Array.isArray(suggestedUnits) || suggestedUnits.length > 8
      || !Array.isArray(attempts) || attempts.length > 8) fail(400, 'decision-invalid');
  const { noDelegate, readOnly, exportLimited, scope, resume: { delegation, readOnly: resumeReadOnly, export: resumeExport } } = restrictions;
  if (![noDelegate, readOnly, exportLimited, delegation, resumeReadOnly, resumeExport].every(boolean)
      || !['none', 'target_only', 'session_wide'].includes(scope)) fail(400, 'decision-invalid');
  const units = suggestedUnits.map(unit => {
    if (!object(unit)) fail(400, 'decision-invalid');
    const { id: unitId, channel, role, stage, tier, dependsOn, goalHint, commHint } = unit;
    if (!id(unitId) || !['multi_agent', 'subagent_fanout', 'subagent'].includes(channel) || !text(role, 40) || !text(stage, 40)
        || !['worker', 'commander', 'intelligence'].includes(tier) || !Array.isArray(dependsOn) || dependsOn.length > 8
        || !dependsOn.every(id) || !text(goalHint, 400) || (commHint !== undefined && !text(commHint, 240))) fail(400, 'decision-invalid');
    return { id: unitId, channel, role, stage, tier, dependsOn, goalHint, ...(commHint === undefined ? {} : { commHint }) };
  });
  if (new Set(units.map(unit => unit.id)).size !== units.length) fail(400, 'decision-invalid');
  const checkedAttempts = attempts.map(attempt => {
    if (!object(attempt)) fail(400, 'decision-invalid');
    const { model, channel, ok, status, latencyMs, error } = attempt;
    if (!modelId(model) || !CHANNELS.includes(channel) || !boolean(ok) || !latency(latencyMs)
        || status !== null && (!Number.isInteger(status) || status < 100 || status > 599)
        || error !== undefined && !['circuit-open', 'thinking-unsupported', 'http-error', 'invalid-response', 'timeout', 'network'].includes(error)) fail(400, 'decision-invalid');
    return { model, channel, ok, status, latencyMs, ...(error === undefined ? {} : { error }) };
  });
  return { schema, decisionId, decidedAt, restrictions: { noDelegate, readOnly, exportLimited, scope,
    resume: { delegation, readOnly: resumeReadOnly, export: resumeExport } }, route, topology, requirePlanGate,
    autoApproveDispatch, encourageQueueing, reason, confidence, suggestedUnits: units, routerModelRequested,
    routerModelObserved, providerChannel, fallbackUsed, latencyMs, attempts: checkedAttempts };
}

export function createResearchRouterStore(directory) {
  const fileFor = ({ cwd, ownerKey, adoptionId }) => {
    const name = createHash('sha256').update(JSON.stringify([cwd, ownerKey, adoptionId])).digest('hex');
    return path.join(privateDir(directory), name + '.json');
  };
  const read = file => maybeJson(file, 2 * 1024 * 1024) ?? { totals: {}, decisions: [] };
  return {
    record(scope, sessionId, decision) {
      if (!id(sessionId)) fail(400, 'session-invalid');
      const row = { ...normalizeDecision(decision), sessionId, charterHash: scope.charterHash };
      const file = fileFor(scope), current = read(file);
      const existing = current.decisions.find(item => item.decisionId === row.decisionId);
      if (existing) {
        if (JSON.stringify(existing) !== JSON.stringify(row)) fail(409, 'decision-conflict');
        return row.decisionId;
      }
      const decisions = [row, ...current.decisions].sort((a, b) => b.decidedAt.localeCompare(a.decidedAt)).slice(0, RETAINED);
      const totals = { ...current.totals, [scope.charterHash]: (current.totals[scope.charterHash] ?? 0) + 1 };
      atomicJson(file, { totals, decisions });
      return row.decisionId;
    },
    snapshot(scope) {
      const ledger = scope ? read(fileFor(scope)) : null;
      const recentDecisions = ledger?.decisions.filter(row => row.charterHash === scope.charterHash).slice(0, 20)
        .map(({ charterHash: _charterHash, ...decision }) => decision) ?? [];
      return { policyModels: structuredClone(POLICY_MODELS), latestDecision: recentDecisions[0] ?? null,
        recentDecisions, activeChannel: recentDecisions[0]?.providerChannel ?? null, totalDecisions: ledger?.totals[scope.charterHash] ?? 0 };
    },
    recentForSession(scope, sessionId, createdAt) {
      const at = Date.parse(createdAt);
      const row = read(fileFor(scope)).decisions.find(item => {
        const age = at - Date.parse(item.decidedAt);
        return item.sessionId === sessionId && item.charterHash === scope.charterHash && age >= 0 && age <= MAX_AGE_MS;
      });
      if (!row) return null;
      const { decisionId, routerModelObserved, providerChannel, route, topology, reason, fallbackUsed, latencyMs, decidedAt } = row;
      return { decisionId, routerModelObserved, providerChannel, route, topology, reason, fallbackUsed, latencyMs, decidedAt };
    },
  };
}
