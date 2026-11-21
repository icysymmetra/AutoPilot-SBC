import test from 'node:test';
import assert from 'node:assert/strict';
import { card, rule, sizeRule, enumerate, validate, permute } from './solver-contract-reference.mjs';
import { fixture, solve, assertValid } from './solver-contract-support.mjs';

for (const mode of ['generation', 'completion']) for (const n of [7, 9, 11]) {
  test(`feasibility | ${mode} | ${n} required players, small club or empty club`, () => {
    const players = Array.from({ length: n + 3 }, (_, i) => card(i + 1, { concept: mode === 'generation' || i >= Math.floor(n / 2),
      rating: 79 + i % 5, solverMarketCost: 500 + i * 50 }));
    const input = { players, rules: [sizeRule(n), rule('team_rating', 'min', 81)], required: n };
    assert.equal(enumerate(players, input.rules, { required: n }).feasible, true);
    assertValid(solve(input));
  });
}

for (const [type, attr] of [['nation_count', 'nationId'], ['league_count', 'leagueId'], ['club_count', 'teamId']]) {
  for (const op of ['min', 'exact', 'max']) {
    test(`feasibility | diverse identities | ${type} ${op} 4`, () => {
      const players = Array.from({ length: 14 }, (_, i) => card(100 + i, { [attr]: i < 8 ? 1 : i - 6, solverMarketCost: 600 + i * 25 }));
      const input = { players, rules: [sizeRule(11), rule(type, op, 4)] };
      const oracle = enumerate(players, input.rules);
      assert.equal(oracle.feasible, true, 'Test must contain a valid answer');
      assertValid(solve(input), `A valid ${type} ${op} squad exists`);
    });
  }
}

for (const [type, attr] of [['same_nation_count', 'nationId'], ['same_league_count', 'leagueId'], ['same_club_count', 'teamId']]) {
  for (const op of ['min', 'exact', 'max']) {
    test(`feasibility | group concentration | ${type} ${op} 3`, () => {
      const players = Array.from({ length: 14 }, (_, i) => card(200 + i, { [attr]: Math.floor(i / 3) + 1 }));
      const input = { players, rules: [sizeRule(11), rule(type, op, 3)] };
      assert.equal(enumerate(players, input.rules).feasible, true);
      assertValid(solve(input));
    });
  }
}

for (const [name, transform] of [['original', x => x], ['reverse', x => x.slice().reverse()], ['shuffle 42', x => permute(x, 42)]]) {
  test(`feasibility regression | twelve real cards, exactly nine leagues | ${name}`, () => {
    const input = fixture('cases/minimal-diversity.json'); input.players = transform(input.players);
    const oracle = enumerate(input.players, input.rules);
    assert.equal(oracle.visited, 12); assert.equal(oracle.feasible, true);
    assertValid(solve(input), 'Known valid answer exists in a 12-candidate pool');
  });
}

test('feasibility | insufficient eligible inventory is a genuine negative control', () => {
  const input = { players: Array.from({ length: 10 }, (_, i) => card(i)), rules: [sizeRule(11)] };
  assert.equal(enumerate(input.players, input.rules).feasible, false);
  assert.equal(solve(input).result.solved, false);
});

test('feasibility | a locked owned player survives exclusions and completion', () => {
  const locked = card(500, { concept: false, rating: 79 });
  const input = { players: [locked, ...Array.from({ length: 13 }, (_, i) => card(501 + i, { rating: 82 }))],
    rules: [sizeRule(11), rule('team_rating', 'min', 81)],
    slots: [{ index: 0, positionName: 'CM', item: locked, isLocked: true, isEditable: false, isValid: true }],
    filters: { excludedPlayerIds: [locked.id] } };
  const answer = solve(input); assertValid(answer);
  assert.ok(answer.chosen.some(p => p.id === locked.id));
});
