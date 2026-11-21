import test from 'node:test';
import assert from 'node:assert/strict';
import { exactPlayerCost, planCostBreakdown } from '../solver/cost-policy.js';
import { buildSolverContext, classifySolverContext, solveSquad, validateSquad } from '../solver/solver.js';
import { planCheapestSquadByPerson } from './experimental/person-group-planner.mjs';
import { planCheapestSquad } from '../solver/exact-planner.js';
import { card, rule, sizeRule, enumerate, objective } from './solver-contract-reference.mjs';
import { bridge, select } from './solver-contract-support.mjs';

test('shared costs preserve positive-price legacy totals and keep tie-breaks separate', () => {
  for (let seed = 0; seed < 100; seed++) {
    const players = Array.from({ length: 11 }, (_, i) => card(seed * 20 + i + 1, {
      concept: i % 3 === 0, rating: 75 + i, solverMarketCost: 200 + seed * 20 + i * 50, solverOwnedValue: seed * 10 + i }));
    const raw = players.reduce((sum, p) => sum + (p.concept ? p.solverMarketCost : p.solverOwnedValue), 0);
    const friction = players.filter(p => p.concept).length * 150;
    const result = planCostBreakdown(players);
    assert.equal(result.rawSpend + result.ownedValue, raw); assert.equal(result.purchaseFriction, friction);
    assert.ok(Math.abs(result.objective - players.reduce((sum, p) => sum + exactPlayerCost(p), 0)) < 1e-7);
    assert.equal(result.rawSpend + result.ownedValue + result.purchaseFriction, raw + friction);
    assert.ok(result.tieBreak > 0);
  }
  for (const p of [card(999, { solverMarketCost: 0 }), card(1000, { isExtinct: true }), card(1001, { priceMeta: { isExtinct: true } })]) {
    assert.equal(exactPlayerCost(p), null); assert.equal(planCostBreakdown([p]).complete, false);
  }
});

test('authoritative family classification handles unsupported shapes and stable transport signatures', () => {
  const base = { requirementsNormalized: [sizeRule(11), rule('team_rating', 'min', 85)], filters: { allowConceptPlayers: true } };
  assert.equal(classifySolverContext(base).family, 'rating_quota');
  assert.equal(classifySolverContext(base).fingerprint, classifySolverContext(JSON.parse(JSON.stringify(base))).fingerprint);
  for (const extra of [{ eligibilityOperation: 'OR' },
    { requirementsNormalized: [sizeRule(11), rule('team_rating', 'max', 85)] },
    { requirementsNormalized: [sizeRule(11), rule('team_rating', 'exact', 85)] },
    { requirementsNormalized: [sizeRule(11), rule('chemistry_points', 'min', 33)] },
    { squadSlots: [{ item: { id: 1 }, isLocked: true }] },
    { squadSlots: [{ item: { id: 1 }, isValid: true }], filters: { preserveOccupiedSlots: true } }]) {
    assert.equal(classifySolverContext({ ...base, ...extra }).family, 'bounded');
  }
  const overflow = classifySolverContext({ requirementsNormalized: [sizeRule(11),
    rule('nation_id', 'min', 8, 1), rule('league_id', 'min', 8, 1), rule('club_id', 'min', 8, 1), rule('player_rarity', 'min', 8, 1)] });
  assert.equal(overflow.reason, 'unsupported_quota_space');
});

test('larger exact pool improves the answer while the heuristic input remains bounded', () => {
  const main = Array.from({ length: 240 }, (_, i) => card(i + 1, { rating: 85, solverMarketCost: 5000 }));
  const extras = Array.from({ length: 11 }, (_, i) => card(i + 1000, { rating: 85, solverMarketCost: 200 }));
  const context = buildSolverContext({ players: main, exactPlannerConceptPool: [...main, ...extras],
    requirementsNormalized: [sizeRule(11), rule('team_rating', 'min', 85)], filters: { allowConceptPlayers: true } });
  const r = solveSquad(context);
  assert.equal(r.solved, true); assert.equal(r.stats.exactPlanner.heuristicPlayerCount, 240);
  assert.equal(r.stats.exactPlanner.plannerPlayerCount, 251); assert.equal(r.stats.costBreakdown.rawSpend, 2200);
  assert.ok(r.solutions[0].every(id => extras.some(p => p.id === id)));
  const byId = new Map();
  const api = bridge(['readNumeric', 'applyConceptRetrySubmitState', 'retrySolveWithConceptCandidates'], {
    callSolveBridge: async input => solveSquad(buildSolverContext(input)),
  });
  return api.retrySolveWithConceptCandidates({ retryCandidates: main, exactPlannerConceptPool: [...main, ...extras],
    players: [], filters: { allowConceptPlayers: true }, requirementsNormalized: context.requirementsNormalized,
    playerById: byId }).then(({ retryResult }) => assert.ok(retryResult.solutions[0].every(id => byId.has(String(id)))));
});

test('bounded families cannot consume the extra exact-only pool', () => {
  const primary = Array.from({ length: 11 }, (_, i) => card(i + 1, { rating: 85, solverMarketCost: 1000 }));
  const extras = Array.from({ length: 11 }, (_, i) => card(i + 100, { rating: 85, solverMarketCost: 200 }));
  const r = solveSquad(buildSolverContext({ players: primary, exactPlannerConceptPool: extras,
    requirementsNormalized: [sizeRule(11), rule('team_rating', 'max', 85)], filters: { allowConceptPlayers: true } }));
  assert.equal(r.solved, true); assert.equal(r.stats.solverFamily.family, 'bounded');
  assert.ok(r.solutions[0].every(id => primary.some(p => p.id === id)));
});

test('thin owned supply receives no unsafe quota credit when rating and overlapping quotas prevent using it all', () => {
  const owned = Array.from({ length: 6 }, (_, i) => card(i + 1,
    { concept: false, rating: 50, leagueId: 77, nationId: 77 }));
  const matches = Array.from({ length: 2 }, (_, i) => card(i + 100,
    { rating: 99, leagueId: 77, nationId: 77, solverMarketCost: 1000 }));
  const other = Array.from({ length: 300 }, (_, i) => card(i + 1000,
    { rating: 99, leagueId: 2, nationId: 2, solverMarketCost: 500 }));
  const rules = [sizeRule(11), rule('team_rating', 'min', 85), rule('league_id', 'min', 7, 77), rule('nation_id', 'min', 7, 77)];
  const selected = select([...other, ...matches], rules);
  assert.equal(selected.filter(p => p.leagueId === 77).length, 2);
  const r = solveSquad(buildSolverContext({ players: [...owned, ...selected], requirementsNormalized: rules,
    filters: { allowConceptPlayers: true } }));
  assert.equal(r.solved, true);
  assert.ok(matches.every(p => r.solutions[0].includes(p.id)));
  assert.equal(r.solutions[0].filter(id => owned.some(p => p.id === id)).length, 5);
});

test('incumbents are revalidated, repriced and rejected when a required item disappears', () => {
  const players = Array.from({ length: 12 }, (_, i) => card(i + 1, { rating: 85, solverMarketCost: 1000 + i * 10 }));
  const requirementsNormalized = [sizeRule(11), rule('team_rating', 'min', 85)];
  const ids = players.slice(0, 11).map(p => p.id);
  const context = { players, requirementsNormalized, filters: { allowConceptPlayers: true }, optimize: { incumbentPlayerIds: ids } };
  const r = solveSquad(buildSolverContext(context));
  assert.equal(r.solved, true); assert.equal(r.stats.costBreakdown.complete, true);
  const changed = players.map((p, i) => ({ ...p, solverMarketCost: i === 0 ? 50000 : p.solverMarketCost }));
  const repriced = solveSquad(buildSolverContext({ ...context, players: changed }));
  const selected = changed.filter(p => repriced.solutions[0].includes(p.id));
  assert.equal(repriced.stats.costBreakdown.rawSpend, selected.reduce((sum, p) => sum + p.solverMarketCost, 0));
  const removed = solveSquad(buildSolverContext({ ...context, players: players.slice(1) }));
  assert.equal(removed.stats.incumbentRejected, 'missing_invalid_or_unpriced');
  assert.equal(validateSquad({ players: players.slice(1), requirementsNormalized }).valid, true);
});

test('person-group experiment matches independent dense-version oracles', () => {
  let seed = 73; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  for (let trial = 0; trial < 60; trial++) {
    const players = Array.from({ length: 12 }, (_, i) => card(trial * 30 + i + 1, {
      databaseId: Math.floor(i / 2) + 1, rating: 75 + Math.floor(random() * 15),
      nationId: 1 + Math.floor(random() * 2), solverMarketCost: 200 + Math.floor(random() * 3000) }));
    const rules = [sizeRule(4), rule('team_rating', 'min', 82), rule('nation_id', 'min', 2, 1)];
    // Exhaustive person-aware oracle, independent of the production rating planner.
    const oracle = enumerate(players, rules, { required: 4 });
    let best = Infinity;
    for (let a = 0; a < 12; a++) for (let b = a + 1; b < 12; b++) for (let c = b + 1; c < 12; c++) for (let d = c + 1; d < 12; d++) {
      const chosen = [players[a], players[b], players[c], players[d]];
      if (new Set(chosen.map(p => p.databaseId)).size !== 4) continue;
      // The independent evaluator checks rating and quota, not production predicates.
      const single = enumerate(chosen, rules, { required: 4 });
      if (single.feasible) best = Math.min(best, objective(chosen, 150));
    }
    const r = planCheapestSquadByPerson({ players, squadSize: 4, ratingTarget: 82,
      quotas: [{ predicate: p => p.nationId === 1, min: 2 }], costOf: exactPlayerCost });
    assert.equal(r?.players ? r.cost : Infinity, best, `Trial ${trial}; unconstrained ${oracle.best?.cost}`);
    if (r?.players) assert.equal(new Set(r.players.map(p => p.databaseId)).size, 4);
  }
});

test('experimental resource exhaustion is explicit and cannot silently enable the route', () => {
  const players = Array.from({ length: 30 }, (_, i) => card(i + 1, { databaseId: Math.floor(i / 3) + 1,
    rating: 75 + i % 15, solverMarketCost: 200 + i * 100 }));
  const r = planCheapestSquadByPerson({ players, squadSize: 7, ratingTarget: 84, costOf: exactPlayerCost, maxRecords: 1 });
  assert.equal(r.timedOut, true); assert.equal(r.termination, 'state_budget');
  const normal = solveSquad(buildSolverContext({ players, requiredPlayers: 7,
    requirementsNormalized: [sizeRule(7), rule('team_rating', 'min', 84)], filters: { allowConceptPlayers: true },
    optimize: { experimentalPersonDp: true } }));
  assert.equal(normal.stats.exactPlanner.personPlannerExperiment, undefined);
});

test('outcomes distinguish state exhaustion and retain validity without stale proof wording', () => {
  const players = Array.from({ length: 30 }, (_, i) => card(i + 1,
    { rating: 80 + i % 10, solverMarketCost: 200 + i * 100 }));
  const r = planCheapestSquad({ players, squadSize: 11, ratingTarget: 85, costOf: exactPlayerCost, maxStates: 0 });
  assert.equal(r.timedOut, true); assert.equal(r.termination, 'state_budget');
  const api = bridge(['attachConceptDiagnostics']);
  const limited = api.attachConceptDiagnostics({ solved: true, stats: { searchOutcome: {
    valid: true, termination: 'completed', proofScope: { kind: 'restricted_pool' }, message: 'lowest cost' } } }, { timedOut: true });
  assert.equal(limited.stats.searchOutcome.valid, true);
  assert.equal(limited.stats.searchOutcome.termination, 'time_budget');
  assert.equal(limited.stats.searchOutcome.proofScope, null);
  assert.match(limited.stats.searchOutcome.message, /not proved/);
});

test('a cheaper plan that is declined cannot prove the returned heuristic squad optimal', () => {
  const players = [...Array.from({ length: 12 }, (_, i) => card(i + 1,
    { concept: false, rating: 85, solverOwnedValue: i === 0 ? 100000 : 1000 })),
    card(999, { rating: 85, solverMarketCost: 900000 })];
  const r = solveSquad(buildSolverContext({ players, requirementsNormalized: [sizeRule(11), rule('team_rating', 'min', 85)],
    filters: { allowConceptPlayers: true, preserveValuableCards: true, conceptSwapMinSaving: 500 } }));
  assert.equal(r.solved, true);
  assert.equal(r.stats.exactPlanner.skipped, 'owned_solution_kept');
  assert.ok(r.stats.exactPlanner.planCost < r.stats.exactPlanner.heuristicCost);
  assert.equal(r.stats.exactPlanner.optimality, undefined);
  assert.equal(r.stats.searchOutcome.proofScope, null);
});
