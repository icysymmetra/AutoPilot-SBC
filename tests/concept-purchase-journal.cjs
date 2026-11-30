const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const modulePromise = import('data:text/javascript;base64,' +
  Buffer.from(readFileSync('page/concept-purchase-journal.js')).toString('base64'));
const key = 'eaData.conceptPurchaseReceipts.v1';
const intent = (id = 'receipt-1', definitionId = 27) => ({ action: 'prepare', contextKey: 'account:persona:console',
  receipt: { id, runId: 'run-1', occurrenceId: 'occ-1', ownerId: 'plan-1', tradeId: 'trade-' + id, definitionId, amount: 500 } });
async function fixture() {
  const data = new Map(); let fail = false;
  const storage = { get: async key => structuredClone(data.get(key)),
    set: async (key, value) => { if (fail) throw Error('Disk full'); data.set(key, structuredClone(value)); } };
  const { createConceptPurchaseJournal } = await modulePromise;
  return { data, storage, create: (options = {}) => createConceptPurchaseJournal({ storage, ...options }), fail: value => { fail = value; } };
}
test('a persisted intent survives owner restart and never expires into replacement buying', async () => {
  const f = await fixture(); await f.create().request(intent());
  const restarted = f.create();
  assert.equal((await restarted.request({ action: 'list', contextKey: intent().contextKey }))[0].status, 'pending');
  await assert.rejects(restarted.request(intent('replacement')), /unconfirmed/);
  assert.equal(f.data.get(key).receipts.length, 1);
});
test('concurrent requests for one definition cannot both prepare bids', async () => {
  const f = await fixture(), journal = f.create();
  const result = await Promise.allSettled([journal.request(intent('a')), journal.request(intent('b'))]);
  assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(f.data.get(key).receipts.length, 1);
});
test('replaying a request preserves its identity and never signals a second dispatch', async () => {
  const f = await fixture(), journal = f.create();
  await journal.request(intent());
  assert.equal((await journal.request(intent())).replayed, true);
  const changed = intent(); changed.receipt.amount = 600;
  await assert.rejects(journal.request(changed), /identity changed/);
});
test('definitive rejection releases a unit while confirmation forbids the same auction', async () => {
  const f = await fixture(), journal = f.create();
  await journal.request(intent());
  await journal.request({ action:'settle', contextKey:intent().contextKey, id:'receipt-1', status:'rejected' });
  await journal.request(intent('next'));
  await journal.request({ action:'settle', contextKey:intent().contextKey, id:'next', status:'confirmed' });
  const reused = intent('another'); reused.receipt.tradeId = 'trade-next';
  reused.receipt.occurrenceId = 'another-unit';
  await assert.rejects(journal.request(reused), /auction already/);
  await assert.rejects(journal.request({ action:'settle', contextKey:intent().contextKey, id:'next', status:'rejected' }), /already settled/);
});
test('failed persistence cannot authorize a bid and a later request can recover', async () => {
  const f = await fixture(), journal = f.create(); f.fail(true);
  await assert.rejects(journal.request(intent()), /Disk full/);
  assert.equal(f.data.has(key), false);
  f.fail(false); assert.equal((await journal.request(intent())).status, 'pending');
});
test('account-scoped receipts cannot be read or settled from a different persona', async () => {
  const f = await fixture(), journal = f.create(); await journal.request(intent());
  assert.deepEqual(await journal.request({action:'list',contextKey:'other'}), []);
  await assert.rejects(journal.request({action:'settle',contextKey:'other',id:'receipt-1',status:'rejected'}), /not found/);
});
test('invalid durable state fails closed rather than releasing an uncertain purchase', async () => {
  const f = await fixture(); f.data.set(key, { schema: 1, receipts: [{ status: 'unknown' }] });
  await assert.rejects(f.create().request(intent()), /invalid/);
});

test('confirmed allocations block a different auction until that logical demand is completed', async () => {
  const f = await fixture(), journal = f.create(); await journal.request(intent());
  await journal.request({action:'settle',contextKey:intent().contextKey,id:'receipt-1',status:'confirmed'});
  await assert.rejects(f.create().request(intent('replacement')), /allocation/);
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['unrelated-plan'],before:Date.now()});
  await assert.rejects(journal.request(intent('replacement')), /allocation/);
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:Date.now()});
  assert.equal((await journal.request(intent('next-cycle'))).status,'pending');
});

test('completing another demand cannot release a pending bid', async () => {
  const f = await fixture(), journal = f.create(); await journal.request(intent());
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:Date.now()});
  await assert.rejects(journal.request(intent('replacement')), /unconfirmed/);
});

test('a delayed completion cannot consume a newer repeat-cycle purchase', async () => {
  const f = await fixture(); let time=100; const journal=f.create({now:()=>time});
  await journal.request(intent());
  await journal.request({action:'settle',contextKey:intent().contextKey,id:'receipt-1',status:'confirmed'});
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:150});
  time=200; await journal.request(intent('new-cycle'));
  await journal.request({action:'settle',contextKey:intent().contextKey,id:'new-cycle',status:'confirmed'});
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:150});
  assert.equal(f.data.get(key).receipts.find(row=>row.id==='new-cycle').status,'confirmed');
  await assert.rejects(journal.request(intent('duplicate-new-cycle')),/allocation/);
});

test('a pending bid remains reserved until definitive confirmation even after its demand completes', async () => {
  const f = await fixture(),journal=f.create(); await journal.request(intent());
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:Date.now()});
  await assert.rejects(journal.request(intent('replacement')), /unconfirmed/);
  await journal.request({action:'settle',contextKey:intent().contextKey,id:'receipt-1',status:'confirmed'});
  assert.equal(f.data.get(key).receipts[0].status,'consumed');
  assert.equal((await journal.request(intent('next-cycle'))).status,'pending');
});

test('terminal history pruning retains every active confirmed allocation', async () => {
  const f = await fixture();
  f.data.set(key,{schema:1,receipts:Array.from({length:210},(_,index)=>({
    ...intent('active-'+index).receipt,contextKey:intent().contextKey,status:'confirmed',createdAt:0,updatedAt:0,
    occurrenceId:'unit-'+index,
  }))});
  const next=intent('new-player',99);next.receipt.occurrenceId='new-unit';
  await f.create().request(next);
  assert.equal(f.data.get(key).receipts.filter(row=>row.status==='confirmed').length,210);
});

const permit = (id='permit-1') => {
  const request=intent(id);request.receipt.permit=true;request.receipt.tradeId=null;request.receipt.amount=2600;return request;
};
test('an unbound permit survives restart and exclusively reserves its occurrence and maximum', async () => {
  const f=await fixture(),journal=f.create();await journal.request(permit());
  const stored=f.data.get(key).receipts[0];assert.equal(stored.tradeId,null);assert.equal(stored.maximum,2600);
  assert.equal((await f.create().request(permit())).replayed,true);
  await assert.rejects(f.create().request(permit('replacement')),/unconfirmed/);
});

test('settlement binds a permitted auction and amount once, while preserving its original ceiling', async () => {
  const f=await fixture(),journal=f.create();await journal.request(permit());
  const settle={action:'settle',contextKey:intent().contextKey,id:'permit-1',status:'pending',purchase:{tradeId:'live-auction',amount:2400,itemId:'owned-1'}};
  await journal.request(settle);
  await assert.rejects(journal.request({...settle,purchase:{tradeId:'changed-auction',amount:2400}}),/changes/);
  await journal.request({...settle,status:'confirmed'});
  const stored=f.data.get(key).receipts[0];assert.equal(stored.amount,2400);assert.equal(stored.maximum,2600);assert.equal(stored.status,'confirmed');
  assert.equal((await journal.request(permit())).replayed,true);
});

test('a permit cannot bind an amount above the frozen maximum or confirm without an auction', async () => {
  const f=await fixture(),journal=f.create();await journal.request(permit());
  const settle={action:'settle',contextKey:intent().contextKey,id:'permit-1',status:'confirmed'};
  await assert.rejects(journal.request(settle),/auction identity/);
  await assert.rejects(journal.request({...settle,purchase:{tradeId:'auction',amount:2700}}),/exceeds/);
  assert.equal(f.data.get(key).receipts[0].status,'pending');
});

test('an unused permit becomes replaceable only after its durable release succeeds', async () => {
  const f=await fixture(),journal=f.create();await journal.request(permit());f.fail(true);
  const release={action:'settle',contextKey:intent().contextKey,id:'permit-1',status:'rejected'};
  await assert.rejects(journal.request(release),/Disk full/);f.fail(false);
  await assert.rejects(journal.request(permit('replacement')),/unconfirmed/);
  await journal.request(release);assert.equal((await journal.request(permit('replacement'))).status,'pending');
});

test('a late permit confirmation after completed demand binds its auction and converges to consumed', async () => {
  const f=await fixture(),journal=f.create();await journal.request(permit());
  await journal.request({action:'complete',contextKey:intent().contextKey,ownerIds:['plan-1'],before:Date.now()});
  await journal.request({action:'settle',contextKey:intent().contextKey,id:'permit-1',status:'confirmed',purchase:{tradeId:'auction',amount:2500}});
  assert.equal(f.data.get(key).receipts[0].status,'consumed');
});
