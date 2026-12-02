import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchCollaborationService } from '../research-collaboration-service.mjs';

test('only one concurrent reservation can break a saturated tree deadlock before registration', async () => {
  const verified = { cwd: '/project', ownerKey: '["host","inert-operator"]', adoptionId: 'adoption', charterHash: 'charter' };
  const tenureId = 'current';
  const child = (id, parentSessionId, tenure = tenureId) => ({
    id, cwd: verified.cwd, status: 'idle', researchSession: { ...verified, workflowCwd: verified.cwd,
      parentSessionId, tenureId: tenure, spawnToken: 'token-' + id, requestId: 'request-' + id },
  });
  const main = child('main', 'old-main', 'old');
  const left = child('left', main.id), right = child('right', main.id);
  const archived = { ...child('archived', main.id), status: undefined, archivedAt: 100 };
  const rows = [main, left, right, archived, child('historical', main.id, 'old')];
  const state = { ...verified, revision: 1, currentTenureId: tenureId, limits: { maxMultiAgents: 2, maxSubagents: 1 },
    tenures: [{ id: tenureId, status: 'current', mainSessionId: main.id, sessionIds: [main.id, left.id, right.id] }],
    detached: {}, nativeQueue: [], sessionReservations: [
      { ...left.researchSession, status: 'reserved' },
      { ...right.researchSession, status: 'reserved' },
      { parentSessionId: main.id, tenureId: 'old', spawnToken: 'old-launch', status: 'reserved' },
    ] };
  const service = createResearchCollaborationService({
    store: { readAll: () => [state], write() {} }, listSessions: () => rows,
    isWaitingCoordinator: (id, tenure) => tenure === tenureId && [left.id, right.id].includes(id),
  });
  const reserve = parent => service.acquireSchedulingReservation({ parent, verified, tenureId,
    requestId: 'request-from-' + parent.id, spawnToken: 'spawn-from-' + parent.id });
  const capacity = { code: 'research-session-concurrency-limit' };
  await assert.rejects(reserve(main), capacity);
  const [first, second] = await Promise.allSettled([reserve(left), reserve(right)]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason.code, capacity.code);
  await service.releaseSchedulingReservation('spawn-from-left');
  await reserve(right);
});
