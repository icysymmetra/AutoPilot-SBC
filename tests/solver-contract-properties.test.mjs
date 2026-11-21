import test from 'node:test';
import assert from 'node:assert/strict';
import { card, rule, sizeRule, seeded, permute, enumerate, rating, objective } from './solver-contract-reference.mjs';
import { solve, assertValid } from './solver-contract-support.mjs';

for (let seed = 1; seed <= 10; seed++) {
  const rng = seeded(seed), n = 7, mode = seed % 2 ? 'generation' : 'completion';
  const players = Array.from({ length: 11 }, (_, i) => card(seed * 100 + i, {
    concept: mode === 'generation' || i >= 3, rating: 76 + Math.floor(rng() * 11),
    nationId: 1 + Math.floor(rng() * 3), leagueId: 1 + Math.floor(rng() * 4),
    teamId: 1 + Math.floor(rng() * 6), solverMarketCost: 300 + Math.floor(rng() * 15) * 100 }));
  const witness = players.slice(0, n);
  const rules = [sizeRule(n), rule('team_rating', 'min', rating(witness)),
    rule('league_count', 'exact', new Set(witness.map(p => p.leagueId)).size), rule('nation_id', 'min', 1, witness[0].nationId)];
  for (const [variant, transform] of [['original', x => x], ['shuffle', x => permute(x, seed * 19)],
    ['add expensive alternative', x => [...x, card(900000 + seed, { ...x[0], id: `extra:${seed}`, definitionId: 900000 + seed, concept: true, isConcept: true, solverMarketCost: 1_000_000 })]]]) {
    test(`seeded contract | ${mode} | seed ${seed} | ${variant}`, () => {
      const pool = transform(players), expected = enumerate(pool, rules, { required: n });
      assert.equal(expected.feasible, true, 'Constructed witness must remain feasible');
      const answer = solve({ players: pool, rules, required: n }); assertValid(answer);
      assert.ok(objective(answer.chosen, 150) <= expected.bestFriction.score,
        `Seed ${seed}, ${variant}: a better valid plan exists in this small pool`);
    });
  }
}
