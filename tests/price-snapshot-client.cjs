const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const api = () => import(pathToFileURL(resolve('page/futgg-prices.js')));
const turn = () => new Promise(setImmediate);

async function fixture(options = {}) {
  const { createFutggPriceClient } = await api();
  let clock = 1800000000000, revision = 1, failure = null;
  const calls = [], saved = new Map();
  const fetcher = async (url, request) => {
    calls.push({ url, cache: request.cache });
    if (failure?.(url)) return { ok: false, status: 429, headers: new Headers({ 'retry-after': '120' }) };
    const metadata = { _version: 1, 'player-prices-index': 'stable',
      'player-prices-ps5-dyn': `ps-${revision}`, 'player-prices-pc-dyn': `pc-${revision}`,
      _published_at: { 'player-prices-ps5-dyn': clock / 1000 - 120, 'player-prices-pc-dyn': clock / 1000 - 120 } };
    const data = url.endsWith('manifest.json') ? metadata : url.includes('player-prices-index') ?
      { v: 2, id0: 100, d: [5] } : { v: 2, p: [revision * (url.includes('pc-dyn') ? 900 : 200), 0], s: [0, 0] };
    return { ok: true, json: async () => data };
  };
  const storage = { get: async key => saved.get(key), set: async (key, value) => { saved.set(key, structuredClone(value)); } };
  const deps = { fetcher, now: () => clock, storage, ...options };
  return { client: createFutggPriceClient(deps), deps, saved, calls,
    advance(ms = 60001) { clock += ms; }, rotate() { revision++; }, fail(fn) { failure = fn; } };
}

test('real decoder validates identity, amounts and acquisition metadata', async () => {
  const { decodeFutggPrices } = await api();
  const rows = decodeFutggPrices({ v: 2, id0: 100, d: [5, 1, 1], spp: { 107: 4 } },
    { v: 2, p: [200, 0, 800, 0], s: [0, 0, 99, 3] });
  assert.equal(rows.get('100').availability, 'available');
  assert.equal(rows.get('105').availability, 'no-listings');
  assert.equal(rows.get('106').availability, 'unknown');
  assert.equal(rows.get('107').rewardKind, 'season-pass');
  assert.equal(rows.get('100').priceUpdatedAt, null);
  for (const price of [-1, '200', Number.MAX_SAFE_INTEGER + 1, NaN]) assert.throws(() => decodeFutggPrices(
    { v: 2, id0: 100, d: [] }, { v: 2, p: [price], s: [0] }), /value/);
  assert.throws(() => decodeFutggPrices({ v: 2, id0: Number.MAX_SAFE_INTEGER, d: [1] },
    { v: 2, p: [1, 2], s: [0, 0] }), /delta/);
});

test('cold demands coalesce; warm ID lookups and empty requests stay local', async () => {
  const f = await fixture();
  await f.client.readPrices([], 'console');
  assert.equal(f.calls.length, 0);
  const results = await Promise.all(Array.from({ length: 20 }, () => f.client.readPrices(['100'], 'console')));
  assert.equal(f.calls.length, 3);
  assert.equal(results[0].prices['100'].solverMarketCost, 200);
  assert.equal((await f.client.readPrices(['100'], 'pc')).prices['100'].price, 900);
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls[0].cache, 'no-cache');
  assert.ok(f.calls.slice(1).every(c => c.cache === 'default'));
  await f.client.readPrices(['100'], 'console');
  assert.equal(f.calls.length, 4);
});

test('read serves last-good promptly; refresh advances only a matching validated pair', async () => {
  const f = await fixture();
  const first = await f.client.readPrices(['100'], 'console');
  f.advance(); f.rotate(); f.fail(url => url.includes('ps-2'));
  const stale = await f.client.readPrices(['100'], 'console');
  assert.equal(stale.prices['100'].price, 200);
  assert.equal(stale.prices['100'].solverMarketCost, null);
  assert.equal(f.calls.length, 3);
  const failed = await f.client.readPrices(['100'], 'console', { operation: 'refresh' });
  assert.equal(failed.manifestCheckedAt, first.manifestCheckedAt, 'Newer manifest cannot validate the old pair');
  assert.equal(failed.prices['100'].snapshotGeneration, first.snapshotGeneration);
  assert.equal(failed.prices['100'].price, 200);
  assert.equal(failed.errorCount, 1);
  const count = f.calls.length;
  await f.client.readPrices(['105'], 'console', { operation: 'refresh' });
  assert.equal(f.calls.length, count, 'A different ID cannot bypass provider cooldown');
  f.advance(120001); f.fail(null);
  const recovered = await f.client.readPrices(['100'], 'console', { operation: 'refresh' });
  assert.equal(recovered.prices['100'].price, 400);
  assert.equal(recovered.errorCount, 0);
});

test('worker restart restores a complete validated snapshot without cold downloads', async () => {
  const f = await fixture();
  const first = await f.client.readPrices(['100'], 'console'); await turn();
  const { createFutggPriceClient } = await api();
  const restarted = createFutggPriceClient({ ...f.deps, fetcher: async () => { throw new Error('offline'); } });
  const restored = await restarted.readPrices(['100'], 'console');
  assert.equal(restored.prices['100'].price, first.prices['100'].price);
  assert.equal(restored.snapshotGeneration, first.snapshotGeneration);
  assert.equal(restored.persistence, 'saved');
});

test('storage failure preserves usable in-memory prices', async () => {
  const f = await fixture({ storage: { get: async () => { throw Error('storage'); }, set: async () => { throw Error('quota'); } } });
  await f.client.readPrices(['100'], 'console'); await turn();
  const result = await f.client.readPrices(['100'], 'console');
  assert.equal(result.prices['100'].solverMarketCost, 200);
  assert.equal(result.persistence, 'failed');
});

test('missing publication time never becomes an eligible price on download or revalidation', async () => {
  const { createFutggPriceClient } = await api();
  const client = createFutggPriceClient({ fetcher: async url => ({ ok: true, json: async () =>
    url.endsWith('manifest.json') ? { _version: 1, 'player-prices-index': 'i', 'player-prices-ps5-dyn': 'p' } :
    url.includes('-index') ? { v: 2, id0: 100, d: [] } : { v: 2, p: [500], s: [0] } }) });
  const quote = (await client.readPrices(['100'], 'console')).prices['100'];
  assert.equal(quote.price, 500);
  assert.equal(quote.snapshotPublishedAt, null);
  assert.equal(quote.solverMarketCost, null);
  assert.equal(quote.eligibilityReason, 'publication-unknown');
});

test('a stalled response body is bounded and a late body cannot publish', async () => {
  const { createFutggPriceClient } = await api();
  let complete;
  const client = createFutggPriceClient({ budgetMs: 15, fetcher: async () => ({ ok: true,
    json: () => new Promise(resolve => { complete = resolve; }) }) });
  const result = await client.readPrices(['100'], 'console');
  assert.equal(result.errorCount, 1);
  assert.equal(result.prices['100'].price, null);
  complete({ _version: 1, 'player-prices-index': 'i', 'player-prices-ps5-dyn': 'p' });
  await turn();
  assert.equal((await client.readPrices(['100'], 'console')).snapshotGeneration, null);
});

test('ordered persistence cannot finish an older generation over a newer one', async () => {
  const writes = [], resolvers = [];
  const f = await fixture({ storage: { get: async () => null,
    set: (key, value) => new Promise(resolve => { writes.push(value); resolvers.push(resolve); }) } });
  await f.client.readPrices(['100'], 'console');
  f.advance(); f.rotate();
  await f.client.readPrices(['100'], 'console', { operation: 'refresh' });
  assert.equal(writes.length, 1, 'The earlier storage write retains its ordering lock');
  resolvers[0](); await turn();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].blob.p[0], 400);
  resolvers[1](); await turn();
});
