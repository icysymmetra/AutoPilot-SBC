import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { bridge } from './solver-contract-support.mjs';
import { planCostBreakdown } from '../solver/cost-policy.js';

// Dependencies of ensureRawInventorySource beyond the ones each test controls.
const rawSeam = (overrides = {}) => ({
  inventoryFreshness: { clubCompleteContext: null, completeContext: {}, uncertain: new Set(), generation: {}, taint: {} },
  nonClubPiles: () => new Set(),
  getPriceActionContext: () => ({ key: 'user', epoch: 1 }),
  isPriceActionContextCurrent: () => true,
  markEaItemPilesDirty() {}, log() {},
  ...overrides,
});

test('no-rating retry decision preserves owned conservation, protection, explicit override and unpriced exploration', () => {
  const source = fs.readFileSync('solver/solver.js', 'utf8');
  const start = source.indexOf('  const solvedPlayerById =');
  const end = source.indexOf('  const withFinalScopeAnalysis =', start);
  assert.ok(start > 0 && end > start);
  const decide = ({ concept = true, price = 700, protection = false, override, lowRating = false } = {}) => {
    const player = { id: 'p', rating: 90, isConcept: concept, solverMarketCost: price };
    return vm.runInNewContext(source.slice(start, end) + '\nshouldKeepSearchingSolved({stats:{solved:true},solutions:[["p"]]})', {
      Map, Date, normalizedPlayers: [player], squadSize: 1,
      baseContext: { filters: { preserveValuableCards: protection }, optimize: { disableNoRatingConservationRetries: override } },
      noRatingConservation: { enabled: !lowRating }, lowRatingConservation: { enabled: lowRating },
      isConceptPlayer: p => !!p.isConcept,
      squadPlanCost: ps => { const b = planCostBreakdown(ps); return b.complete ? b.objective : null; },
      isNoRatingSolvedResultWasteful: () => true, isLowRatingSolvedResultWasteful: () => true,
      activeDeadlineAt: Date.now() + 10000,
    });
  };
  assert.equal(decide(), false);
  assert.equal(decide({ concept: false }), true);
  assert.equal(decide({ protection: true }), true);
  assert.equal(decide({ override: false }), true);
  assert.equal(decide({ price: null }), true);
  assert.equal(decide({ lowRating: true }), true);
});

test('warm snapshot rebuilds a different filter key without a raw refetch and joins the in-flight key', async () => {
  const cache = new Map(), pending = new Map(), calls = [];
  let finish;
  const api = bridge(['playersSnapshotCacheState', 'ensurePlayersSnapshot'], {
    ensureOwnedInventoryContext() {},
    PLAYERS_FETCH_TTL_MS: 60000, playersFetchCacheByKey: cache, playersFetchInFlightByKey: pending,
    getPlayersFetchKey: options => options.key,
    fetchPlayersSnapshot: (options, config) => {
      calls.push({ options, config }); return new Promise(resolve => { finish = resolve; });
    },
  });
  const first = api.ensurePlayersSnapshot({ key: 'occupied-pitch' }, { force: true, forceRaw: false, joinInFlight: true });
  const second = api.ensurePlayersSnapshot({ key: 'occupied-pitch' }, { force: true, forceRaw: false, joinInFlight: true });
  assert.equal(calls.length, 1); assert.equal(calls[0].config.forceRaw, false);
  finish({ players: [1] }); assert.deepEqual(await first, await second);
  const forced = api.ensurePlayersSnapshot({ key: 'occupied-pitch' }, { force: true });
  assert.equal(calls.length, 2); assert.equal(calls[1].config.forceRaw, true);
  finish({ players: [2] }); await forced;
});

test('raw in-flight preparation is joined across filter keys and stale sources still refresh', async () => {
  let clock = 100000, resolve, requests = 0;
  const api = bridge(['playersSnapshotCacheState', 'ensureRawInventorySource'], {
    ...rawSeam(),
    ensureOwnedInventoryContext() {},
    PLAYERS_FETCH_TTL_MS: 60000, Date: { now: () => clock },
    rawInventoryCache: { club: null }, rawInventoryInFlight: { club: null },
    getClubItems: () => { requests++; return new Promise(r => { resolve = r; }); },
  });
  const prepared = api.ensureRawInventorySource('club');
  const click = api.ensureRawInventorySource('club', { force: false, ttlMs: 15000 });
  assert.equal(requests, 1); resolve([1]); await Promise.all([prepared, click]);
  clock += 14000; await api.ensureRawInventorySource('club', { force: false, ttlMs: 15000 }); assert.equal(requests, 1);
  clock += 1001;
  const stale = api.ensureRawInventorySource('club', { force: false, ttlMs: 15000 });
  assert.equal(requests, 2); resolve([2]); await stale;
  const postApply = api.ensureRawInventorySource('club', { force: true, ttlMs: 15000 });
  assert.equal(requests, 3); resolve([3]); await postApply;
});

test('payload snapshot options reuse fresh raw data across keys while stale and post-apply refreshes stay forced', async () => {
  const source = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
  const start = source.indexOf('    getSolverPayload: async (options = {}, setIds = []) => {');
  const end = source.indexOf('      const requiredDuplicates =', start);
  assert.ok(start > 0 && end > start);
  const body = source.slice(start, end).replace('    getSolverPayload: async', 'this.getSolverPayload = async') + '\n};';
  for (const scenario of ['fresh-key', 'fresh-raw', 'in-flight', 'stale', 'post-apply']) {
    let request;
    const sentinel = new Error('stop after snapshot options');
    const context = vm.createContext({ Array, Math, Boolean,
      currentChallenge: { id: 1 }, getChallengeSquadDefinitionIds: () => new Set([9]),
      readNumeric: value => typeof value === 'number' ? value : null, log() {},
      getPlayersSnapshotStatus: () => ({ cachedAgeMs: scenario === 'fresh-key' ? 1000 : null,
        rawCachedAgeMs: ['fresh-raw', 'fresh-key'].includes(scenario) ? 1000 : 20000, rawInFlight: scenario === 'in-flight' }),
      ensurePlayersSnapshot: async (options, config) => { request = { options, config }; throw sentinel; },
    });
    vm.runInContext(body, context);
    await assert.rejects(context.getSolverPayload({ preferWarmSnapshot: scenario !== 'post-apply', forcePlayersFetch: true }), error => error === sentinel);
    assert.equal(request.options.allowedActiveSquadDefIds[0], 9);
    assert.equal(request.config.force, scenario !== 'fresh-key');
    assert.equal(request.config.forceRaw, scenario === 'post-apply');
    assert.equal(request.config.joinInFlight, scenario !== 'post-apply');
    if (scenario !== 'post-apply') assert.equal(request.config.ttlMs, 15000);
  }
});

test('a fetch completing after invalidation cannot repopulate caches or remove the newer in-flight fetch', async () => {
  for (const raw of [true, false]) {
    const resolvers = [];
    const api = bridge(['playersSnapshotCacheState', 'playersFetchInFlightByKey', 'playersFetchCacheByKey', 'rawInventoryCache', 'rawInventoryInFlight',
      'clearRawInventoryCache', 'ensureRawInventorySource', 'ensurePlayersSnapshot', 'clearPlayersSnapshotCache'], {
      ...rawSeam(),
      PLAYERS_FETCH_TTL_MS: 60000, playersFetchCacheRevision: 0,
      ensureOwnedInventoryContext() {},
      getPlayersFetchKey: () => 'same-key', invalidateActiveSquadCache() {},
      getClubItems: () => new Promise(resolve => resolvers.push(resolve)),
      fetchPlayersSnapshot: () => new Promise(resolve => resolvers.push(resolve)),
    });
    const fetch = () => raw ? api.ensureRawInventorySource('club') : api.ensurePlayersSnapshot();
    const before = fetch();
    api.clearPlayersSnapshotCache({ bumpRevision: true });
    const after = fetch();
    resolvers[0]([1]);
    await assert.rejects(before, /inventory changed/i);
    assert.equal(raw ? api.rawInventoryCache.club : api.playersFetchCacheByKey.get('same-key'), raw ? null : undefined);
    assert.ok(raw ? api.rawInventoryInFlight.club : api.playersFetchInFlightByKey.get('same-key'));
    resolvers[1]([2]); await after;
    const cached = raw ? api.rawInventoryCache.club : api.playersFetchCacheByKey.get('same-key');
    assert.deepEqual(cached.data, [2]);
  }
});

test('public preparation is gated, single-flight, context-safe and never calls EA', async () => {
  let epoch = 1, calls = 0, release, enabled = true;
  const api = bridge(['conceptPreparationState', 'prepareConceptCatalogue'], {
    autoFetchEnabled: true, currentChallenge: { id: 158 },
    setTimeout: callback => callback(),
    getPricePlatform: () => 'console', getPriceActionContext: () => ({ key: 'console', epoch }),
    isPriceActionContextCurrent: ctx => ctx.epoch === epoch,
    getSolverSettingsForChallenge: async () => ({ allowConceptPlayers: enabled }),
    callFutggPlayersBridge: input => {
      assert.equal(input.limit, 11); assert.equal(input.operation, 'catalogue');
      assert.equal(input.ownedDefinitionIds, undefined); calls++; return new Promise(r => { release = r; });
    },
    services: { Item: { searchConceptItems() { throw Error('Preparation must never crawl native metadata'); } } },
  });
  const first = api.prepareConceptCatalogue(158), second = api.prepareConceptCatalogue(158);
  await new Promise(setImmediate); assert.equal(calls, 1);
  epoch++; release({ rows: [{}] }); await Promise.all([first, second]);
  assert.equal(api.conceptPreparationState.status, 'invalidated');
  enabled = false; await api.prepareConceptCatalogue(158); assert.equal(calls, 1);
  assert.equal(api.conceptPreparationState.status, 'skipped');
});

function inventoryHarness() {
  let now = 100000, persona = 1;
  const requests = { club: 0, storage: 0 };
  const api = bridge(['playersFetchInFlightByKey', 'playersFetchCacheByKey', 'playersSnapshotCacheState',
    'rawInventoryCache', 'rawInventoryInFlight', 'clearRawInventoryCache', 'ensureRawInventorySource',
    'ensureRawInventorySnapshot', 'ensurePlayersSnapshot', 'clearPlayersSnapshotCache', 'ensureOwnedInventoryContext'], {
    ...rawSeam({ isPriceActionContextCurrent: context => context.epoch === persona }),
    Date: { now: () => now }, PLAYERS_FETCH_TTL_MS: 60000, playersFetchCacheRevision: 0,
    getPlayersFetchKey: options => options.key, invalidateActiveSquadCache() {},
    getPriceActionContext: () => ({ key: `user:${persona}`, epoch: persona }),
    buildDuplicateDefIdSet: () => new Set(),
    getClubItems: async () => { requests.club++; return [persona]; },
    getStorageItems: async () => { requests.storage++; return []; },
  });
  api.fetchPlayersSnapshot = (options, config) => api.ensureRawInventorySnapshot({ force: config.forceRaw, ttlMs: config.ttlMs });
  return { api, requests, advance: ms => { now += ms; }, changePersona: () => { persona++; } };
}

test('SBC navigation retains fresh inventory; stale piles refresh independently and mutations/persona changes discard it', async () => {
  const f = inventoryHarness(), config = { force: true, forceRaw: false, ttlMs: 15000 };
  await f.api.ensurePlayersSnapshot({ key: 'challenge-a' }, config);
  assert.deepEqual(f.requests, { club: 1, storage: 1 });
  f.api.clearPlayersSnapshotCache({ preserveRaw: true, bumpRevision: true });
  await f.api.ensurePlayersSnapshot({ key: 'challenge-b' }, config);
  assert.deepEqual(f.requests, { club: 1, storage: 1 }, 'Navigation must not crawl unchanged piles');
  f.api.rawInventoryCache.storage.at -= 15001;
  await f.api.ensurePlayersSnapshot({ key: 'challenge-c' }, config);
  assert.deepEqual(f.requests, { club: 1, storage: 2 }, 'One stale pile must not force another club crawl');
  f.advance(15001);
  await f.api.ensurePlayersSnapshot({ key: 'challenge-d' }, config);
  assert.deepEqual(f.requests, { club: 2, storage: 3 });
  f.api.clearPlayersSnapshotCache({ bumpRevision: true });
  await f.api.ensurePlayersSnapshot({ key: 'challenge-d' }, config);
  assert.deepEqual(f.requests, { club: 3, storage: 4 }, 'A mutation invalidates all piles even inside the TTL');
  f.changePersona();
  const next = await f.api.ensurePlayersSnapshot({ key: 'challenge-d' });
  assert.deepEqual(f.requests, { club: 4, storage: 5 });
  assert.deepEqual(next.clubItems, [2], 'The same filter key cannot reuse another persona inventory');
});

test('navigation during a raw fetch joins it while rejecting the old challenge-specific snapshot', async () => {
  const f = inventoryHarness(); let complete;
  f.api.getClubItems = () => { f.requests.club++; return new Promise(resolve => { complete = resolve; }); };
  const before = f.api.ensurePlayersSnapshot({ key: 'challenge-a' });
  f.api.clearPlayersSnapshotCache({ preserveRaw: true, bumpRevision: true });
  const after = f.api.ensurePlayersSnapshot({ key: 'challenge-b' });
  complete([7]);
  await assert.rejects(before, /inventory changed/i);
  const next = await after;
  assert.deepEqual(f.requests, { club: 1, storage: 1 });
  assert.deepEqual(next.clubItems, [7]);
});
