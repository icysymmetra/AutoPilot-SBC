import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildSolverContext, solveSquad, validateSquad } from '../solver/solver.js';
import { decodeFutggPrices } from '../page/futgg-prices.js';
import { validate, spend, isConcept } from './solver-contract-reference.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = path.join(REPO, 'tests/fixtures/solver-contract');
export const fixture = name => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
export const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
export function verifyFixtures() {
  const provenance = fixture('provenance.json');
  for (const record of provenance.files) {
    const bytes = fs.readFileSync(path.join(FIXTURES, record.file));
    assert.equal(bytes.length, record.bytes, record.file);
    assert.equal(sha(bytes), record.sha256, record.file);
  }
  return provenance;
}
export function solve(input, extra = {}) {
  const required = input.required ?? input.rules.find(r => r.type === 'players_in_squad')?.count ?? 11;
  const options = { players: input.players, requirementsNormalized: input.rules, squadSlots: input.slots ?? [], requiredPlayers: required,
    eligibilityOperation: input.eligibilityOperation ?? null,
    filters: { allowConceptPlayers: true, excludeSpecial: true, ...input.filters, ...extra.filters },
    optimize: { ...input.optimize, ...extra.optimize } };
  const result = solveSquad(buildSolverContext(options));
  const byId = new Map(input.players.map(p => [String(p.id), p]));
  const ids = result.solutions?.[0] ?? [];
  assert.ok(ids.filter(id => id != null).every(id => byId.has(String(id))), 'Solver invented a player outside the input pool');
  const chosen = ids.filter(id => id != null).map(id => byId.get(String(id)));
  return { result, chosen, spend: spend(chosen), conceptCount: chosen.filter(isConcept).length,
    reference: validate(chosen, input.rules, { required, formation: input.slots ?? [], eligibilityOperation: input.eligibilityOperation ?? 'AND' }),
    production: validateSquad({ ...options, players: chosen }) };
}
export function assertValid(answer, message = 'Expected a valid squad') {
  assert.equal(answer.result.solved, true, message);
  assert.equal(answer.reference.valid, true, `${message}: independent failures ${answer.reference.failures.join(', ')}`);
  assert.equal(answer.production.valid, true, `${message}: production validation disagrees`);
  assert.equal(answer.chosen.length, answer.result.stats.squadSize);
}
export function bridge(names, globals = {}) {
  const source = fs.readFileSync(path.join(REPO, 'page/ea-data-bridge.js'), 'utf8');
  const context = vm.createContext({ Map, Set, Date, setTimeout, clearTimeout, console: { log() {} }, ...globals });
  for (const name of names) {
    const start = source.indexOf(`  const ${name} =`);
    assert.ok(start >= 0, `Production seam changed: ${name}. Update the loader, not the assertion.`);
    const next = /\n  const /g; next.lastIndex = start + 1;
    vm.runInContext(source.slice(start, next.exec(source)?.index ?? source.length) + `\nthis.${name}=${name};`, context, { timeout: 1000 });
  }
  return context;
}
export const coverageNames = ['readNumeric', 'readRequirementNumber', 'CONCEPT_COVERAGE_RESERVE_MAX', 'CONCEPT_POSITION_RESERVE', 'toValueList',
  'buildConceptCoverageProfiles', 'selectConceptCandidatesWithCoverage', 'comparePricedConceptCandidates'];
export function select(pool, rules, formation = [], limit = 240) {
  const api = bridge(coverageNames);
  return Array.from(api.selectConceptCandidatesWithCoverage(pool.slice().sort(api.comparePricedConceptCandidates),
    { limit, requirementsNormalized: rules, squadSlots: formation }).selected);
}
export const positionName = id => new Map([[0,'GK'],[3,'RB'],[5,'CB'],[7,'LB'],[10,'CDM'],[12,'RM'],[14,'CM'],[16,'LM'],[18,'CAM'],[21,'CF'],[23,'RW'],[25,'ST'],[27,'LW']]).get(id);
export function rawSnapshot(platform = 'console') {
  const index = fixture('r2/player-prices-index.json');
  const quotes = decodeFutggPrices(index, fixture(`r2/player-prices-${platform === 'pc' ? 'pc' : 'ps5'}-dyn.json`), platform);
  const pool = fixture('r2/streamlined-pool.json'), ids = [index.id0];
  for (const delta of index.d) ids.push(ids.at(-1) + delta);
  assert.equal(ids.length, pool.n); assert.equal(ids[0], pool.id0); assert.equal(ids.at(-1), pool.idn);
  for (const value of Object.values(pool).filter(Array.isArray)) assert.equal(value.length, pool.n);
  return { index, quotes, pool, ids };
}
export function snapshotCandidates(platform = 'console') {
  const { quotes, pool, ids } = rawSnapshot(platform);
  const labels = new Map(fixture('r2/rarity-labels.json').map(r => [r.eaId, r.name]));
  // Test-only proposed adapter. This does not assert that provider r is an EA
  // rareflag. Rarity tests exercise that ambiguity through the actual normalizer.
  return ids.map((definitionId, i) => {
    const quote = quotes.get(String(definitionId));
    return { id: `concept:${definitionId}`, definitionId, conceptId: definitionId, rating: pool.o[i], rarityId: pool.r[i],
      rarityName: labels.get(pool.r[i]) ?? null, nationId: pool.nat[i], leagueId: pool.lg[i], teamId: pool.cl[i],
      preferredPositionName: positionName(pool.pos[i]), alternativePositionNames: [positionName(pool.pos[i])],
      isSpecial: pool.r[i] > 1, concept: true, isConcept: true, isOwned: false, owners: 2,
      isTradeable: true, tradable: true, isUntradeable: false, solverMarketCost: quote.price,
      priceMeta: quote, isExtinct: quote.isExtinct, _availability: quote.availability };
  }).filter(p => p._availability === 'available' && p.solverMarketCost > 0);
}
