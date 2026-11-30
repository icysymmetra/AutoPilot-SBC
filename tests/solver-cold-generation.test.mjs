import test from 'node:test';
import assert from 'node:assert/strict';
import { bridge, coverageNames } from './solver-contract-support.mjs';
import { card, rule, sizeRule, slots, validate, spend } from './solver-contract-reference.mjs';
import { buildSolverContext, solveSquad, classifySolverContext } from '../solver/solver.js';
import { FUT_POSITION_IDS } from '../page/futgg-catalogue.js';

const rules = [sizeRule(11), rule('club_id', 'min', 1, [112172, 191]), rule('same_club_count', 'min', 3),
  rule('nation_count', 'max', 4), rule('chemistry_points', 'min', 14)];
const formation = slots(['GK', 'LB', 'CB', 'CB', 'RB', 'CM', 'CM', 'CM', 'LW', 'ST', 'RW']);
const witness = formation.map((slot, i) => card(9000 + i, { rating: 60, leagueId: 80, nationId: 4,
  teamId: i < 3 ? 191 : 1000 + i, preferredPositionName: slot.positionName,
  alternativePositionNames: [slot.positionName], solverMarketCost: 200, databaseId: 9000 + i }));

test('low chemistry may leave cheap players out of position instead of buying a perfect-position squad', () => {
  const cheap = ['GK', 'CM', 'CM', 'CM', 'ST', 'CM', 'CM', 'CM', 'CM', 'CM', 'CM'].map((position, i) =>
    card(i + 1, { rating: 60, leagueId: 80, nationId: 4, teamId: i < 3 ? 191 : 1000 + i,
      preferredPositionName: position, alternativePositionNames: [position], solverMarketCost: 200 }));
  const alternatives = Array.from({ length: 99 }, (_, i) => card(100 + i, { rating: 80, leagueId: 19, nationId: 18,
    teamId: 2000 + i, preferredPositionName: formation[i % 11].positionName,
    alternativePositionNames: [formation[i % 11].positionName], solverMarketCost: 1000 }));
  assert.equal(validate(cheap, rules, { formation }).valid, true, 'The cheap 15-chemistry witness satisfies the actual 14 requirement');
  const pool = [...cheap, ...alternatives], byId = new Map(pool.map(p => [String(p.id), p]));
  const result = solveSquad(buildSolverContext({ players: pool, requirementsNormalized: rules, squadSlots: formation,
    filters: { allowConceptPlayers: true }, optimize: { restartTimeBudgetMs: 1500 } }));
  const selected = result.solutions[0].filter(id => id != null).map(id => byId.get(String(id)));
  console.log(JSON.stringify({ spend: spend(selected), witness: spend(cheap), chemistry: result.stats?.chemistry, planner: result.stats?.exactPlanner }));
  assert.equal(result.solved, true); assert.equal(validate(selected, rules, { formation }).valid, true);
  assert.ok(spend(selected) <= spend(cheap), 'A valid cheap squad exists; requiring every player in position overpays for chemistry');
});

test('cold concept generation verifies a cheap provisional squad before checking hundreds of unused cards', async () => {
  assert.equal(validate(witness, rules, { formation }).valid, true);
  const pool = [...witness, ...Array.from({ length: 349 }, (_, i) => card(10000 + i,
    { rating: 80, nationId: 18, leagueId: 19, teamId: 2000 + i, solverMarketCost: 10000 }))];
  const rows = pool.map(p => ({ definitionId: p.definitionId, rating: p.rating, providerRarityCode: 0,
    preferredPositionId: FUT_POSITION_IDS[p.preferredPositionName], nationId: p.nationId, leagueId: p.leagueId,
    teamId: p.teamId, solverMarketCost: p.solverMarketCost }));
  let nativeRequests = 0, firstConceptSolveRequests = null;
  const nativeIds = new Set(), byDefinition = new Map(pool.map(p => [p.definitionId, p]));
  const names = [...new Set([...coverageNames, 'getConceptPlayerName', 'inferConceptIsSpecial', 'POSITION_ID_NAME_FALLBACK',
    'resolvePositionNameForSolver', 'unwrapConceptSearchItem', 'readConceptPositionId', 'readConceptPositionIds',
    'normalizeConceptPlayerForSolver', 'normalizeConceptSearchResponse', 'nativeConceptMetadataCache',
    'nativeConceptMetadataState', 'hydrateExactConceptCandidates', 'fetchR2ConceptCandidatesForSolve',
    'summarizeConceptPriceCandidate', 'summarizeConceptPriceSelection', 'attachConceptDiagnostics',
    'applyConceptRetrySubmitState', 'buildConceptRetryDiagnostics', 'retrySolveWithConceptCandidates',
    'sumOwnedConsumptionValue', 'solveWithConceptFallback'])];
  const api = bridge(names, {
    window: { UTItemSearchViewModel: class { searchCriteria = {}; } },
    getPositionName: id => Object.entries(FUT_POSITION_IDS).find(([, value]) => value === id)?.[0] ?? null,
    getPlayerQualityBucket: p => p.rating >= 75 ? 'gold' : p.rating >= 65 ? 'silver' : 'bronze',
    getPriceActionContext: () => ({ key: 'cold-persona:console', epoch: 1 }), isPriceActionContextCurrent: () => true,
    services: { Item: { searchConceptItems: criteria => {
      nativeRequests++;
      return { items: criteria.defId.map(id => {
        nativeIds.add(id); const p = byDefinition.get(id);
        return { id, definitionId: id, databaseId: p.databaseId ?? id, assetId: id, rating: p.rating, rareflag: 0,
          preferredPosition: FUT_POSITION_IDS[p.preferredPositionName], possiblePositions: p.alternativePositionNames.map(n => FUT_POSITION_IDS[n]),
          nationId: p.nationId, leagueId: p.leagueId, teamId: p.teamId };
      }) };
    } } },
    observeConceptMarketRequest: async factory => ({ data: factory(), success: true }),
    callFutggPlayersBridge: async input => ({ rows, diagnostics: {}, solverFamily: classifySolverContext(input) }),
    filterPlayersBySolverPoolSettings: players => ({ filteredPlayers: players, poolFilters: {} }),
    attachPriceMetaToConceptCandidates: async players => {
      for (const p of players) p.solverMarketCost = byDefinition.get(p.definitionId).solverMarketCost;
      return { requested: players.length, priced: players.length, missing: 0 };
    },
    fetchConceptCandidatesForSolve: async () => { throw Error('No native profile expansion is needed for this witness'); },
    callSolveBridge: async input => {
      if (input.players?.some(p => p.isConcept) && firstConceptSolveRequests == null) firstConceptSolveRequests = nativeRequests;
      return solveSquad(buildSolverContext(input));
    },
  });
  const statuses = [];
  const result = await api.solveWithConceptFallback({ players: [], payload: {}, requirementsNormalized: rules,
    requiredPlayers: 11, squadSlots: formation, filters: { allowConceptPlayers: true }, playerById: new Map(),
    onStatus: update => statuses.push(update.label) });
  assert.ok(statuses.includes('Building squad with concept players...'));
  assert.ok(statuses.every(label => !/fut\.?gg|r2\./i.test(label)), 'User-facing solve statuses must not disclose provider names');
  const chosen = result.solutions[0].filter(id => id != null).map(id => byDefinition.get(Number(String(id).replace('concept:', ''))));
  assert.equal(result.solved, true); assert.equal(validate(chosen, rules, { formation }).valid, true);
  assert.ok(spend(chosen) <= spend(witness));
  assert.ok(chosen.every(p => nativeIds.has(p.definitionId)), 'Every returned concept must be natively verified');
  assert.ok(nativeRequests <= 2, 'The seed must not hydrate unused discovery candidates');
  assert.equal(result.stats.searchOutcome.proofScope, null);
  console.log(JSON.stringify({ firstConceptSolveRequests, totalMetadataRequests: nativeRequests, verifiedDefinitions: nativeIds.size, spend: spend(chosen) }));
  assert.ok(firstConceptSolveRequests <= 2, `Cold preparation made ${firstConceptSolveRequests} sequential metadata requests before trying the known valid cheap squad`);
});
