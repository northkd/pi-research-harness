import test from 'node:test';
import assert from 'node:assert/strict';
import { createResearchReceiptHandler, isResearchDispatchReceiptId } from '../research-dispatch-receipts.mjs';
import { createResearchReceiptHandler as createDashboardReceiptHandler } from '../../../../patches/dashboard-v0.20/overlay/packages/extension/src/research-dispatch-receipts.mjs';

for (const [host, createHandler] of [['research', createResearchReceiptHandler], ['dashboard', createDashboardReceiptHandler]]) {
  test(`${host} bridge acknowledges a reopened assignment after acceptance and deduplicates retries`, async () => {
    const promptId = 'research-dispatch-reopen-' + 'b'.repeat(40);
    const message = { type: 'send_prompt', sessionId: 'worker', promptId, text: `[research_dispatch reopen ${promptId}] Continue.` };
    const acks = [], history = [];
    let accepted = false;
    const options = {
      getSessionId: () => message.sessionId, readHistory: () => history,
      handle: async () => {
        if (!accepted) return { type: 'error' };
        history.push({ role: 'user', content: message.text });
      },
      sendAck: ack => acks.push(ack.promptId),
    };
    await createHandler(options)(message);
    assert.deepEqual(acks, []);
    accepted = true;
    await createHandler(options)(message);
    await createHandler(options)(message);
    assert.deepEqual(acks, [promptId, promptId]);
    assert.equal(history.length, 1);
  });
}
const id = 'research-message-message-' + 'a'.repeat(48);
const text = `[research_communication receipt ${id}] Request from child.`;
for (const channel of ['receipt', 'peer']) test(`communication ${channel} wakeups deduplicate across bridge restart and ack after native acceptance`, async () => {
  let launches = 0; const history = [], acks = [];
  const options = { getSessionId: () => 'parent', readHistory: () => history,
    handle: async message => { launches++; assert.equal(acks.length, 0); history.push({ message: { role: 'user', content: message.text } }); },
    sendAck: value => acks.push(value) };
  const message = { type: 'send_prompt', sessionId: 'parent', promptId: id, text: `[research_communication ${channel} ${id}] Read pending.` };
  await createResearchReceiptHandler(options)(message);
  await createResearchReceiptHandler(options)(message);
  assert.equal(launches, 1); assert.equal(acks.length, 2);
  assert.equal(isResearchDispatchReceiptId(id), true);
});
test('failed native prompt acceptance does not acknowledge delivery', async () => {
  let acknowledged = 0;
  const handler = createResearchReceiptHandler({ getSessionId: () => 'parent', readHistory: () => [],
    handle: async () => ({ type: 'error' }), sendAck: () => { acknowledged++; } });
  await handler({ type: 'send_prompt', sessionId: 'parent', promptId: id, text });
  assert.equal(acknowledged, 0);
});
