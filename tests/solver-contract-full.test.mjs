import test from 'node:test';
import assert from 'node:assert/strict';
import { rule, sizeRule, validate, spend, permute } from './solver-contract-reference.mjs';
import { fixture, snapshotCandidates, solve, assertValid } from './solver-contract-support.mjs';

for (const mode of ['generation', 'completion']) for (const platform of ['console', 'pc']) {
  test(`full R2 replay | ${mode} | ${platform} | complete eligible basic-card universe`, () => {
    const candidates = snapshotCandidates(platform).filter(p => p.rarityId <= 1);
    const witness = candidates.filter(p => p.rating === 85).sort((a, b) => a.solverMarketCost - b.solverMarketCost).slice(0, 11);
    assert.equal(witness.length, 11);
    const owned = mode === 'generation' ? [] : witness.slice(0, 7).map(p => ({ ...p, id: 'owned:' + p.definitionId,
      concept: false, isConcept: false, isOwned: true, owners: 1, isTradeable: false, tradable: false, isUntradeable: true, solverOwnedValue: 0 }));
    const ownedIds = new Set(owned.map(p => p.definitionId));
    const input = { players: [...owned, ...candidates.filter(p => !ownedIds.has(p.definitionId))], rules: [sizeRule(11), rule('team_rating', 'min', 85)] };
    const answer = solve(input); assertValid(answer);
    assert.ok(answer.spend <= spend(witness.slice(owned.length)), 'A known cheaper valid rating plan exists');
  });
}
for (const [name, transform] of [['original', p => p], ['reverse', p => p.slice().reverse()], ['shuffle 42', p => permute(p, 42)]]) {
  test(`chemistry cost regression | same real pool | ${name}`, () => {
    const input = fixture('cases/chemistry-order.json'), reference = fixture('cases/chemistry-witness.json');
    input.players = transform(input.players);
    const byId = new Map(input.players.map(p => [String(p.id), p]));
    const witness = reference.ids.map(id => byId.get(String(id)));
    assert.equal(validate(witness, input.rules, { formation: input.slots }).valid, true);
    const answer = solve(input); assertValid(answer);
    assert.ok(answer.spend <= spend(witness), `Returned ${answer.spend}; same input contains a valid ${spend(witness)}-coin plan`);
  });
}
test('chemistry metadata | richer verified positions restore a feasible fixed squad', () => {
  const primary = fixture('cases/alternate-primary.json'), enriched = fixture('cases/alternate-enriched.json');
  assert.deepEqual(primary.players.map(p => p.definitionId), enriched.players.map(p => p.definitionId));
  assert.equal(validate(primary.players, primary.rules, { formation: primary.slots }).valid, false);
  assert.equal(validate(enriched.players, enriched.rules, { formation: enriched.slots }).valid, true);
  assert.equal(solve(primary).result.solved, false, 'Missing positions must not invent chemistry');
  assertValid(solve(enriched));
});
