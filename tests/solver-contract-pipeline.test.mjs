import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSolverContext, solveSquad } from '../solver/solver.js';
import { card, rule, sizeRule, validate } from './solver-contract-reference.mjs';
import { bridge, coverageNames } from './solver-contract-support.mjs';

// Network/discovery and the worker transport are controlled boundaries. Page
// orchestration, selection, retry payloads, readiness and the solver are real.
function pipeline({ owned = [], concepts = [], pricesUnavailable = false, expandedOnly = false, filters = {}, authoritativeFamily = false,
  rules = [sizeRule(11), rule('team_rating', 'min', 82)], eligibilityOperation = null,
  changePersonaAtSolve = null, changePersonaAtDiscovery = false, r2Concepts = concepts, nativeConcepts = concepts } = {}) {
  const stats = { discoveries: [], enrichments: [], solverInputs: [] };
  let epoch = 1;
  const fresh = list => structuredClone(list.filter(p => !owned.some(o => o.definitionId === p.definitionId)))
    .map(p => ({ ...p, solverMarketCost: null, marketPrice: null }));
  const allowed = f => f.allowConceptPlayers && !f.onlyStorage;
  const api = bridge([...coverageNames, 'summarizeConceptPriceCandidate', 'summarizeConceptPriceSelection',
    'attachConceptDiagnostics', 'applyConceptRetrySubmitState', 'buildConceptRetryDiagnostics', 'retrySolveWithConceptCandidates',
    'sumOwnedConsumptionValue', 'solveWithConceptFallback'], {
    getPriceActionContext: () => ({ key: 'pipeline-persona', epoch }),
    isPriceActionContextCurrent: context => context.epoch === epoch,
    callSolveBridge: async payload => {
      stats.solverInputs.push(structuredClone(payload));
      const result = solveSquad(buildSolverContext(payload));
      if (stats.solverInputs.length === changePersonaAtSolve) epoch++;
      return result;
    },
    fetchR2ConceptCandidatesForSolve: async ({ filters, expectedFamily }) => {
      if (expandedOnly) return { candidates: [], diagnostics: { skippedReason: 'bridge_error', error: 'Simulated first provider failure' } };
      if (allowed(filters)) stats.discoveries.push('fast');
      if (changePersonaAtDiscovery) epoch++;
      return { candidates: allowed(filters) ? fresh(r2Concepts) : [], diagnostics: authoritativeFamily ? { solverFamily: expectedFamily } : {} };
    },
    fetchConceptCandidatesForSolve: async ({ filters }) => {
      if (allowed(filters)) stats.discoveries.push('expanded');
      return { candidates: allowed(filters) ? fresh(nativeConcepts) : [], diagnostics: {} };
    },
    attachPriceMetaToConceptCandidates: async list => {
      stats.enrichments.push(list.map(p => p.definitionId));
      for (const p of list) {
        const original = concepts.find(c => c.definitionId === p.definitionId);
        p.solverMarketCost = pricesUnavailable ? null : original.solverMarketCost;
        p.marketPrice = p.solverMarketCost;
      }
      return { requested: list.length, priced: pricesUnavailable ? 0 : list.length, missing: pricesUnavailable ? list.length : 0, extinct: 0 };
    },
    attachOwnedConsumptionValues: async () => {},
  });
  const byId = new Map(owned.map(p => [String(p.id), p]));
  return { stats, rules, byId, run: async () => api.solveWithConceptFallback({ payload: { _cacheRevision: 'frozen-contract', eligibilityOperation },
    players: owned, requirements: [], requirementsNormalized: rules, requiredPlayers: 11, squadSlots: [],
    filters: { allowConceptPlayers: true, preserveValuableCards: false, ...filters }, playerById: byId }) };
}
const concepts = () => Array.from({ length: 11 }, (_, i) => card(100 + i, { rating: 83, solverMarketCost: 700 }));
const owned = n => Array.from({ length: n }, (_, i) => card(1 + i, { concept: false, rating: n === 11 ? 83 : 80 }));
for (const [mode, count] of [['generation', 0], ['completion', 4]]) {
  test(`page pipeline | ${mode} | real retry solver receives the discovered, priced choices`, async () => {
    const f = pipeline({ owned: owned(count), concepts: concepts() });
    const result = await f.run();
    assert.equal(result.solved, true); assert.ok(f.stats.solverInputs.length >= 2);
    const input = f.stats.solverInputs.at(-1), ids = new Set(result.solutions[0].map(String));
    assert.equal(validate(input.players.filter(p => ids.has(String(p.id))), f.rules).valid, true);
    assert.ok(input.players.some(p => p.isConcept && p.solverMarketCost === 700));
    assert.equal(input._cacheRevision, 'frozen-contract');
    assert.equal(result.submitReady, false); assert.equal(result.requiresConcepts, true);
    assert.ok(result.solutions[0].every(id => f.byId.has(String(id))), 'Retry omitted identities needed by the apply path');
  });
}
test('page pipeline | a ready owned squad causes no concept discovery when protection is off', async () => {
  const f = pipeline({ owned: owned(11), concepts: concepts(), pricesUnavailable: true });
  const result = await f.run();
  assert.equal(result.solved, true); assert.equal(f.stats.discoveries.length, 0); assert.equal(f.stats.enrichments.length, 0);
});

test('page pipeline | a rejected native seed expands once and reuses the same metadata budget', async () => {
  const rules = [sizeRule(11), rule('team_rating', 'min', 82)], pool = concepts(), budgets = [], inputs = [];
  const api = bridge([...coverageNames, 'summarizeConceptPriceCandidate', 'summarizeConceptPriceSelection',
    'attachConceptDiagnostics', 'applyConceptRetrySubmitState', 'buildConceptRetryDiagnostics', 'retrySolveWithConceptCandidates',
    'sumOwnedConsumptionValue', 'solveWithConceptFallback'], {
    callSolveBridge: async input => { inputs.push(input); return solveSquad(buildSolverContext(input)); },
    fetchR2ConceptCandidatesForSolve: async options => {
      budgets.push(options.nativeBudget);
      return options.skipSeed ? { candidates: pool, diagnostics: { seed: { used: false } } }
        : { candidates: pool.slice(0, 2), diagnostics: { seed: { used: true, verified: 2,
          provisionalPoolSize: 240, incumbentPlayerIds: pool.slice(0, 2).map(p => p.id) } } };
    },
    attachPriceMetaToConceptCandidates: async list => ({ priced: list.length }),
    fetchConceptCandidatesForSolve: async () => { throw Error('Bulk R2 should suffice'); },
  });
  const result = await api.solveWithConceptFallback({ players: [], payload: {}, requirementsNormalized: rules,
    requiredPlayers: 11, squadSlots: [], filters: { allowConceptPlayers: true }, playerById: new Map() });
  assert.equal(result.solved, true); assert.equal(budgets.length, 2); assert.equal(budgets[0], budgets[1]);
  assert.equal(inputs[1].exactPlannerConceptPool.length, 0);
  assert.equal(inputs[1].solverCoverage.verifiedFraction, null);
  assert.equal(inputs[1].solverCoverage.seed.verified, 2);
  assert.equal(result.submitReady, false);
});

test('page pipeline | the same explicit OR operation reaches the owned and concept solver stages', async () => {
  const rules = [sizeRule(11), rule('nation_id', 'min', 11, 1), rule('league_id', 'min', 11, 99)];
  for (const count of [0, 11]) {
    const f = pipeline({ owned: owned(count), concepts: concepts(), rules, eligibilityOperation: 'OR' });
    const result = await f.run();
    assert.equal(result.solved, true);
    assert.ok(f.stats.solverInputs.every(input => input.eligibilityOperation === 'OR'));
    assert.equal(result.stats.solverFamily.family, 'bounded');
  }
});
test('page pipeline | valuable-card protection can intentionally choose a cheaper purchase plan', async () => {
  const players = owned(11).map(p => ({ ...p, solverOwnedValue: 5000 }));
  const f = pipeline({ owned: players, concepts: concepts(), filters: { preserveValuableCards: true, conceptSwapMinSaving: 5000 } });
  const result = await f.run();
  assert.equal(result.solved, true); assert.ok(result.stats.conceptCount > 0);
  assert.ok(result.conceptValueSwap.ownedValue - result.conceptValueSwap.planCost >= 5000);
});

test('page pipeline | a persona change during a value-swap retry cannot return the previous owned squad', async () => {
  for (const race of [{ changePersonaAtSolve: 2 }, { changePersonaAtDiscovery: true }]) {
    const f = pipeline({ owned: owned(11).map(p => ({ ...p, solverOwnedValue: 5000 })), concepts: concepts(),
      filters: { preserveValuableCards: true, conceptSwapMinSaving: 5000 }, ...race });
    await assert.rejects(f.run, /persona changed/);
  }
});

test('page pipeline | disabling protection clears stale owned valuations in a thin club', async () => {
  const f = pipeline({ owned: owned(4).map(p => ({ ...p, solverOwnedValue: 50000 })), concepts: concepts(),
    filters: { preserveValuableCards: false } });
  const result = await f.run();
  assert.equal(result.solved, true);
  assert.equal(result.stats.costBreakdown.ownedValue, 0);
  assert.equal(result.stats.costBreakdown.rawSpend, 7 * 700);
});

test('page pipeline | protection accepts the exact saving margin and rejects the next coin', async () => {
  for (const margin of [1650, 1651]) {
    const f = pipeline({ owned: owned(11).map(p => ({ ...p, solverOwnedValue: 1000 })), concepts: concepts(),
      filters: { preserveValuableCards: true, conceptSwapMinSaving: margin } });
    const result = await f.run();
    assert.equal(result.solved, true);
    assert.equal(result.stats.conceptCount > 0, margin === 1650);
    if (margin === 1650) {
      assert.equal(result.conceptValueSwap.ownedValue - result.conceptValueSwap.planCost, margin);
      assert.equal(result.stats.costBreakdown.rawSpend, 7700);
      assert.equal(result.stats.costBreakdown.purchaseFriction, 1650);
      assert.equal(result.stats.costBreakdown.tieBreak, 0);
    }
  }
});

test('page pipeline | zero and extinct quotes cannot justify spending instead of an owned squad', async () => {
  for (const extra of [{ solverMarketCost: 0 }, { isExtinct: true }]) {
    const f = pipeline({ owned: owned(11).map(p => ({ ...p, solverOwnedValue: 5000 })),
      concepts: concepts().map(p => ({ ...p, ...extra })),
      filters: { preserveValuableCards: true, conceptSwapMinSaving: 5000 } });
    const result = await f.run();
    assert.equal(result.solved, true); assert.equal(result.stats.conceptCount, 0);
    assert.equal(result.stats.costBreakdown.rawSpend, 0);
  }
});

test('page pipeline | a matched family sends the larger pool only to the exact planner', async () => {
  const f = pipeline({ concepts: Array.from({ length: 380 }, (_, i) => card(1000 + i,
    { rating: 83, solverMarketCost: 700 + i })), authoritativeFamily: true });
  const result = await f.run(), input = f.stats.solverInputs.at(-1);
  assert.equal(result.solved, true);
  assert.equal(input.players.length, 240);
  assert.equal(input.exactPlannerConceptPool.length, 380);
  assert.equal(result.stats.exactPlanner.plannerPlayerCount, 380);
  assert.equal(result.stats.solverFamily.family, 'rating_quota');
});
for (const setting of ['allowConceptPlayers', 'onlyStorage']) {
  test(`page pipeline | ${setting} restriction cannot be bypassed by fallback`, async () => {
    const f = pipeline({ concepts: concepts(), filters: { [setting]: setting === 'onlyStorage' } });
    const result = await f.run();
    assert.equal(result.solved, false); assert.equal(f.stats.discoveries.length, 0);
  });
}
test('page pipeline | an expanded fallback uses the real solver after first-source failure', async () => {
  const f = pipeline({ owned: owned(4), concepts: concepts(), expandedOnly: true });
  const result = await f.run();
  assert.equal(result.solved, true); assert.ok(f.stats.discoveries.includes('expanded'));
  assert.equal(result.submitReady, false);
});

test('page pipeline | expanded native results retain the verified R2 cards needed for a joint solution', async () => {
  const pool = concepts();
  const f = pipeline({ concepts: pool, r2Concepts: pool.slice(0, 7), nativeConcepts: pool.slice(7), authoritativeFamily: true });
  const result = await f.run(), input = f.stats.solverInputs.at(-1);
  assert.equal(result.solved, true);
  assert.ok(f.stats.discoveries.includes('expanded'));
  assert.equal(input.exactPlannerConceptPool.length, 11);
  assert.ok(pool.every(p => input.players.some(c => c.definitionId === p.definitionId)));
});
test('page pipeline | unpriced exploration remains explicitly unpriced and non-submittable', async () => {
  const f = pipeline({ concepts: concepts(), pricesUnavailable: true });
  const result = await f.run();
  assert.equal(result.solved, true);
  assert.ok(result.stats.solvedValue.conceptPriceMissingCount > 0);
  assert.equal(result.submitReady, false);
});
test('page pipeline | quote enrichment happens before selection of the cheapest identities', async () => {
  const pool = Array.from({ length: 241 }, (_, i) => card(1000 + i, { rating: 83, solverMarketCost: i === 240 ? 200 : 1000 }));
  const f = pipeline({ concepts: pool }); const result = await f.run();
  assert.equal(result.solved, true);
  assert.ok(f.stats.enrichments.some(ids => ids.length === 241));
  assert.ok(result.solutions[0].map(String).includes(pool.at(-1).id));
});

test('page pipeline | one overall deadline bounds a non-emitting solve transport', async () => {
  const api = bridge(['readNumeric', 'attachConceptDiagnostics', 'solveWithConceptFallback'], {
    callSolveBridge: () => new Promise(() => {}),
  });
  const start = Date.now();
  const result = await api.solveWithConceptFallback({ players: [], filters: {}, requirementsNormalized: [], timeoutMs: 1000 });
  assert.equal(result.solved, false); assert.equal(result.conceptDiagnostics.skippedReason, 'solve_time_budget');
  assert.ok(Date.now() - start < 3000);
});
