const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync('page/ea-data-bridge.js', 'utf8');
const context = vm.createContext({ CONCEPT_DISCOVERY_MAX_SEARCHES: 6 });
for (const name of ['readNumeric', 'floorConceptBuyPrice', 'getAuctionBuyNowPrice', 'createConceptDiscoveryPlan']) {
  const start = source.indexOf(`  const ${name} =`), next = /\n  const /g; next.lastIndex = start + 1;
  assert.ok(start >= 0, name);
  vm.runInContext(source.slice(start, next.exec(source)?.index ?? source.length) + `\nthis.${name}=${name};`, context);
}
const page = (prices, time, rawCount = prices.length) => ({
  items: prices.map(buyNowPrice => ({ buyNowPrice })), observedAt: time, rawCount,
});

test('discovery retains one observation instead of combining supplies across time', () => {
  const plan = context.createConceptDiscoveryPlan({ anchor: 1000, quantity: 3 });
  plan.accept(page([900], 1));
  assert.equal(plan.next(), 0);
  plan.accept(page([1100, 1200], 2));
  const result = plan.result();
  assert.equal(result.seen, 2);
  assert.equal(result.basketEstimate, 2300);
  assert.equal(result.lowestSeen, 1100);
  assert.equal(result.observedAt, 2);
  assert.equal(result.completeQuantity, false);
});

test('contradictory later pages do not fabricate a simultaneous basket or a proven floor', () => {
  const plan = context.createConceptDiscoveryPlan({ anchor: 2000, quantity: 2 });
  plan.accept(page([1000, 1100], 1, 21));
  assert.equal(plan.next(), 1100);
  plan.accept(page([], 2));
  assert.equal(plan.next(), 0);
  plan.accept(page([1500], 3));
  const result = plan.result();
  assert.equal(result.observedAt, 1);
  assert.equal(result.unitPrice, 1100);
  assert.equal(result.basketEstimate, 2100);
  assert.equal(result.status, 'observed');
  assert.equal('floor' in result, false);
});

test('price refinement ends after six searches even if each saturated page improves', () => {
  const plan = context.createConceptDiscoveryPlan({ anchor: 10000 });
  for (let i = 0; i < 6; i++) {
    assert.notEqual(plan.next(), null);
    plan.accept(page([9000 - i * 100], i, 21));
  }
  assert.equal(plan.next(), null);
  assert.equal(plan.result().searches, 6);
});

test('an unrestricted empty result reports no observation rather than zero cost', () => {
  const plan = context.createConceptDiscoveryPlan();
  assert.equal(plan.next(), 0);
  plan.accept(page([], 1));
  assert.equal(plan.next(), null);
  assert.equal(plan.result().seen, 0);
  assert.equal(plan.result().unitPrice, undefined);
});

test('authorization floors every market tier without exceeding the typed maximum', () => {
  for (const [typed, expected] of [[199, null], [200,200], [999,950], [1099,1000],
    [10249,10000], [50499,50000], [100999,100000], [15000001,null]]) {
    assert.equal(context.floorConceptBuyPrice(typed), expected);
    if (expected != null) assert.ok(expected <= typed);
  }
});
