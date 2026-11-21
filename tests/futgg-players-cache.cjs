// Shared FUT.GG player-search cache: identical searches reuse one response,
// concurrent ones share a request, incomplete responses are never kept, and
// callers cannot mutate the cached copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
const start = source.indexOf('  const FUTGG_PLAYERS_CACHE_MS =');
const end = source.indexOf('  const callPurchaseReceiptBridge =', start);
assert.ok(start > 0 && end > start, 'cache block not found');

const makeCache = (respond, { platform = 'pc' } = {}) => {
  const calls = [];
  const state = { platform, now: 1_000_000 };
  const context = vm.createContext({
    structuredClone,
    Map,
    Date: { now: () => state.now },
    getPricePlatform: () => state.platform,
    readNumeric: (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value)),
    callFutggPlayersBridge: async (request) => {
      calls.push(request);
      return respond(request, calls.length);
    },
  });
  vm.runInContext(`${source.slice(start, end)}\nthis.request = requestFutggPlayersCached;`, context);
  return { request: context.request, calls, state };
};
const search = (filters = { league: 13 }) => ({ rarityIds: [3], pages: 5, priceGte: 200, sorts: 'current_price', filters });

test('identical searches within the window reuse one request', async () => {
  const cache = makeCache(() => ({ rows: [{ id: 1 }], errorCount: 0 }));
  const first = await cache.request(search());
  const second = await cache.request(search({ league: 13 }));
  assert.equal(cache.calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(second)), JSON.parse(JSON.stringify(first)));
});

test('filter order and null filters do not split the cache; other inputs do', async () => {
  const cache = makeCache(() => ({ rows: [], errorCount: 0 }));
  await cache.request(search({ league: 13, nation: 14 }));
  await cache.request(search({ nation: 14, league: 13, club: null }));
  assert.equal(cache.calls.length, 1);
  await cache.request({ ...search({ league: 13, nation: 14 }), pages: 1 });
  await cache.request({ ...search({ league: 13, nation: 14 }), rarityIds: [11] });
  await cache.request(search({ league: 13, nation: 18 }));
  cache.state.platform = 'console';
  await cache.request(search({ league: 13, nation: 14 }));
  assert.equal(cache.calls.length, 5);
});

test('responses with errors are not cached', async () => {
  const cache = makeCache((_, n) => (n === 1 ? { rows: [{ id: 1 }], errorCount: 1 } : { rows: [{ id: 2 }], errorCount: 0 }));
  const first = await cache.request(search());
  assert.equal(first.errorCount, 1);
  const second = await cache.request(search());
  const third = await cache.request(search());
  assert.equal(second.rows[0].id, 2);
  assert.equal(third.rows[0].id, 2);
  assert.equal(cache.calls.length, 2);
});

test('a rejected request is not cached and the next call retries', async () => {
  const cache = makeCache((_, n) => { if (n === 1) throw new Error('offline'); return { rows: [], errorCount: 0 }; });
  await assert.rejects(cache.request(search()), /offline/);
  await cache.request(search());
  assert.equal(cache.calls.length, 2);
});

test('entries expire after five minutes', async () => {
  const cache = makeCache(() => ({ rows: [], errorCount: 0 }));
  await cache.request(search());
  cache.state.now += 5 * 60 * 1000 - 1;
  await cache.request(search());
  assert.equal(cache.calls.length, 1);
  cache.state.now += 1;
  await cache.request(search());
  assert.equal(cache.calls.length, 2);
});

test('concurrent identical searches share one request', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = makeCache(async () => { await gate; return { rows: [{ id: 7 }], errorCount: 0 }; });
  const pending = [cache.request(search()), cache.request(search()), cache.request(search())];
  release();
  const results = await Promise.all(pending);
  assert.equal(cache.calls.length, 1);
  assert.deepEqual(results.map((result) => result.rows[0].id), [7, 7, 7]);
});

test('callers get their own copy', async () => {
  const cache = makeCache(() => ({ rows: [{ id: 1, price: 500 }], errorCount: 0 }));
  const first = await cache.request(search());
  first.rows[0].price = 0;
  first.rows.push({ id: 2 });
  const second = await cache.request(search());
  assert.equal(second.rows.length, 1);
  assert.equal(second.rows[0].price, 500);
});
