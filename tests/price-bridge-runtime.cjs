const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync('page/ea-data-bridge.js', 'utf8');

function load(names, globals) {
  const context = vm.createContext({ Map, Set, Date, setTimeout, clearTimeout, ...globals });
  for (const name of names) {
    const start = source.indexOf(`  const ${name} =`);
    assert.ok(start >= 0, name);
    const next = /\n  const /g; next.lastIndex = start + 1;
    vm.runInContext(source.slice(start, next.exec(source)?.index ?? source.length) + `\nthis.${name}=${name};`, context);
  }
  return context;
}
function page(extra = {}) {
  const persona = { id: 'console-a', isPC: false };
  const context = load(['readNumeric', 'normalizePriceIdList', 'getPricePlatform', 'readUtasSessionFingerprint', 'getPriceActionContext',
    'isPriceActionContextCurrent', 'readCachedPlayerPrice', 'isPlayerPriceLoading',
    'getEffectivePlayerPriceMeta', 'attachPricesToPreviewRows', 'summarizePreviewRowPrices',
    'requestPlayerPricesForIds', 'fetchPricesForPreviewRows'], {
    services: { User: { getUser: () => ({ id: 'account', getSelectedPersona: () => persona }) } },
    playerPriceCache: new Map(), playerPriceInFlightPromises: new Map(),
    priceActionPersona: null, priceActionKey: null, priceActionEpoch: 0, priceActionSession: null,
    PRICE_BRIDGE_BATCH_SIZE: 1000, PRICE_BRIDGE_TIMEOUT_MS: 25000,
    registerPriceSurface() {}, ...extra,
  });
  return { context, persona };
}
const quote = (id, price = 200, platform = 'console') => ({ eaId: String(id), provider: 'futgg',
  gameYear: 27, platform, price, availability: 'available', solverMarketCost: price,
  eligibleUntil: Date.now() + 60000, nextRevalidateAt: Date.now() + 60000, snapshotGeneration: 'g1' });
function background(factory, fetcher = async () => { throw Error('unexpected fetch'); }) {
  const text = readFileSync('background.js', 'utf8').replace(/^import[\s\S]*?from\s+["'][^"']+["'];/gm, '');
  const context = vm.createContext({ console: { log() {} }, self: { addEventListener() {} },
    chrome: { runtime: { onMessage: { addListener() {} }, onConnect: { addListener() {} } } },
    createFutggPriceClient: factory, createConceptPurchaseJournal: () => ({ request: async () => [] }),
    fetch: fetcher, URL, AbortController, setTimeout, clearTimeout });
  vm.runInContext(text + '\nthis.handlePriceRequest=handlePriceRequest;this.fetchFutPlayersPage=fetchFutPlayersPage;', context);
  return context;
}

test('background serves ID subsets directly through the sole owner and requires an explicit market', async () => {
  const calls = [];
  const context = background(() => ({ readPrices: async (ids, platform, options) => {
    calls.push({ ids, platform, options });
    return { prices: Object.fromEntries(ids.map(id => [id, quote(id, 200, platform)])) };
  } }));
  const send = payload => new Promise(resolve => context.handlePriceRequest({ payload }, resolve));
  assert.equal((await send({ ids: ['100'] })).ok, false);
  const result = await send({ ids: Array.from({ length: 1000 }, (_, i) => String(i + 1)), platform: 'pc', operation: 'refresh' });
  assert.equal(Object.keys(result.data.prices).length, 1000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.operation, 'refresh');
});

test('catalog identity remains usable when the quote provider is unavailable', async () => {
  const context = background(() => ({ readPrices: () => { throw Error('quote outage'); } }), async () =>
    ({ ok: true, json: async () => ({ data: [{ eaId: 100, game: 27, overall: 80 }] }) }));
  const result = await context.fetchFutPlayersPage({ page: 1, priceGte: 200, sorts: 'current_price' });
  assert.equal(result.data[0].eaId, 100);
});

test('page batches a large demand and retains full solve output beyond the UI cache bound', async () => {
  const calls = [];
  const { context } = page({ callPriceBridge: async (ids, timeout, options) => {
    calls.push({ count: ids.length, ...options });
    return { prices: Object.fromEntries(ids.map(id => [id, quote(id)])) };
  } });
  const result = await context.requestPlayerPricesForIds(Array.from({ length: 2500 }, (_, i) => String(i + 1)));
  assert.deepEqual(calls.map(call => call.count), [1000, 1000, 500]);
  assert.equal(context.playerPriceCache.size, 2000);
  assert.equal(Object.keys(result.prices).length, 2500);
  await context.requestPlayerPricesForIds(['2500']);
  assert.equal(calls.length, 3, 'Warm render projections cause no request');
});

test('stale rows receive read then terminal refresh, repainting intermediate and final values', async () => {
  const operations = [], repaints = [];
  const { context } = page({ callPriceBridge: async (ids, timeout, options) => {
    operations.push(options.operation);
    const fresh = options.operation === 'refresh';
    return { refreshNeeded: !fresh, prices: { 100: { ...quote(100, fresh ? 400 : 200),
      refreshNeeded: !fresh, nextRevalidateAt: fresh ? Date.now() + 60000 : 0 } } };
  } });
  const rows = [{ definitionId: 100, priceMeta: { price: 99999, cachedAt: Date.now() } }];
  const result = await context.fetchPricesForPreviewRows(rows, {
    onLoading: list => repaints.push(list[0].priceMeta.price),
  });
  assert.deepEqual(operations, ['read', 'refresh']);
  assert.equal(repaints[0], 200);
  assert.equal(repaints.at(-1), 400);
  assert.equal(result.total, 400);
});

test('persona changes retain shared quotes but discard old UI callbacks and never cross markets', async () => {
  let finish, updates = 0;
  const { context, persona } = page({ callPriceBridge: () => new Promise(resolve => { finish = resolve; }) });
  const pending = context.requestPlayerPricesForIds(['100'], { onDone() { updates++; }, onUpdate() { updates++; } });
  persona.isPC = true;
  finish({ prices: { 100: quote(100, 200, 'console') } });
  await pending;
  assert.equal(updates, 0);
  assert.equal(context.readCachedPlayerPrice('100'), null);
  persona.isPC = false;
  assert.equal(context.readCachedPlayerPrice('100').price, 200);
});

test('a page request failure preserves last-known reference while invalidating its cost', async () => {
  const { context } = page({ callPriceBridge: async () => { throw Error('offline'); } });
  context.playerPriceCache.set('futgg:27:console:100', { ...quote(100), nextRevalidateAt: 0 });
  await context.requestPlayerPricesForIds(['100']);
  assert.equal(context.readCachedPlayerPrice('100').price, 200);
  assert.equal(context.readCachedPlayerPrice('100').solverMarketCost, null);
  assert.equal(context.readCachedPlayerPrice('100').refreshStatus, 'failed');
});

test('totals preserve duplicate quantities and expose missing/stale coverage', () => {
  const { context } = page();
  context.playerPriceCache.set('futgg:27:console:100', quote(100));
  context.playerPriceCache.set('futgg:27:console:105', { ...quote(105, 900), eligibleUntil: 0 });
  const result = context.summarizePreviewRowPrices([{ definitionId: 100 }, { definitionId: 100 },
    { definitionId: 105 }, { definitionId: 106 }]);
  assert.equal(result.total, 1300);
  assert.equal(result.priced, 3);
  assert.equal(result.missing, 1);
  assert.equal(result.stale, 1);
  assert.equal(result.complete, false);
});
