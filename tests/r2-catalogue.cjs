const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const api = name => import(pathToFileURL(path.resolve('page/' + name + '.js')));
const fixture = name => JSON.parse(fs.readFileSync('tests/fixtures/solver-contract/r2/' + name + '.json'));
const turn = () => new Promise(setImmediate);

function transport({ budgetMs = 100 } = {}) {
  let clock = 1800000000000, revision = 1, fail = null, stall = null;
  const calls = [], saved = new Map();
  const pool = { v: 1, n: 3, id0: 100, idn: 110, o: [80, 85, 90], r: [0, 0, 3],
    pos: [25, 14, 5], nat: [1, 2, 3], lg: [13, 13, 53], cl: [1, 2, 3] };
  const fetcher = async (url, request) => {
    calls.push(url);
    if (stall?.(url)) return { ok: true, text: () => new Promise(() => {}) };
    if (fail?.(url)) return { ok: false, status: 429, headers: new Headers({ 'retry-after': '120' }) };
    const metadata = { _version: 1, 'player-prices-index': 'index-' + revision, 'streamlined-pool': 'pool-' + revision,
      'player-prices-ps5-dyn': 'ps-' + revision, 'player-prices-pc-dyn': 'pc-' + revision,
      _published_at: { 'player-prices-ps5-dyn': clock / 1000 - 20, 'player-prices-pc-dyn': clock / 1000 - 20 } };
    const data = url.endsWith('manifest.json') ? metadata : url.includes('player-prices-index') ? { v: 2, id0: 100, d: [5, 5] } :
      url.includes('streamlined-pool') ? pool : { v: 2, p: [url.includes('pc-dyn') ? 900 : 200, 1000 * revision, 5000], s: [0, 0, 1] };
    return { ok: true, json: async () => structuredClone(data) };
  };
  const deps = { fetcher, budgetMs, now: () => clock,
    storage: { get: async key => saved.get(key), set: async (key, value) => saved.set(key, structuredClone(value)) } };
  return { calls, saved, deps, pool, advance: () => { clock += 60001; }, rotate: () => { revision++; },
    fail: fn => { fail = fn; }, stall: fn => { stall = fn; } };
}

test('R2 catalogue decoder joins the real frozen index without inventing native flags or alternate positions', async () => {
  const { decodeFutggCatalogue } = await api('futgg-catalogue');
  const rows = decodeFutggCatalogue(fixture('player-prices-index'), fixture('streamlined-pool'));
  assert.equal(rows.length, 21268); assert.equal(rows[0].definitionId, 27); assert.equal(rows.at(-1).definitionId, 151236028);
  assert.ok(rows.every(p => p.needsNativeMetadata && !('rarityId' in p) && !('assetId' in p) && !('alternativePositionIds' in p)));
  const index = fixture('player-prices-index'), pool = fixture('streamlined-pool');
  for (const broken of [{ ...pool, v: 9 }, { ...pool, nat: [] }, { ...pool, idn: 2 }, { ...pool, o: ['85', ...pool.o.slice(1)] }])
    assert.throws(() => decodeFutggCatalogue(index, broken));
});

test('catalogue queries coalesce immutable blobs, reuse warm data and separate markets', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const f = transport(), client = createFutggPriceClient(f.deps);
  const results = await Promise.all(Array.from({ length: 8 }, () => client.queryCatalogue({ platform: 'console' })));
  assert.equal(f.calls.length, 4);
  assert.deepEqual(results[0].rows.map(p => p.definitionId), [100, 105], 'Reward-only card is excluded');
  assert.equal(results[0].rows[0].priceMeta.platform, 'console');
  assert.equal(results[0].rows[0].rarityId, undefined);
  await client.queryCatalogue({ platform: 'console' }); assert.equal(f.calls.length, 4);
  const pc = await client.queryCatalogue({ platform: 'pc' }); assert.equal(f.calls.length, 5);
  assert.equal(pc.rows.find(p => p.definitionId === 100).solverMarketCost, 900);
  await turn(); const restarted = createFutggPriceClient(f.deps);
  const restored = await restarted.queryCatalogue({ platform: 'console' });
  assert.equal(restored.rows.length, 2); assert.equal(f.calls.length, 5, 'Durable warm snapshot stays local');
});

test('catalogue failures, stale quotes and mismatched metadata fail closed while retaining price service', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const f = transport(), client = createFutggPriceClient(f.deps);
  await client.queryCatalogue(); f.advance(); f.rotate(); f.pool.idn = 111;
  const bad = await client.queryCatalogue();
  assert.equal(bad.rows.length, 0); assert.equal(bad.diagnostics.skippedReason, 'catalogue_unavailable');
  assert.equal((await client.readPrices(['100'])).prices['100'].solverMarketCost, 200, 'Metadata failure does not poison prices');
  f.pool.idn = 110; f.advance(); f.fail(() => true);
  const outage = await client.queryCatalogue(); assert.equal(outage.rows.length, 0);
  assert.equal(outage.diagnostics.skippedReason, 'prices_unavailable');
  assert.equal((await client.readPrices(['100'])).prices['100'].price, 200, 'Last-good display survives');
});

test('a stalled catalogue body is bounded and a failed request respects backoff', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const f = transport({ budgetMs: 25 }); f.stall(url => url.includes('streamlined-pool'));
  const client = createFutggPriceClient(f.deps), start = Date.now();
  assert.equal((await client.queryCatalogue()).rows.length, 0); assert.ok(Date.now() - start < 1000);
  const throttled = transport(); throttled.fail(url => url.includes('streamlined-pool'));
  const second = createFutggPriceClient(throttled.deps);
  await second.queryCatalogue(); const calls = throttled.calls.length;
  await second.queryCatalogue(); assert.equal(throttled.calls.length, calls);
});

test('real R2 local discovery covers rating, identity, chemistry, both markets and owned exclusions within its cap', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const metadata = fixture('manifest'), data = new Map([['https://r2.fut.gg/27/manifest.json', metadata]]);
  for (const key of ['streamlined-pool', 'player-prices-index', 'player-prices-ps5-dyn', 'player-prices-pc-dyn'])
    data.set(`https://r2.fut.gg/27/${key}.v1.${metadata[key]}.json`, fixture(key));
  const client = createFutggPriceClient({ now: () => Math.max(...Object.values(metadata._published_at)) * 1000 + 1000,
    fetcher: async url => { assert.ok(data.has(url)); return { ok: true, json: async () => data.get(url) }; } });
  for (const platform of ['console', 'pc']) {
    const r = await client.queryCatalogue({ platform, ownedDefinitionIds: [27],
      requirementsNormalized: [{ type: 'players_in_squad', count: 11 }, { type: 'team_rating', op: 'min', count: 85 },
        { type: 'league_id', op: 'min', count: 3, value: [13] }], limit: 240 });
    assert.ok(r.rows.length <= 240); assert.ok(r.rows.filter(p => p.rating === 85).length >= 11);
    assert.ok(r.rows.filter(p => p.leagueId === 13).length >= 3); assert.ok(!r.rows.some(p => p.definitionId === 27));
    assert.ok(r.rows.every(p => p.priceMeta.platform === platform && p.priceMeta.solverMarketCost > 0));
  }
});

test('catalogue quality gates and OR alternatives cannot be drowned out by cheap ineligible cards', async () => {
  const { selectFutggCatalogue } = await api('futgg-catalogue');
  const rows = Array.from({ length: 400 }, (_, i) => ({ definitionId: i + 1, rating: i < 300 ? 60 : 85,
    leagueId: i < 300 ? 1 : 13, nationId: 1, solverMarketCost: i < 300 ? 200 : 3000 }));
  const gate = { type: 'player_quality', op: 'exact', count: -1, value: ['gold'] };
  assert.ok(selectFutggCatalogue(rows, { requirementsNormalized: [gate] }).rows.every(p => p.rating >= 75));
  const or = selectFutggCatalogue(rows, { requirementsNormalized: [{ ...gate, eligibilityOperation: 'OR' }] });
  assert.ok(or.rows.some(p => p.rating < 75), 'An OR alternative must not become a hard filter');
  const max = selectFutggCatalogue(rows, { requirementsNormalized: [{ ...gate, count: 11, op: 'max' }] });
  assert.ok(max.rows.some(p => p.rating < 75), 'At most eleven Gold cards does not require Gold');
  const excluded = selectFutggCatalogue(rows, { filters: { excludedLeagueIds: [1] } });
  assert.ok(excluded.rows.every(p => p.leagueId === 13));
});

test('a partial tier quota and a club cap reserve complete same-club structures of that tier', async () => {
  // Hall of FUT Unleashed 2: Silver min 10 of 11, Clubs max 5, same Club min 3.
  // Cheap Bronze cards used to fill the whole working set and the solve failed.
  const { selectFutggCatalogue, FUT_POSITION_IDS } = await api('futgg-catalogue');
  const positions = ['GK', 'CB', 'CB', 'CB', 'CDM', 'CDM', 'RM', 'LM', 'CAM', 'ST', 'ST'];
  const ids = positions.map(name => FUT_POSITION_IDS[name]); const rows = []; let id = 1;
  for (let i = 0; i < 600; i++) rows.push({ definitionId: id++, rating: 60, leagueId: 1 + i % 20, nationId: 1 + i % 30,
    teamId: 100 + i % 60, preferredPositionId: ids[i % 11], solverMarketCost: 150 + i % 7 });
  for (let i = 0; i < 330; i++) rows.push({ definitionId: id++, rating: 70, leagueId: 1 + i % 20, nationId: 1 + i % 30,
    teamId: 100 + Math.floor(i / 11), preferredPositionId: ids[i % 11], solverMarketCost: 400 + i % 13 });
  const rule = (type, op, value, count = -1) => ({ type, op, count, value: [value], eligibilityOperation: 'AND' });
  const requirementsNormalized = [rule('same_club_count', 'min', 3), rule('club_count', 'max', 5),
    rule('player_level', 'min', 2, 10), rule('player_quality', 'min', 1), rule('chemistry_points', 'min', 16),
    rule('players_in_squad', 'exact', 11, 11)];
  const r = selectFutggCatalogue(rows, { requirementsNormalized, squadSlots: positions.map(positionName => ({ positionName })), limit: 240 });
  const silver = r.rows.filter(p => p.rating >= 65), byClub = new Map();
  for (const p of silver) byClub.set(p.teamId, (byClub.get(p.teamId) ?? 0) + 1);
  assert.ok(silver.length >= 200, `Only ${silver.length} Silver cards for a ten-Silver squad`);
  assert.ok([...byClub.values()].filter(n => n >= 10).length >= 2, 'No complete Silver club structure was kept');
});

test('obsolete generation completion cannot publish over a newer catalogue or mix quotes', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const f = transport({ budgetMs: 1000 });
  const original = f.deps.fetcher; let release, started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  f.deps.fetcher = async (url, request) => {
    const response = await original(url, request);
    if (url.includes('streamlined-pool.v1.pool-1')) {
      const data = await response.json(); started();
      await new Promise(resolve => { release = resolve; });
      return { ok: true, json: async () => data };
    }
    return response;
  };
  const client = createFutggPriceClient(f.deps), older = client.queryCatalogue();
  await startedPromise; f.advance(); f.rotate();
  const newer = await client.queryCatalogue();
  assert.ok(newer.diagnostics.catalogueGeneration.includes('pool-2'));
  assert.equal(newer.rows.find(p => p.definitionId === 105).solverMarketCost, 2000);
  release(); const obsolete = await older; assert.equal(obsolete.rows.length, 0);
  await turn();
  assert.ok(f.saved.get('eaData.catalogue.v1.27').generation.includes('pool-2'));
  const warm = await client.queryCatalogue(); assert.ok(warm.diagnostics.catalogueGeneration.includes('pool-2'));
});

const pageSource = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
function page(names, globals) {
  const context = vm.createContext({ Map, Set, Date, console, ...globals });
  for (const name of names) {
    const start = pageSource.indexOf(`  const ${name} =`), next = /\n  const /g; next.lastIndex = start + 1;
    assert.ok(start >= 0, name);
    vm.runInContext(pageSource.slice(start, next.exec(pageSource)?.index ?? pageSource.length) + `\nthis.${name}=${name};`, context);
  }
  return context;
}

// Execute the production filter so its packet shape cannot be replaced by an
// array-shaped mock. Settings normalization is a controlled dependency here.
function realPoolFilter() {
  const buckets = ['common_bronze', 'rare_bronze', 'common_silver', 'rare_silver', 'common_gold', 'rare_gold'];
  return page(['filterPlayersBySolverPoolSettings'], {
    normalizeSolverSettingsInput: settings => ({ ...settings, ratingRange: settings?.ratingRange ?? { ratingMin: 0, ratingMax: 99 } }),
    normalizeRatingRange: range => ({ ratingMin: range?.ratingMin ?? 0, ratingMax: range?.ratingMax ?? 99 }),
    normalizeSolverPoolSettingsInput: settings => settings,
    getDefaultSolverPoolSettings: () => ({}),
    normalizeAllowedCardBuckets: input => input ?? buckets,
    getSettingDefault: () => [],
    SETTINGS_PATHS: { SOLVER_ALLOWED_CARD_BUCKETS: 'buckets', SOLVER_EXCLUDED_PLAYER_IDS: 'players',
      SOLVER_EXCLUDED_LEAGUE_IDS: 'leagues', SOLVER_EXCLUDED_NATION_IDS: 'nations' },
    normalizePlayerIdList: values => values ?? [], normalizeLeagueIdList: values => values ?? [], normalizeNationIdList: values => values ?? [],
    normalizeLeagueId: value => value, normalizeNationId: value => value,
    isEvolutionPlayer: player => Boolean(player.isEvolution),
    isTotwOrTotsPlayer: player => Boolean(player.isTotwOrTots),
    isPreviewConceptPlayer: player => Boolean(player.concept || player.isConcept),
    getBaseCardBucket: player => `${player.rarityId === 1 ? 'rare' : 'common'}_${player.rating >= 75 ? 'gold' : player.rating >= 65 ? 'silver' : 'bronze'}`,
    readNumeric: value => value == null || !Number.isFinite(Number(value)) ? null : Number(value),
  }).filterPlayersBySolverPoolSettings;
}
function nativeFixture({ corrupt = false } = {}) {
  let epoch = 1, calls = 0;
  const rows = Array.from({ length: 25 }, (_, i) => ({ definitionId: 1000 + i, rating: 85, providerRarityCode: 0,
    solverMarketCost: 1000, priceMeta: { platform: 'console', solverMarketCost: 1000 } }));
  const names = ['readNumeric', 'readRequirementNumber', 'getConceptPlayerName', 'inferConceptIsSpecial', 'POSITION_ID_NAME_FALLBACK',
    'resolvePositionNameForSolver', 'unwrapConceptSearchItem', 'readConceptPositionId', 'readConceptPositionIds',
    'normalizeConceptPlayerForSolver', 'normalizeConceptSearchResponse', 'fetchNativeConceptItemsForApply', 'nativeConceptMetadataCache',
    'nativeConceptMetadataState', 'hydrateExactConceptCandidates', 'CONCEPT_COVERAGE_RESERVE_MAX', 'CONCEPT_POSITION_RESERVE',
    'toValueList', 'buildConceptCoverageProfiles', 'selectConceptCandidatesWithCoverage', 'comparePricedConceptCandidates', 'fetchR2ConceptCandidatesForSolve'];
  const context = page(names, { window: { UTItemSearchViewModel: class { searchCriteria = {}; } },
    getPositionName: () => null, getPlayerQualityBucket: () => 'gold',
    getPriceActionContext: () => ({ key: 'account:persona:console', epoch }),
    isPriceActionContextCurrent: c => c.epoch === epoch,
    services: { Item: { searchConceptItems: criteria => {
      calls++; assert.ok(Array.isArray(criteria.defId)); assert.ok(criteria.defId.length <= 21);
      return { items: criteria.defId.map((id, i) => ({ id, definitionId: corrupt && i === 0 ? 999999 : id,
        rating: 86, rareflag: 1, preferredPosition: 25, possiblePositions: [25, 18], assetId: id - 500, databaseId: id - 500,
        nationId: 1, leagueId: 13, teamId: 2 })) };
    } } },
    observeConceptMarketRequest: async factory => ({ data: factory(), success: true }),
    callFutggPlayersBridge: async request => { assert.equal(request.operation, 'catalogue'); return { rows, diagnostics: { source: 'r2' } }; },
    filterPlayersBySolverPoolSettings: realPoolFilter(),
    attachPriceMetaToConceptCandidates: async () => ({}),
  });
  return { context, rows, calls: () => calls, changePersona: () => { epoch++; } };
}

function seedFixture() {
  const f = nativeFixture();
  for (const row of f.rows) Object.assign(row, { rating: 86, preferredPositionId: 25, nationId: 1, leagueId: 13, teamId: 2 });
  let proposals = 0;
  f.context.callSolveBridge = async input => {
    proposals++;
    return { solved: true, solutions: [input.players.slice(0, 11).map(p => p.id)] };
  };
  f.input = { players: [], filters: { allowConceptPlayers: true },
    requirementsNormalized: [{ type: 'players_in_squad', op: 'exact', count: 11 }, { type: 'chemistry_points', op: 'min', count: 14 }] };
  f.proposals = () => proposals;
  return f;
}

test('concept placement keeps real native entities and rejects changed, missing or cross-persona details', async () => {
  for (const mode of ['complete', 'changed', 'missing', 'persona', 'not_concept']) {
    const f = nativeFixture();
    const records = (await f.context.hydrateExactConceptCandidates(f.rows)).candidates.slice(0, 3);
    f.context.UTItemSearchViewModel = f.context.window.UTItemSearchViewModel;
    const original = f.context.services.Item.searchConceptItems;
    let returned;
    class NativeItem {
      constructor(fields) { Object.assign(this, fields); this.concept = true; }
      isPlayer() { return true; }
    }
    f.context.services.Item.searchConceptItems = criteria => {
      assert.equal(criteria.defId.length, 3, 'Apply hydrates only the chosen definitions');
      returned = original(criteria).items.map(item => new NativeItem(item));
      if (mode === 'changed') returned[0].rating--;
      if (mode === 'missing') returned.pop();
      if (mode === 'not_concept') returned[0].concept = false;
      if (mode === 'persona') f.changePersona();
      return { items: returned };
    };
    if (mode !== 'complete') {
      await assert.rejects(f.context.fetchNativeConceptItemsForApply(records), /changed|missing|incomplete/);
    } else {
      const native = await f.context.fetchNativeConceptItemsForApply(records);
      assert.equal(native.size, 3);
      for (const item of returned) {
        assert.equal(native.get(String(item.definitionId)), item);
        assert.ok(item instanceof NativeItem);
        assert.equal(item.rating, 86);
      }
    }
  }
});

test('one selected seed is natively verified without claiming full coverage or an exact proof', async () => {
  const f = seedFixture(), r = await f.context.fetchR2ConceptCandidatesForSolve(f.input);
  assert.equal(f.proposals(), 1); assert.equal(f.calls(), 1); assert.equal(r.candidates.length, 11);
  assert.ok(r.candidates.every(p => p.nativeMetadataVerified && p.source === 'r2-native-concept'));
  assert.equal(r.diagnostics.seed.used, true); assert.equal(r.diagnostics.nativeMetadata.verifiedFraction, null);
  assert.equal(r.diagnostics.metadataRequests, 1); assert.equal(r.diagnostics.bulkRequests, 0);
});

test('a corrected or filtered chosen card is replaced and the squad solved again; only a bad quote expands the pool', async () => {
  for (const rejection of ['facts', 'filter', 'quote']) {
    const f = seedFixture();
    if (rejection === 'facts') f.rows[0].rating = 85;
    if (rejection === 'filter') {
      const original = f.context.filterPlayersBySolverPoolSettings; let calls = 0;
      // Hints and the (empty) cache pass, then the first EA record of the chosen cards is filtered out.
      f.context.filterPlayersBySolverPoolSettings = (...args) => {
        const result = original(...args);
        if (++calls === 3) result.filteredPlayers = result.filteredPlayers.slice(1);
        return result;
      };
    }
    if (rejection === 'quote') {
      let first = true;
      f.context.attachPriceMetaToConceptCandidates = async players => {
        for (const p of players) p.solverMarketCost = first ? null : 1000;
        first = false;
      };
    }
    const r = await f.context.fetchR2ConceptCandidatesForSolve(f.input);
    if (rejection === 'quote') {
      assert.equal(r.diagnostics.seed.used, false);
      assert.match(r.diagnostics.seed.rejectReason, /seed_quote/);
      assert.equal(r.candidates.length, 25); assert.equal(f.calls(), 2, 'Selected metadata is reused by bulk fallback');
      continue;
    }
    assert.equal(r.diagnostics.seed.used, true, rejection); assert.equal(r.diagnostics.seed.rounds, 2, rejection);
    assert.equal(f.proposals(), 2, rejection); assert.equal(r.candidates.length, 11, rejection);
    assert.ok(r.candidates.every(p => p.nativeMetadataVerified && p.source === 'r2-native-concept'), rejection);
    if (rejection === 'facts') {
      assert.equal(r.diagnostics.seed.corrected, 1); assert.equal(f.calls(), 1, 'The corrected record needs no second lookup');
      assert.equal(r.candidates.find(p => p.definitionId === 1000).rating, 86, 'EA facts replace R2 facts');
    } else {
      assert.equal(r.diagnostics.seed.dropped, 1); assert.equal(f.calls(), 2, 'Only the replacement card is looked up');
      assert.ok(!r.candidates.some(p => p.definitionId === 1000));
    }
  }
});

test('rarity groups skip provisional hints; a rarity rule and the exact rating planner use them', async () => {
  const f = seedFixture();
  await f.context.fetchR2ConceptCandidatesForSolve({ ...f.input,
    requirementsNormalized: [...f.input.requirementsNormalized, { type: 'player_rarity_group', op: 'min', count: 1, value: [43] }] });
  assert.equal(f.proposals(), 0);
  const t = seedFixture(); let sent;
  t.rows[3].providerRarityCode = 3;
  t.context.callSolveBridge = async input => {
    sent = input;
    const ordered = input.players.filter(p => p.rarityId === 3).concat(input.players.filter(p => p.rarityId !== 3));
    return { solved: true, solutions: [ordered.slice(0, 11).map(p => p.id)] };
  };
  const lookup = t.context.services.Item.searchConceptItems;
  t.context.services.Item.searchConceptItems = criteria => {
    const response = lookup(criteria);
    for (const item of response.items) item.rareflag = item.definitionId === 1003 ? 3 : 0;
    return response;
  };
  const totw = await t.context.fetchR2ConceptCandidatesForSolve({ ...t.input, filters: { allowConceptPlayers: true, useTotwPlayers: true },
    requirementsNormalized: [{ type: 'players_in_squad', op: 'exact', count: 11 }, { type: 'player_rarity', op: 'min', count: 1, value: [3] }] });
  assert.equal(totw.diagnostics.seed.used, true);
  assert.ok(sent.players.some(p => p.definitionId === 1003 && p.rarityId === 3 && p.isTotw && p.isSpecial));
  assert.equal(Number(totw.candidates.find(p => p.definitionId === 1003).rarityId), 3);
  const g = seedFixture(), family = { v: 1, family: 'rating_quota', fingerprint: 'same' };
  g.context.callFutggPlayersBridge = async () => ({ rows: g.rows, solverFamily: family });
  g.context.callSolveBridge = async input => {
    sent = input;
    return { solved: true, solutions: [input.players.slice(0, 11).map(p => p.id)],
      stats: { searchOutcome: { proofScope: { kind: 'restricted_pool', poolSize: 25, fingerprint: 'same' } },
        costBreakdown: { complete: true, objective: 12650 } } };
  };
  const exact = await g.context.fetchR2ConceptCandidatesForSolve({ ...g.input, expectedFamily: family });
  assert.equal(exact.diagnostics.seed.used, true);
  assert.equal(sent.exactPlannerConceptPool.length, 25, 'The planner sees the whole window');
  assert.deepEqual(JSON.parse(JSON.stringify(exact.diagnostics.seed.provisionalProof)), { poolSize: 25, fingerprint: 'same', objective: 12650 });
  assert.equal(g.calls(), 1, 'Only the eleven chosen cards are looked up');
});

test('the protect check keeps the owned squad without EA lookups when buying is not cheaper', async () => {
  const f = seedFixture();
  f.context.callSolveBridge = async () => ({ solved: true, solutions: [['owned-1']] });
  const r = await f.context.fetchR2ConceptCandidatesForSolve({ ...f.input, players: [{ id: 'owned-1', rating: 80 }], ownedSolved: true });
  assert.equal(r.candidates.length, 0); assert.equal(r.diagnostics.seed.ownedKept, true); assert.equal(f.calls(), 0);
  const g = seedFixture();
  g.context.callSolveBridge = async () => ({ solved: true, solutions: [['owned-1']] });
  const fallback = await g.context.fetchR2ConceptCandidatesForSolve({ ...g.input, players: [{ id: 'owned-1', rating: 80 }] });
  assert.equal(fallback.diagnostics.seed.used, false, 'Without an owned squad a concept-free proposal is not an answer');
});

test('two versions of one player found by EA identities are solved again', async () => {
  const f = seedFixture(); let round = 0;
  f.context.callSolveBridge = async input => {
    round++;
    const concepts = input.players.filter(p => p.concept);
    const ids = round === 1 ? ['owned-1', ...concepts.slice(0, 10).map(p => p.id)] : concepts.slice(1, 12).map(p => p.id);
    return { solved: true, solutions: [ids] };
  };
  const owned = { id: 'owned-1', rating: 80, databaseId: 500 };
  const r = await f.context.fetchR2ConceptCandidatesForSolve({ ...f.input, players: [owned] });
  assert.equal(r.diagnostics.seed.identityConflicts, 1); assert.equal(r.diagnostics.seed.used, true);
  assert.ok(!r.candidates.some(p => p.databaseId === owned.databaseId));
});

test('seed and bulk hydration share the hard request ceiling and original deadline', async () => {
  const f = seedFixture();
  f.context.observeConceptMarketRequest = async () => ({ data: { items: [] } });
  const budget = { requests: 61, deadlineAt: Date.now() + 18000 };
  const r = await f.context.fetchR2ConceptCandidatesForSolve({ ...f.input, nativeBudget: budget });
  assert.equal(r.diagnostics.seed.requests, 3); assert.equal(r.diagnostics.bulkRequests, 0);
  assert.equal(budget.requests, 64); assert.equal(r.candidates.length, 0);
  const requests = f.calls();
  await f.context.fetchR2ConceptCandidatesForSolve({ ...f.input, skipSeed: true, nativeBudget: budget });
  assert.equal(f.calls(), requests);
  const g = seedFixture();
  g.context.callSolveBridge = async () => { g.changePersona(); return { solved: false }; };
  await assert.rejects(g.context.fetchR2ConceptCandidatesForSolve(g.input), /persona changed/);
});

test('exact native hydration uses bounded ID batches and real normalizer, overrides provider hints, and caches per persona', async () => {
  const f = nativeFixture();
  const r = await f.context.fetchR2ConceptCandidatesForSolve({ filters: { allowConceptPlayers: true } });
  assert.equal(f.calls(), 2); assert.equal(r.candidates.length, 25);
  assert.ok(r.candidates.every(p => p.nativeMetadataVerified && p.rarityId === 1 && p.providerRarityCode === 0 && p.rating === 86));
  assert.ok(r.candidates.every(p => p.alternativePositionNames.includes('ST') && p.alternativePositionNames.includes('CAM')));
  await f.context.hydrateExactConceptCandidates(f.rows); assert.equal(f.calls(), 2);
  f.changePersona(); await f.context.hydrateExactConceptCandidates(f.rows); assert.equal(f.calls(), 4);
});

test('wrong exact definitions, incomplete metadata and persona changes cannot enter a native-verified pool', async () => {
  const f = nativeFixture({ corrupt: true });
  const r = await f.context.hydrateExactConceptCandidates(f.rows);
  assert.equal(r.candidates.length, 23); assert.ok(r.diagnostics.rejected >= 2);
  assert.ok(r.candidates.every(p => p.definitionId !== 999999));
  const g = nativeFixture();
  g.context.observeConceptMarketRequest = async factory => { const data = factory(); g.changePersona(); return { data }; };
  await assert.rejects(g.context.hydrateExactConceptCandidates(g.rows), /persona changed/);
  const h = nativeFixture();
  h.context.observeConceptMarketRequest = async () => ({ data: { items: [{ id: 1000, definitionId: 1000, rating: 85 }] } });
  assert.equal((await h.context.hydrateExactConceptCandidates(h.rows)).candidates.length, 0);
});

test('R2 discovery respects disabled concepts and storage-only before any bridge request', async () => {
  const f = nativeFixture();
  f.context.callFutggPlayersBridge = () => { throw Error('Unexpected catalogue request'); };
  assert.equal((await f.context.fetchR2ConceptCandidatesForSolve({ filters: {} })).candidates.length, 0);
  assert.equal((await f.context.fetchR2ConceptCandidatesForSolve({ filters: { allowConceptPlayers: true, onlyStorage: true } })).candidates.length, 0);
});

test('native metadata changes and expiry force refresh rather than silently reusing old card details', async () => {
  const f = nativeFixture();
  let now = Date.now(); f.context.Date = { now: () => now };
  await f.context.hydrateExactConceptCandidates(f.rows); assert.equal(f.calls(), 2);
  f.rows[0].rating += 1;
  await f.context.hydrateExactConceptCandidates(f.rows); assert.equal(f.calls(), 3);
  now += 15 * 60 * 1000;
  f.context.observeConceptMarketRequest = async () => ({ error: 'timeout', timedOut: true });
  assert.equal((await f.context.hydrateExactConceptCandidates(f.rows)).candidates.length, 0,
    'Failed refresh cannot quietly promote expired metadata');
});

test('native placeholder item IDs cannot collapse distinct concept definitions into one solver player', async () => {
  const f = nativeFixture(), original = f.context.services.Item.searchConceptItems;
  f.context.services.Item.searchConceptItems = criteria => ({ items: original(criteria).items.map(item => ({ ...item, id: 0 })) });
  const r = await f.context.hydrateExactConceptCandidates(f.rows);
  assert.equal(r.candidates.length, 25); assert.equal(new Set(r.candidates.map(p => p.id)).size, 25);
  assert.ok(r.candidates.every(p => p.id === `concept:${p.definitionId}`));
});

test('the actual observable adapter handles native response envelopes and ignores late metadata after timeout', async () => {
  const adapter = page(['isPlainObject', 'unwrapObservablePayload', 'observeConceptMarketRequest'], { setTimeout, clearTimeout });
  const f = nativeFixture(), original = f.context.services.Item.searchConceptItems;
  let detached = 0;
  f.context.observeConceptMarketRequest = adapter.observeConceptMarketRequest;
  f.context.services.Item.searchConceptItems = criteria => {
    const result = original(criteria);
    return { observe(owner, callback) { callback(this, { success: true, response: result }); }, unobserve() { detached++; } };
  };
  assert.equal((await f.context.hydrateExactConceptCandidates(f.rows)).candidates.length, 25);
  assert.ok(detached >= 2);
  const stalled = nativeFixture(); let late;
  stalled.context.observeConceptMarketRequest = adapter.observeConceptMarketRequest;
  stalled.context.services.Item.searchConceptItems = () => ({ observe(owner, callback) { late = callback; }, unobserve() { detached++; } });
  const answer = await stalled.context.hydrateExactConceptCandidates(stalled.rows, { budgetMs: 20 });
  assert.equal(answer.candidates.length, 0);
  late({ unobserve() {} }, { success: true, response: { items: [{ id: 1000, definitionId: 1000 }] } });
  assert.equal(stalled.context.nativeConceptMetadataCache.size, 0);
});

test('short native responses are completed by smaller exact-ID retries', async () => {
  const f = nativeFixture(), original = f.context.services.Item.searchConceptItems;
  f.context.services.Item.searchConceptItems = criteria => ({ items: original(criteria).items.slice(0, 1) });
  const r = await f.context.hydrateExactConceptCandidates(f.rows);
  assert.equal(r.candidates.length, 25); assert.equal(r.diagnostics.verifiedFraction, 1);
  assert.equal(r.diagnostics.complete, true); assert.ok(r.diagnostics.retries > 0);
});

test('one failed native batch does not abandon later batches and missing details remain visible', async () => {
  const f = nativeFixture(), original = f.context.services.Item.searchConceptItems;
  let first = true;
  f.context.observeConceptMarketRequest = async factory => {
    if (first) { first = false; return { error: 'temporary_failure' }; }
    return { data: factory(), success: true };
  };
  const recovered = await f.context.hydrateExactConceptCandidates(f.rows);
  assert.equal(recovered.candidates.length, 25); assert.ok(f.calls() > 1);
  const missing = nativeFixture(); let warning;
  missing.context.services.Item.searchConceptItems = criteria => ({ items: original(criteria).items.filter(p => p.definitionId !== 1000) });
  const partial = await missing.context.hydrateExactConceptCandidates(missing.rows, { onStatus: s => { if (s.phase === 'concept_warning') warning = s.label; } });
  assert.equal(partial.candidates.length, 24); assert.equal(partial.diagnostics.verifiedFraction, 24 / 25);
  assert.equal(partial.diagnostics.complete, false); assert.match(warning, /24 of 25/);
});

test('native base identity is mandatory and legends must provide their native icon field', async () => {
  for (const change of [p => ({ ...p, databaseId: undefined }), p => ({ ...p, isLegend: true, iconId: undefined })]) {
    const f = nativeFixture(), original = f.context.services.Item.searchConceptItems;
    f.context.services.Item.searchConceptItems = criteria => ({ items: original(criteria).items.map(change) });
    assert.equal((await f.context.hydrateExactConceptCandidates(f.rows)).candidates.length, 0);
  }
});

test('candidate pruning applies tier buckets, nested rating ranges and definition exclusions before the cap', async () => {
  const { selectFutggCatalogue } = await api('futgg-catalogue');
  const rows = Array.from({ length: 500 }, (_, i) => ({ definitionId: i + 1, rating: i < 400 ? 60 : 80 + i % 10,
    solverMarketCost: i < 400 ? 200 : 1000 }));
  const r = selectFutggCatalogue(rows, { filters: { allowedCardBuckets: ['rare_gold'], ratingRange: { min: 82, max: 86 },
    excludedDefinitionIds: [403], excludedPlayerIds: ['concept:404'] }, limit: 20 });
  assert.equal(r.rows.length, 20); assert.ok(r.rows.every(p => p.rating >= 82 && p.rating <= 86));
  assert.ok(!r.rows.some(p => [403, 404].includes(p.definitionId)));
});

test('all discovery position IDs agree with the captured native enum including fullbacks and split slots', async () => {
  const native = JSON.parse(fs.readFileSync('tests/fixtures/native-position-enum.json'));
  const { FUT_POSITION_IDS } = await api('futgg-catalogue');
  assert.deepEqual(FUT_POSITION_IDS, native.positions);
  const fallback = page(['POSITION_ID_NAME_FALLBACK'], {});
  for (const [name, id] of Object.entries(native.positions)) assert.equal(fallback.POSITION_ID_NAME_FALLBACK.get(id), name);
});

test('native expansion never silently falls back to the legacy website feed', async () => {
  const f = page(['readNumeric', 'fetchConceptCandidatesForSolve'], { console: { log() {} },
    buildConceptSearchProfiles: () => [{}],
    fetchConceptCandidatesForProfile: async () => ({ candidates: [{ id: 'concept:10', definitionId: 10 }],
      diagnostics: { fetched: 1, kept: 1, rejectedByReason: {} } }),
    fetchFutggCheapConceptCandidatesForSolve: () => { throw Error('Legacy website request'); },
  });
  const r = await f.fetchConceptCandidatesForSolve({ ownedResult: { stats: { scopeAnalysis: { conceptSearchEligible: true } } },
    ownedPlayers: [], filters: { allowConceptPlayers: true } });
  assert.equal(r.candidates.length, 1); assert.equal(r.diagnostics.source, 'ea-native-expansion');
});

test('one market timeout does not cancel another market sharing the immutable index fetch', async () => {
  const { createFutggPriceClient } = await api('futgg-prices');
  const f = transport({ budgetMs: 100 }); let releaseManifest, releaseIndex, indexStarted;
  const started = new Promise(resolve => { indexStarted = resolve; });
  const original = f.deps.fetcher;
  f.deps.fetcher = async (url, request) => {
    if (url.endsWith('manifest.json')) await new Promise(resolve => { releaseManifest = resolve; });
    if (url.includes('player-prices-index')) { indexStarted(); await new Promise(resolve => { releaseIndex = resolve; }); }
    return original(url, request);
  };
  const client = createFutggPriceClient(f.deps), consoleRead = client.readPrices(['100'], 'console');
  await turn(); await new Promise(resolve => setTimeout(resolve, 50)); releaseManifest(); await started;
  const pcRead = client.readPrices(['100'], 'pc');
  const consoleResult = await consoleRead; assert.equal(consoleResult.prices['100'].solverMarketCost, null);
  releaseIndex(); const pcResult = await pcRead;
  assert.equal(pcResult.prices['100'].solverMarketCost, 900);
  assert.equal(f.calls.filter(url => url.includes('player-prices-index')).length, 1);
});

test('a persona change between native metadata and quote enrichment invalidates the whole catalogue result', async () => {
  const f = nativeFixture();
  f.context.attachPriceMetaToConceptCandidates = async () => { f.changePersona(); return {}; };
  await assert.rejects(f.context.fetchR2ConceptCandidatesForSolve({ filters: { allowConceptPlayers: true } }), /persona changed/);
});

test('warm cached extras enlarge only the supported exact pool without metadata requests', async () => {
  const f = nativeFixture(); await f.context.hydrateExactConceptCandidates(f.rows);
  const calls = f.calls(), family = { v: 1, family: 'rating_quota', fingerprint: 'same-input' };
  f.context.callFutggPlayersBridge = async request => {
    assert.equal(request.cachedDefinitionIds.length, 25);
    return { rows: f.rows.slice(0, 11), extraCachedRows: f.rows.slice(11), solverFamily: family, diagnostics: {} };
  };
  const result = await f.context.fetchR2ConceptCandidatesForSolve({ filters: { allowConceptPlayers: true }, expectedFamily: family });
  assert.equal(result.candidates.length, 25); assert.equal(f.calls(), calls);
  assert.equal(result.diagnostics.nativeMetadata.verified, 11);
  assert.equal(result.diagnostics.nativeMetadata.verifiedFraction, 1);
  assert.equal(result.diagnostics.nativeMetadata.extrasAccepted, 14);
  const mismatch = await f.context.fetchR2ConceptCandidatesForSolve({ filters: { allowConceptPlayers: true }, expectedFamily: { ...family, fingerprint: 'changed' } });
  assert.equal(mismatch.candidates.length, 11); assert.equal(mismatch.diagnostics.familyMismatch, true);
  assert.equal(f.calls(), calls);
});

test('stale, changed-hint and wrong-game cached extras are dropped without lookup', async () => {
  for (const mode of ['expired', 'hint', 'year']) {
    const f = nativeFixture(); await f.context.hydrateExactConceptCandidates(f.rows);
    const extra = { ...f.rows[24] }, cached = f.context.nativeConceptMetadataCache.get(String(extra.definitionId));
    if (mode === 'expired') cached.nativeMetadataCheckedAt -= 16 * 60000;
    if (mode === 'hint') extra.rating++;
    if (mode === 'year') cached.nativeMetadataGameYear = 26;
    const before = f.calls();
    const r = await f.context.hydrateExactConceptCandidates(f.rows.slice(0, 11), { cachedOnlyRows: [extra] });
    assert.equal(r.candidates.length, 11); assert.equal(r.diagnostics.extrasRejected, 1);
    assert.equal(r.diagnostics.verifiedFraction, 1); assert.equal(f.calls(), before);
  }
});

test('catalogue extras never displace window IDs and payload bounds trim only extras', async () => {
  const { selectFutggCatalogue, boundCatalogueResponse } = await api('futgg-catalogue');
  const rows = Array.from({ length: 500 }, (_, i) => ({ definitionId: i + 1, rating: 85, solverMarketCost: 200 + i }));
  const cold = selectFutggCatalogue(rows, { limit: 360 });
  const warm = selectFutggCatalogue(rows, { limit: 360, cachedDefinitionIds: rows.map(p => p.definitionId) });
  assert.deepEqual(warm.rows, cold.rows); assert.equal(warm.extraCachedRows.length, 140);
  const response = { rows: [{ definitionId: 1 }], extraCachedRows: Array.from({ length: 100 }, (_, i) => ({ id: i, name: 'é'.repeat(100) })), diagnostics: {} };
  const bounded = boundCatalogueResponse(response, 4096);
  assert.deepEqual(bounded.rows, response.rows); assert.ok(bounded.extraCachedRows.length < 100);
  assert.equal(bounded.diagnostics.extrasTruncated, true);
  const bytes = new TextEncoder().encode(JSON.stringify(bounded)).byteLength;
  assert.ok(bytes <= 4096); assert.equal(bounded.diagnostics.responseBytes, bytes);
  assert.throws(() => boundCatalogueResponse({ rows: [{ name: 'x'.repeat(5000) }] }, 4096), /priority window/);
});

test('catalogue working set keeps Team of the Week cards for a TOTW rarity rule', async () => {
  const { selectFutggCatalogue } = await api('futgg-catalogue');
  // Live shape: thousands of cheap base cards, TOTW (provider r 3) from 17k coins.
  const rows = [
    ...Array.from({ length: 600 }, (_, i) => ({ definitionId: i + 1, rating: 64 + (i % 22), providerRarityCode: 0,
      preferredPositionId: i % 28, leagueId: 1, nationId: 1, teamId: 1, solverMarketCost: 200 + i })),
    ...Array.from({ length: 20 }, (_, i) => ({ definitionId: 5000 + i, rating: 80 + (i % 7), providerRarityCode: 3,
      preferredPositionId: i % 28, leagueId: 1, nationId: 1, teamId: 1, solverMarketCost: 17000 + i })),
    { definitionId: 9000, rating: 84, providerRarityCode: 11, preferredPositionId: 25, leagueId: 1, nationId: 1,
      teamId: 1, solverMarketCost: 18000 },
  ];
  const rules = [{ type: 'player_rarity', op: 'min', count: 1, value: [3] }, { type: 'team_rating', op: 'min', value: [81] }];
  const base = selectFutggCatalogue(rows, { requirementsNormalized: [rules[1]], filters: { ratingMax: 86 } });
  assert.ok(!base.rows.some(p => p.providerRarityCode === 3), 'Without the rule, no special is kept');
  const totw = selectFutggCatalogue(rows, { requirementsNormalized: rules, filters: { ratingMax: 86 } });
  assert.equal(totw.rows.filter(p => p.providerRarityCode === 3).length, 11);
  assert.ok(!totw.rows.some(p => p.providerRarityCode === 11), 'A TOTW rule keeps no TOTS cards');
  assert.ok(totw.rows.every(p => p.rating <= 86));
  const group = selectFutggCatalogue(rows, { requirementsNormalized: [{ type: 'player_rarity_group', op: 'min', count: 1, value: [44] }] });
  assert.ok(group.rows.some(p => p.providerRarityCode === 11) && group.rows.some(p => p.providerRarityCode === 3));
  const rare = selectFutggCatalogue(rows, { requirementsNormalized: [{ type: 'player_rarity', op: 'min', count: 1, value: [1] }] });
  assert.ok(!rare.rows.some(p => p.providerRarityCode > 0), 'A rare rule keeps no specials');
});
