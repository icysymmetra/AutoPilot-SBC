const COVERAGE = ['CONCEPT_COVERAGE_RESERVE_MAX', 'CONCEPT_POSITION_RESERVE', 'toValueList',
  'readRequirementNumber', 'buildConceptCoverageProfiles', 'selectConceptCandidatesWithCoverage'];
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const source = readFileSync('page/ea-data-bridge.js', 'utf8');
function load(names, globals = {}) {
  const context = vm.createContext({ Map, Set, Date, setTimeout, clearTimeout, console: { log() {} }, ...globals });
  for (const name of names) {
    const start = source.indexOf(`  const ${name} =`);
    assert.ok(start >= 0, name);
    const next = /\n  const /g; next.lastIndex = start + 1;
    vm.runInContext(source.slice(start, next.exec(source)?.index ?? source.length) + `\nthis.${name}=${name};`, context);
  }
  return context;
}

test('concept ordering consumes only explicit eligible costs, never legacy price scalars', () => {
  const context = load(['readNumeric', 'comparePricedConceptCandidates']);
  const stale = { rating: 85, solverMarketCost: null, marketPrice: 1, price: 1, priceMeta: { price: 1 } };
  const eligible = { rating: 85, solverMarketCost: 5000 };
  assert.ok(context.comparePricedConceptCandidates(eligible, stale) < 0);
});

test('special fast solve enriches all identities before sorting and limiting, and reports actual coverage', async () => {
  const candidates = Array.from({ length: 241 }, (_, i) => ({ id: `concept:${i + 1}`, definitionId: i + 1,
    rating: 85, conceptSpecialKind: 'totw', solverMarketCost: null, marketPrice: null }));
  let enrichCalls = 0, retryCalls = 0;
  const context = load(['readNumeric', 'comparePricedConceptCandidates', ...COVERAGE, 'summarizeConceptPriceCandidate',
    'summarizeConceptPriceSelection', 'attachConceptDiagnostics', 'buildConceptRetryDiagnostics',
    'solveWithConceptFallback'], {
    callSolveBridge: async () => ({ solutions: [], stats: { scopeAnalysis: { conceptSearchEligible: true } } }),
    fetchR2ConceptCandidatesForSolve: async () => ({ candidates, diagnostics: {} }),
    attachPriceMetaToConceptCandidates: async list => {
      enrichCalls++;
      assert.equal(list.length, 241, 'Enrichment precedes the 240-candidate cap');
      list.at(-1).solverMarketCost = 1000; list.at(-1).marketPrice = 1000;
      return { requested: 241, priced: 1, missing: 240, extinct: 0 };
    },
    retrySolveWithConceptCandidates: async ({ retryCandidates }) => {
      retryCalls++;
      assert.equal(enrichCalls, 1);
      assert.equal(retryCandidates.length, 240);
      assert.equal(retryCandidates[0].definitionId, 241, 'An eligible quote cannot be truncated before sorting');
      return { retryResult: { solutions: [[retryCandidates[0].id]], stats: {} }, retryConceptCount: 1 };
    },
    fetchConceptCandidatesForSolve: async () => { throw Error('The successful fast solve must return directly'); },
  });
  const result = await context.solveWithConceptFallback({ payload: {}, players: [],
    filters: { allowConceptPlayers: true }, requirementsNormalized: [] });
  assert.equal(enrichCalls, 1);
  assert.equal(retryCalls, 1);
  assert.equal(result.conceptDiagnostics.priceLookup.priced, 1);
  assert.equal(result.conceptDiagnostics.priceLookup.missing, 240);
});

test('an unavailable fast-path feed still permits honestly unpriced concept exploration', async () => {
  const candidates = [{ id: 'concept:100', definitionId: 100, rating: 85, solverMarketCost: null }];
  const context = load(['readNumeric', 'comparePricedConceptCandidates', ...COVERAGE, 'summarizeConceptPriceCandidate',
    'summarizeConceptPriceSelection', 'attachConceptDiagnostics', 'buildConceptRetryDiagnostics',
    'solveWithConceptFallback'], {
    callSolveBridge: async () => ({ solutions: [], stats: { scopeAnalysis: { conceptSearchEligible: true } } }),
    fetchR2ConceptCandidatesForSolve: async () => ({ candidates, diagnostics: {} }),
    attachPriceMetaToConceptCandidates: async () => ({ requested: 1, priced: 0, missing: 1, extinct: 0 }),
    retrySolveWithConceptCandidates: async ({ retryCandidates }) => {
      assert.equal(retryCandidates[0].solverMarketCost, null);
      return { retryResult: { solutions: [['concept:100']], stats: {} }, retryConceptCount: 1 };
    },
  });
  const result = await context.solveWithConceptFallback({ payload: {}, players: [],
    filters: { allowConceptPlayers: true }, requirementsNormalized: [] });
  assert.equal(result.conceptDiagnostics.priceLookup.priced, 0);
  assert.equal(result.conceptDiagnostics.priceLookup.missing, 1);
});

test('bounded concept pools keep the only candidate that satisfies a requirement', () => {
  const context = load(['readNumeric', ...COVERAGE]);
  const cheap = Array.from({ length: 240 }, (_, i) => ({ id: 'c' + i, nationId: 1, rating: 70, price: 200 + i }));
  const needed = { id: 'needed', nationId: 99, rating: 70, price: 900 };
  const { selected, reserved } = context.selectConceptCandidatesWithCoverage([...cheap, needed], {
    limit: 240, requirementsNormalized: [{ type: 'nation_id', op: 'min', count: 1, value: [99] }], squadSlots: [],
  });
  assert.ok(selected.some(candidate => candidate.id === 'needed'));
  assert.ok(reserved >= 1);
  assert.equal(selected.length, 240);
});

test('bounded concept pools keep Team of the Week cards for a rarity rule behind cheaper golds', () => {
  const context = load(['readNumeric', ...COVERAGE]);
  // Live shape (max rating 86): ~240 cheap 81-86 golds from the catalogue
  // sort ahead of every TOTW concept, which costs more.
  const cheap = Array.from({ length: 240 }, (_, i) => ({ id: 'g' + i, definitionId: i + 1,
    rating: 81 + (i % 6), rarityId: 1, solverMarketCost: 300 + i }));
  const totw = Array.from({ length: 6 }, (_, i) => ({ id: 't' + i, definitionId: 1000 + i, rating: 80 + i,
    rarityId: 3, isTotw: true, conceptSpecialKind: 'totw', solverMarketCost: 9000 + i }));
  const tots = { id: 'tots', definitionId: 2000, rating: 85, rarityId: 11, isTots: true,
    conceptSpecialKind: 'tots', solverMarketCost: 9500 };
  const rules = [
    { type: 'player_rarity', op: 'min', count: 1, value: [3], label: 'Team of the Week: Min. 1 Players' },
    { type: 'team_rating', op: 'min', value: [81] },
    { type: 'players_in_squad', op: 'exact', value: [11] },
  ];
  const { selected } = context.selectConceptCandidatesWithCoverage([...cheap, ...totw, tots], {
    limit: 240, requirementsNormalized: rules, squadSlots: [] });
  assert.equal(selected.length, 240);
  assert.ok(selected.filter(p => p.conceptSpecialKind === 'totw').length >= 4, 'TOTW concepts survive the cap');
  assert.ok(!selected.some(p => p.id === 'tots'), 'A TOTW rule does not reserve TOTS cards');

  const group = context.selectConceptCandidatesWithCoverage([...cheap, ...totw, tots], { limit: 240,
    requirementsNormalized: [{ type: 'player_rarity_group', op: 'min', count: 1, value: [44] }], squadSlots: [] });
  assert.ok(group.selected.some(p => p.id === 'tots') && group.selected.some(p => p.isTotw),
    'TOTW or TOTS group reserves both kinds');
  const rare = context.selectConceptCandidatesWithCoverage([...cheap, ...totw], { limit: 240,
    requirementsNormalized: [{ type: 'player_rarity', op: 'min', count: 1, value: [1], label: 'Rare: Min. 1' }], squadSlots: [] });
  assert.ok(!rare.selected.some(p => p.isTotw), 'A rare rule reserves no specials');
});
