// Native-parity regressions for the 1.12.6 requirement audit. Each case mirrors
// EA's UTSBCChallengeEntity.isRequirementMet / meetsRequirements contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSolverContext, solveSquad, validateSquad } from '../solver/solver.js';
import { compileConstraintSet } from '../solver/constraint-compiler.js';

const optimize = { restartTimeBudgetMs: 1000, fallbackTimeBudgetMs: 0, refineSolvedSquad: false };
const player = (id, extra = {}) => ({
  id, definitionId: id, rating: 70, rarityId: 0, isSpecial: false,
  nationId: 1, leagueId: 1, teamId: 1, owners: 1,
  isUntradeable: true, isTradeable: false, ...extra,
});
const squad = (n, extra = {}) => Array.from({ length: n }, (_, i) => player(i + 1, extra));
const size = { type: 'players_in_squad', key: -1, op: 'exact', count: 11 };
const solve = (players, rules, extra = {}) => solveSquad(buildSolverContext({
  players, requirementsNormalized: [size, ...rules], optimize, ...extra,
}));
const tradability = (value) => ({
  type: 'player_tradability', keyName: 'PLAYER_TRADABILITY', op: 'min', count: 11, value: [value],
});

test('numeric tradability follows EA encoding: 0 = tradable, 1 = untradeable', () => {
  const tradables = squad(11, { isTradeable: true, isUntradeable: false });
  const untradeables = squad(11);
  assert.equal(solve(untradeables, [tradability(0)]).solved, false);
  assert.equal(solve(tradables, [tradability(0)]).solved, true);
  assert.equal(solve(untradeables, [tradability(1)]).solved, true);
  assert.equal(solve(tradables, [tradability(1)]).solved, false);
});

test('a market concept counts as tradable for ownership requirements', () => {
  const players = [...squad(10), player(99, { concept: true, isConcept: true, isTradeable: false, isUntradeable: true })];
  const result = solve(players, [{ type: 'player_tradability', op: 'min', count: 11, value: ['untradeable'] }],
    { filters: { allowConceptPlayers: true } });
  assert.equal(result.solved, false);
});

test('combined requirements need the same player to match every component', () => {
  const players = [
    player(1, { nationId: 1, leagueId: 1 }), player(2, { nationId: 2, leagueId: 99 }),
    ...Array.from({ length: 10 }, (_, i) => player(i + 3, { nationId: 3, leagueId: 3 })),
  ];
  const combined = [
    { type: 'nation_id', keyName: 'NATION_ID', op: 'min', count: 1, value: [1], groupId: 'g1', requirementIndex: 0 },
    { type: 'league_id', keyName: 'LEAGUE_ID', op: 'min', count: 1, value: [99], groupId: 'g1', requirementIndex: 0 },
  ];
  assert.equal(solve(players, combined).solved, false);
  const withMatch = [...players, player(50, { nationId: 1, leagueId: 99 })];
  const solved = solve(withMatch, combined);
  assert.equal(solved.solved, true);
  assert.ok(solved.solutions[0].includes(50));
});

test('combined requirements with unsupported components stay unsupported', () => {
  const compiled = compileConstraintSet([
    { type: 'nation_id', op: 'min', count: 1, value: [1], groupId: 'g' },
    { key: 41, keyName: 'PLAYER_ATTRIBUTE', op: 'min', count: 1, value: [80], groupId: 'g' },
  ]);
  assert.equal(compiled.constraints.length, 0);
  assert.equal(compiled.unsupportedRules.length, 1);
});

test('challenge-level OR accepts a squad meeting one alternative', () => {
  const players = squad(11, { nationId: 1, leagueId: 1 });
  const rules = [
    { type: 'nation_id', op: 'min', count: 11, value: [1], requirementIndex: 0, eligibilityOperation: 'OR' },
    { type: 'league_id', op: 'min', count: 11, value: [99], requirementIndex: 1, eligibilityOperation: 'OR' },
  ];
  const result = solve(players, rules);
  assert.equal(result.solved, true);
  assert.equal(result.stats.eligibilityOperation, 'OR');
  const andRules = rules.map((rule) => ({ ...rule, eligibilityOperation: 'AND' }));
  assert.equal(solve(players, andRules).solved, false);
  // Fullness stays mandatory under OR.
  assert.equal(validateSquad({ players: players.slice(0, 10), requirementsNormalized: [size, ...rules] }).valid, false);
  assert.equal(validateSquad({ players, requirementsNormalized: [size, ...rules] }).valid, true);
});

test('a counted minimum OVR is a quota, not a pool-wide gate', () => {
  const players = [player(1, { rating: 85 }), ...Array.from({ length: 12 }, (_, i) => player(i + 2))];
  const result = solve(players, [{ type: 'player_min_ovr', op: 'min', count: 1, value: [85] }]);
  assert.equal(result.solved, true);
  assert.ok(result.solutions[0].includes(1));
});

test('first-owner target is read from the value and requires owners === 1', () => {
  const rule = { type: 'first_owner_players_count', keyName: 'FIRST_OWNER_PLAYERS_COUNT', op: 'min', count: -1, value: [11] };
  assert.equal(solve(squad(11, { owners: 2 }), [rule]).solved, false);
  assert.equal(solve(squad(11, { owners: 0 }), [rule]).solved, false);
  assert.equal(solve(squad(11, { owners: 1 }), [rule]).solved, true);
  const explicit = { ...rule, count: 11, value: [11] };
  assert.equal(solve(squad(11, { owners: 0 }), [explicit]).solved, false);
});

test('legend requirements are evaluated and trophy requirements fail closed', () => {
  const legends = { type: 'legend_count', keyName: 'LEGEND_COUNT', op: 'min', count: -1, value: [1] };
  assert.equal(solve(squad(11), [legends]).solved, false);
  const withLegend = [...squad(10), player(77, { leagueId: 2118, teamId: 112658 })];
  assert.equal(solve(withLegend, [legends]).solved, true);
  assert.throws(() => solve(squad(11), [{ type: 'num_trophy_required', op: 'min', count: 1, value: [1] }]),
    /Unsupported SBC requirements/);
});

test('malformed identity requirements are rejected instead of passing', () => {
  assert.throws(() => solve(squad(11), [{ type: 'nation_id', op: 'min', count: 1, value: [] }]),
    /Incomplete SBC requirement data/);
});

test('maximum-zero quotas are enforced', () => {
  const players = [...squad(11, { rarityId: 1 }), ...Array.from({ length: 11 }, (_, i) => player(i + 30, { nationId: 5 }))];
  const result = solve(players, [{ type: 'nation_id', op: 'max', count: 0, value: [1] }]);
  assert.equal(result.solved, true);
  const chosen = new Set(result.solutions[0].map(String));
  assert.ok(players.filter((p) => p.nationId === 1).every((p) => !chosen.has(String(p.id))));
  assert.equal(solve(squad(11), [{ type: 'nation_id', op: 'max', count: 0, value: [1] }]).solved, false);
});

test('a locked item keeps its actual slot during chemistry validation', () => {
  const positions = ['CM', 'CDM', 'GK', 'CB', 'CB', 'RB', 'LB', 'ST', 'RW', 'LW', 'CAM'];
  const players = positions.map((pos, i) => player(i + 1, {
    preferredPositionName: i === 1 ? 'CM' : pos,
    alternativePositionNames: i === 0 ? ['CM', 'CDM'] : [i === 1 ? 'CM' : pos],
  }));
  const squadSlots = positions.map((positionName, index) => ({ index, positionName,
    ...(index === 0 ? { item: players[0], isLocked: true, isEditable: false, isValid: true } : { isEditable: true }) }));
  const result = solve(players, [{ type: 'chemistry_points', op: 'min', count: 33 }], { squadSlots });
  if (result.solved) assert.equal(String(result.solutionSlots[0].fieldSlotToPlayerId[0]), '1');
  assert.equal(result.solved, false);
});

test('an excluded locked item is kept, not forgotten', () => {
  const players = squad(12);
  const result = solve(players, [], { filters: { excludedPlayerIds: [1] },
    squadSlots: [{ index: 0, item: players[0], isLocked: true, isEditable: false, isValid: true }] });
  assert.equal(result.solved, true);
  assert.ok(result.solutions[0].map(String).includes('1'));
});

test('validateSquad rejects reconciled squads that break ownership requirements', () => {
  const players = [...squad(10), player(99, { isTradeable: true, isUntradeable: false })];
  const rules = [size, tradability(1)];
  const verdict = validateSquad({ players, requirementsNormalized: rules });
  assert.equal(verdict.valid, false);
  assert.equal(verdict.submitReady, false);
  assert.equal(validateSquad({ players: squad(11), requirementsNormalized: rules }).submitReady, true);
});

test('purchase plans minimise new coins, not concept count, when every price is known', () => {
  const concept = (id, extra) => player(id, { id: 'concept:' + id, concept: true, isConcept: true, ...extra });
  const players = [...squad(11),
    concept(900, { nationId: 99, leagueId: 50, teamId: 900, solverMarketCost: 12000 }),
    concept(901, { nationId: 99, teamId: 901, solverMarketCost: 500 }),
    concept(902, { leagueId: 50, teamId: 902, solverMarketCost: 500 })];
  const result = solve(players, [
    { type: 'nation_id', op: 'min', count: 1, value: [99] },
    { type: 'league_id', op: 'min', count: 1, value: [50] },
  ], { filters: { allowConceptPlayers: true }, optimize: { restartTimeBudgetMs: 2000 } });
  assert.equal(result.solved, true);
  const concepts = result.solutions[0].filter((id) => String(id).startsWith('concept:')).sort();
  assert.deepEqual(concepts, ['concept:901', 'concept:902']);
});
