import test from 'node:test';
import assert from 'node:assert/strict';
import { card, rule, sizeRule, slots, rating, validate } from './solver-contract-reference.mjs';
import { select } from './solver-contract-support.mjs';

test('selection | a necessary identity survives a large irrelevant cheap population', () => {
  const cheap = Array.from({ length: 250 }, (_, i) => card(i + 1, { nationId: 1, solverMarketCost: 200 }));
  const needed = card(999, { nationId: 77, solverMarketCost: 1500 });
  const selected = select([...cheap, needed], [sizeRule(11), rule('nation_id', 'min', 1, 77)]);
  assert.ok(selected.some(p => p.definitionId === needed.definitionId));
});
test('selection | combined-quota coverage retains enough intersection matches', () => {
  const pool = Array.from({ length: 250 }, (_, i) => card(i, { nationId: 77, leagueId: 1, solverMarketCost: 200 }));
  const needed = Array.from({ length: 3 }, (_, i) => card(900 + i, { nationId: 77, leagueId: 88, solverMarketCost: 1500 }));
  const rules = [sizeRule(11), { ...rule('nation_id', 'min', 3, 77), groupId: 'intersection' }, { ...rule('league_id', 'min', 3, 88), groupId: 'intersection' }];
  const selected = select([...pool, ...needed], rules);
  assert.equal(selected.filter(p => p.nationId === 77 && p.leagueId === 88).length, 3);
});
for (const mode of ['generation', 'completion']) {
  test(`R2 selection acceptance | ${mode} | retain a feasible rating band, not just cheap low cards`, () => {
    const cheap = Array.from({ length: 250 }, (_, i) => card(1000 + i, { rating: 60, solverMarketCost: 200 }));
    const needed = Array.from({ length: mode === 'generation' ? 11 : 4 }, (_, i) => card(2000 + i, { rating: 85, solverMarketCost: 3000 }));
    const owned = mode === 'generation' ? [] : Array.from({ length: 7 }, (_, i) => card(3000 + i, { concept: false, rating: 85 }));
    const rules = [sizeRule(11), rule('team_rating', 'min', 85)];
    assert.equal(validate([...owned, ...needed], rules).valid, true, 'Known feasible catalogue witness');
    const selected = select([...cheap, ...needed], rules);
    const bestPossible = [...owned, ...selected].sort((a, b) => b.rating - a.rating).slice(0, 11);
    assert.ok(rating(bestPossible) >= 85, 'The existing cap made the R2 candidate pool infeasible before solving');
  });
}
test('R2 selection acceptance | preserve a complete chemistry structure across positions', () => {
  const formation = slots(['GK', 'LB', 'CB', 'CB', 'RB', 'CM', 'CM', 'CM', 'LW', 'ST', 'RW']);
  const decoys = Array.from({ length: 250 }, (_, i) => card(4000 + i, { solverMarketCost: 200,
    teamId: i + 5000, nationId: i + 5000, leagueId: i + 5000,
    preferredPositionName: formation[i % 11].positionName, alternativePositionNames: [formation[i % 11].positionName] }));
  const linked = formation.map((slot, i) => card(5000 + i, { solverMarketCost: 1500, leagueId: 13,
    teamId: 8000 + i, nationId: 9000 + i, preferredPositionName: slot.positionName, alternativePositionNames: [slot.positionName] }));
  const rules = [sizeRule(11), rule('chemistry_points', 'min', 33)];
  assert.equal(validate(linked, rules, { formation }).valid, true);
  const selected = select([...decoys, ...linked], rules, formation);
  // Any squad missing even one linked player has at most ten players with
  // nonzero chemistry. Thus the retained linked group is a necessary witness.
  assert.equal(selected.filter(p => p.leagueId === 13).length, 11,
    'Individual position reserves did not preserve the only 33-chemistry structure');
});
