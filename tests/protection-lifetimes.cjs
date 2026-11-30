// Active-squad protection cache and bounded read lifetimes (audit W1, W3, W4).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync('page/ea-data-bridge.js', 'utf8');
const slice = name => {
  const start = source.indexOf(`  const ${name} =`);
  assert.ok(start >= 0, `Missing production function ${name}`);
  const next = /\n  const /g; next.lastIndex = start + 1;
  return source.slice(start, next.exec(source)?.index ?? source.length);
};
function load(names, globals = {}, prelude = '') {
  const context = vm.createContext({ Map, Set, Date, Promise, setTimeout, clearTimeout, ...globals });
  vm.runInContext(prelude, context);
  for (const name of names) vm.runInContext(`${slice(name)}\nthis.${name}=${name};`, context);
  return context;
}
const cachePrelude = `const ACTIVE_SQUAD_TTL_MS = 60000; let activeSquadDefIdsCache = null;
  let activeSquadDefIdsInFlight = null; let activeSquadGeneration = 0;`;
const deferredObservable = () => {
  let emit = null;
  return { observable: { observe(owner, callback) { emit = payload => callback({ unobserve() {} }, payload); }, unobserve() {} },
    emit: payload => emit(payload) };
};
function activeSquadHarness() {
  const pending = [];
  const context = load(['observableReadToPromise', 'getActiveSquadPlayerIds', 'invalidateActiveSquadCache'], {
    unwrapObservablePayload: ({ data }) => data,
    UTBucketedItemSearchViewModel: class { requestActiveSquadDefIds() { const d = deferredObservable(); pending.push(d); return d.observable; } },
  }, cachePrelude + ' const OBSERVABLE_READ_TIMEOUT_MS = 30000;');
  return { context, pending };
}

test('a failed active-squad response is not cached as an empty protection list', async () => {
  const { context, pending } = activeSquadHarness();
  const first = context.getActiveSquadPlayerIds();
  pending[0].emit({ data: { defIds: [] }, success: false, status: 503 });
  await assert.rejects(first, error => error.code === 'ACTIVE_SQUAD_UNAVAILABLE');
  const second = context.getActiveSquadPlayerIds();
  assert.equal(pending.length, 2, 'a new request is made after a failure');
  pending[1].emit({ data: { defIds: [7, 8] }, success: true });
  assert.deepEqual(Array.from(await second), [7, 8]);
});

test('an outstanding lookup cannot republish or be joined after invalidation', async () => {
  const { context, pending } = activeSquadHarness();
  const stale = context.getActiveSquadPlayerIds();
  context.invalidateActiveSquadCache();
  const fresh = context.getActiveSquadPlayerIds();
  assert.equal(pending.length, 2, 'the post-invalidation demand starts its own request');
  pending[0].emit({ data: { defIds: [1] }, success: true });
  pending[1].emit({ data: { defIds: [2] }, success: true });
  assert.deepEqual(Array.from(await stale), [1]);
  assert.deepEqual(Array.from(await fresh), [2]);
  assert.deepEqual(Array.from(await context.getActiveSquadPlayerIds()), [2], 'cache holds the fresh result');
  assert.equal(pending.length, 2);
});

test('a non-emitting read settles as a timeout and ignores late emissions', async () => {
  const context = load(['observableReadToPromise'], { unwrapObservablePayload: ({ data }) => data },
    'const OBSERVABLE_READ_TIMEOUT_MS = 30000;');
  const deferred = deferredObservable();
  const started = Date.now();
  const result = await context.observableReadToPromise(deferred.observable, 1000);
  assert.equal(result.success, false);
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 5000);
  deferred.emit({ data: { items: [1] }, success: true });
});
