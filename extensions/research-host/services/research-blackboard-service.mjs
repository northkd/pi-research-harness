import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicJson, maybeJson, privateDir } from '../session-host/files.mjs';
import { ResearchSessionError } from './research-session-service.mjs';

const COUNT_KEY = { conclusion: 'conclusion', finding: 'finding', 'dead-end': 'deadEnd', artifact: 'artifact', 'open-question': 'openQuestion' };
const REPORT_CATEGORY = { completed: 'finding', failed: 'dead-end', blocked: 'open-question' };
const hash = value => createHash('sha256').update(value).digest('hex');
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);

export function findingFromReport(plan, task) {
  const at = task.reportedAt ?? task.finishedAt ?? plan.updatedAt ?? plan.createdAt;
  if (!Object.hasOwn(REPORT_CATEGORY, task.status) || typeof task.summary !== 'string' || !task.summary.trim() || !task.sessionId || !at) return null;
  return { id: `report:${plan.id}:${task.id}`, category: REPORT_CATEGORY[task.status], title: `Report from ${task.role}`,
    summary: task.summary, evidence: task.evidence ?? [], tags: [], authorSessionId: task.sessionId, authorRole: task.role,
    planId: plan.id, taskId: task.id, source: 'report', createdAt: at, updatedAt: at };
}

export function findingFromMessage(row) {
  // The dispatcher owns assigned reports, including receipts forwarded by communication.
  const report = row.kind === 'result' && Object.hasOwn(REPORT_CATEGORY, row.status);
  if (typeof row.summary !== 'string' || !row.summary.trim() || !row.createdAt || (report && row.assignmentReported)
      || (!report && row.kind !== 'decision' && row.intent !== 'conclusion')) return null;
  const role = row.sourceRole ?? 'collaborator';
  return { id: row.broadcastId ?? row.id, category: report ? REPORT_CATEGORY[row.status] : 'conclusion',
    title: `${report ? 'Report' : row.kind === 'decision' ? 'Decision' : 'Conclusion'} from ${role}`,
    summary: row.summary, evidence: row.evidence ?? [], tags: [], authorSessionId: row.from, authorRole: role,
    ...(row.sourcePlanId ? { planId: row.sourcePlanId } : {}), ...(row.sourceTaskId ? { taskId: row.sourceTaskId } : {}),
    source: report ? 'report' : row.kind === 'decision' ? 'decision' : 'communication', createdAt: row.createdAt, updatedAt: row.createdAt };
}

export function createResearchBlackboardService({ directory, historical = () => [], now = () => new Date() }) {
  const scopes = new Map();
  const scopePath = ({ cwd, ownerKey, adoptionId, charterHash }) => path.join(directory, hash(JSON.stringify([cwd, ownerKey, adoptionId, charterHash])));
  const filename = id => hash(id) + '.json';
  function entriesFor(root) {
    if (!scopes.has(root)) {
      const entries = new Map();
      for (const name of fs.readdirSync(privateDir(root))) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const entry = maybeJson(path.join(root, name), 128 * 1024);
        if (entry && typeof entry.id === 'string' && filename(entry.id) === name && Object.hasOwn(COUNT_KEY, entry.category)) entries.set(entry.id, entry);
      }
      scopes.set(root, entries);
    }
    return scopes.get(root);
  }
  function save(root, entries, entry) {
    atomicJson(path.join(root, filename(entry.id)), entry);
    entries.set(entry.id, entry);
    return structuredClone(entry);
  }
  return {
    publish(scope, author, input) {
      const { requestId, category, title, summary, evidence = [], tags = [] } = input;
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || typeof category !== 'string' || !Object.hasOwn(COUNT_KEY, category)
          || !text(title, 160) || !text(summary, 4000) || !Array.isArray(tags) || tags.length > 12 || !tags.every(tag => text(tag, 64))
          || !Array.isArray(evidence) || evidence.length > 16 || !evidence.every(file => text(file, 1024)
            && !path.isAbsolute(file) && !path.win32.isAbsolute(file) && !file.split(/[\\/]/).includes('..'))) {
        throw new ResearchSessionError(400, 'research-blackboard-finding-invalid');
      }
      const root = scopePath(scope), entries = entriesFor(root), id = 'finding-' + hash(JSON.stringify([author.sessionId, requestId]));
      const at = now().toISOString(), previous = entries.get(id);
      const entry = { id, requestId, category, title, summary, evidence: [...evidence], tags: [...tags], authorSessionId: author.sessionId,
        authorRole: author.role, ...(author.planId ? { planId: author.planId } : {}), ...(author.taskId ? { taskId: author.taskId } : {}),
        source: 'explicit', createdAt: previous?.createdAt ?? at, updatedAt: at };
      if (previous && JSON.stringify(previous) === JSON.stringify({ ...entry, updatedAt: previous.updatedAt })) return structuredClone(previous);
      return save(root, entries, entry);
    },
    harvest(scope, entry) {
      if (!entry) return;
      const root = scopePath(scope), entries = entriesFor(root), previous = entries.get(entry.id);
      if (previous && previous.updatedAt >= entry.updatedAt) return;
      save(root, entries, { ...entry, createdAt: previous?.createdAt ?? entry.createdAt });
    },
    snapshot(scope, limit = 20, maxBytes = Infinity, categories) {
      const merged = new Map(scope ? entriesFor(scopePath(scope)) : []);
      if (scope) for (const entry of historical(scope)) {
        const previous = merged.get(entry.id);
        if (!previous || entry.updatedAt > previous.updatedAt) merged.set(entry.id, entry);
      }
      const rows = [...merged.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
      const counts = { total: rows.length, conclusion: 0, finding: 0, deadEnd: 0, artifact: 0, openQuestion: 0 };
      for (const entry of rows) counts[COUNT_KEY[entry.category]]++;
      const snapshot = { entries: [], counts, updatedAt: rows[0]?.updatedAt ?? null };
      const selected = (categories ? rows.filter(entry => categories.includes(entry.category)) : rows).slice(0, limit);
      if (maxBytes === Infinity) return { ...snapshot, entries: structuredClone(selected) };
      for (const entry of selected) {
        snapshot.entries.push(structuredClone(entry));
        if (Buffer.byteLength(JSON.stringify(snapshot)) <= maxBytes) continue;
        snapshot.entries.pop();
        // Some old reports fit the dispatch ledger but exceed the tool's response budget.
        if (!snapshot.entries.length) snapshot.entries.push({ ...structuredClone(entry), evidence: [] });
        break;
      }
      return snapshot;
    },
  };
}
