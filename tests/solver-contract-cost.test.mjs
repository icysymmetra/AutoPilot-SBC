import test from 'node:test';
import assert from 'node:assert/strict';
import { enumerate, objective, permute } from './solver-contract-reference.mjs';
import { fixture, solve, assertValid } from './solver-contract-support.mjs';

// Each result is checked against a fresh independent enumeration, not against
// the solver that originally produced the recorded audit or its chosen IDs.
for (const input of fixture('cases/real-oracles.json')) {
  test(`cost oracle | ${input.mode} | real seed ${input.seed}`, () => {
    const expected = enumerate(input.players, input.rules);
    assert.equal(expected.visited, 12376);
    assert.equal(expected.best.cost, input.recordedOracle.cost, 'Independent fixture expectation changed');
    const answer = solve(input); assertValid(answer, `Seed ${input.seed}: enumeration proves feasibility`);
    assert.ok(objective(answer.chosen, 150) <= expected.bestFriction.score,
      `Returned ${answer.spend} coins / ${answer.conceptCount} buys; independent best is ${expected.bestFriction.cost} coins under the same 150-coin purchase friction`);
  });
}

for (const [name, transform] of [['reverse', p => p.slice().reverse()], ['shuffle 17', p => permute(p, 17)],
  ['rename item IDs', p => p.map((x, i) => ({ ...x, id: `instance:${i + 90000}` }))]]) {
  test(`cost regression | partial completion retains an optimal plan after ${name}`, () => {
    const input = fixture('cases/partial-cost.json'); input.players = transform(input.players);
    const oracle = enumerate(input.players, input.rules);
    const answer = solve(input); assertValid(answer);
    assert.ok(objective(answer.chosen, 150) <= oracle.bestFriction.score,
      `Same legal choices, but returned ${answer.spend}; reference ${oracle.bestFriction.cost}`);
  });
}
