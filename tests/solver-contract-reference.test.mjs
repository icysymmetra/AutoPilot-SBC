import test from 'node:test';
import assert from 'node:assert/strict';
import { card, rule, sizeRule, rating, slots, chemistry, validate, enumerate, spend } from './solver-contract-reference.mjs';

test('reference | rating uses adjusted average and native-style rounding', () => {
  assert.equal(rating([card(1, { rating: 84 }), card(2, { rating: 80 })]), 83);
  assert.equal(rating(Array.from({ length: 11 }, (_, i) => card(i, { rating: 85 }))), 85);
});
test('reference | enumeration proves a hand-calculated acquisition optimum', () => {
  const players = [card(1, { concept: false }), card(2, { solverMarketCost: 300 }), card(3, { solverMarketCost: 500 })];
  const result = enumerate(players, [sizeRule(2)], { required: 2 });
  assert.equal(result.visited, 3); assert.equal(result.best.cost, 300);
  assert.deepEqual(new Set(result.best.ids), new Set([players[0].id, players[1].id]));
});
test('reference | it proves infeasibility and rejects unknown rules', () => {
  const players = [card(1), card(2), card(3)];
  assert.equal(enumerate(players, [sizeRule(2), rule('nation_count', 'min', 2)], { required: 2 }).feasible, false);
  assert.throws(() => validate(players, [rule('invented_requirement', 'min', 1)], { required: 3 }), /Unsupported/);
});
test('reference | size and duplicate-definition checks remain mandatory under OR', () => {
  const p = card(1);
  const rules = [sizeRule(2), rule('nation_id', 'min', 1, 1)];
  assert.equal(validate([p], rules, { required: 2, eligibilityOperation: 'OR' }).valid, false);
  assert.equal(validate([p, { ...p, id: 'different-instance' }], rules, { required: 2, eligibilityOperation: 'OR' }).valid, false);
});
test('reference | a combined quota needs the same player to match every component', () => {
  const rules = [sizeRule(2), { ...rule('nation_id', 'min', 1, 1), groupId: 'g' }, { ...rule('league_id', 'min', 1, 2), groupId: 'g' }];
  assert.equal(validate([card(1, { nationId: 1, leagueId: 1 }), card(2, { nationId: 2, leagueId: 2 })], rules, { required: 2 }).valid, false);
  assert.equal(validate([card(1, { nationId: 1, leagueId: 2 }), card(2)], rules, { required: 2 }).valid, true);
});
test('reference | unknown or extinct quotes are never a zero-coin optimum', () => {
  assert.equal(spend([card(1, { solverMarketCost: null })]), Infinity);
  assert.equal(spend([card(2, { solverMarketCost: 200, isExtinct: true })]), Infinity);
  assert.equal(spend([card(3, { concept: false })]), 0);
});
test('reference | native rarity flags ignore contradictory display names', () => {
  const p = card(1, { rarityId: 0, rarityName: 'Rare' });
  assert.equal(validate([p], [rule('player_rarity', 'min', 1, 1)], { required: 1 }).valid, false);
  assert.equal(validate([p], [rule('player_rarity', 'min', 1, 0)], { required: 1 }).valid, true);
});
test('reference | first-owner eligibility cannot be purchased', () => {
  assert.equal(validate([card(1, { owners: 1 })], [rule('first_owner_players_count', 'min', 1)], { required: 1 }).valid, false);
  assert.equal(validate([card(1, { concept: false, owners: 1 })], [rule('first_owner_players_count', 'min', 1)], { required: 1 }).valid, true);
});
test('reference | all on-position base players in one league reach 33 chemistry', () => {
  const formation = slots(['GK', 'LB', 'CB', 'CB', 'RB', 'CM', 'CM', 'CM', 'LW', 'ST', 'RW']);
  const players = formation.map((s, i) => card(i, { nationId: i + 1, preferredPositionName: s.positionName, alternativePositionNames: [s.positionName] }));
  assert.equal(chemistry(players, formation).total, 33);
  players[0] = { ...players[0], preferredPositionName: 'ST', alternativePositionNames: ['ST'] };
  assert.equal(chemistry(players, formation).total, 30);
});
test('reference | locked positions cannot be rearranged to invent chemistry', () => {
  const formation = slots(['CM', 'CDM', 'GK', 'CB', 'CB', 'RB', 'LB', 'ST', 'RW', 'LW', 'CAM']);
  const players = formation.map((s, i) => card(i, { concept: false, preferredPositionName: i === 1 ? 'CM' : s.positionName,
    alternativePositionNames: i === 0 ? ['CM', 'CDM'] : [i === 1 ? 'CM' : s.positionName] }));
  assert.equal(chemistry(players, formation).total, 33);
  formation[0] = { ...formation[0], item: players[0], isLocked: true, isEditable: false };
  assert.ok(chemistry(players, formation).total <= 30);
});
