import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { validateSquad } from '../solver/solver.js';
import { card, rule, sizeRule, validate } from './solver-contract-reference.mjs';
import { fixture, solve, assertValid, bridge } from './solver-contract-support.mjs';

const eleven = fields => Array.from({ length: 11 }, (_, i) => card(i + 1, fields));
test('eligibility | a generation plan remains non-submittable until acquired', () => {
  const answer = solve({ players: eleven({}), rules: [sizeRule(11)] }); assertValid(answer);
  assert.equal(answer.production.submitReady, false); assert.equal(answer.result.stats.submitReady, false);
});
test('eligibility | purchases cannot satisfy first-owner requirements', () => {
  const input = { players: eleven({}), rules: [sizeRule(11), rule('first_owner_players_count', 'min', 3)] };
  assert.equal(solve(input).result.solved, false);
  input.players = input.players.map((p, i) => i < 3 ? card(i + 1, { concept: false }) : p);
  assertValid(solve(input));
});
for (const flag of [0, 1]) test(`eligibility | native tradability flag ${flag} is respected`, () => {
  const players = eleven({ concept: flag === 0 });
  const rules = [sizeRule(11), rule('player_tradability', 'min', 11, flag)];
  assertValid(solve({ players, rules }));
  assert.equal(solve({ players: eleven({ concept: flag !== 0 }), rules }).result.solved, false);
});
test('eligibility | combined requirements cannot be satisfied by different players', () => {
  const rules = [sizeRule(11), { ...rule('nation_id', 'min', 1, 77), groupId: 'same-player' },
    { ...rule('league_id', 'min', 1, 88), groupId: 'same-player' }];
  const players = [...eleven({}), card(50, { nationId: 77 }), card(51, { leagueId: 88 })];
  assert.equal(solve({ players, rules }).result.solved, false);
  assertValid(solve({ players: [...players, card(52, { nationId: 77, leagueId: 88 })], rules }));
});
test('eligibility | challenge OR preserves mandatory squad size', () => {
  const players = eleven({}), rules = [sizeRule(11), rule('nation_id', 'min', 11, 1), rule('league_id', 'min', 11, 99)];
  const answer = solve({ players, rules, eligibilityOperation: 'OR' }); assertValid(answer);
  assert.equal(validateSquad({ players: players.slice(1), requirementsNormalized: rules, eligibilityOperation: 'OR' }).valid, false);
});

for (const [flag, name] of [[0, 'Rare'], [0, 'Non-rare'], [1, 'Common'], [0, 'Common'], [1, 'Rare']]) {
  test(`rarity contract | native flag ${flag} and label ${JSON.stringify(name)} cannot satisfy both categories`, () => {
    const players = eleven({ rarityId: flag, rarityName: name });
    const rare = validateSquad({ players, requirementsNormalized: [sizeRule(11), { ...rule('player_rarity', 'min', 11, 1), label: 'Rare: Min. 11' }] });
    const common = validateSquad({ players, requirementsNormalized: [sizeRule(11), { ...rule('player_rarity', 'min', 11, 0), label: 'Common: Min. 11' }] });
    assert.ok(!(rare.valid && common.valid), 'Mutually exclusive native categories both passed');
  });
}

test('rarity contract | the original EA counter separates flags without reading labels', () => {
  const captured = fixture('native-rarity-counter.json'), context = vm.createContext({});
  const native = Object.fromEntries(Object.entries(captured.methods).map(([k, body]) => [k, vm.runInContext(`(${body})`, context)]));
  const players = eleven({ rarityId: 0, rarityName: 'Rare' });
  native.squad = { getNonBrickSlots: () => players.map(p => ({ isValid: () => true, getItem: () => ({ rareflag: p.rarityId }) })) };
  assert.equal(native.getNumberOfPlayersByRarity(1), 0); assert.equal(native.getNumberOfPlayersByRarity(0), 11);
});

test('normalizer | alternate-position names do not remove the preferred position', () => {
  const api = bridge(['readNumeric', 'POSITION_ID_NAME_FALLBACK', 'resolvePositionNameForSolver', 'getPlayerQualityBucket', 'normalizeFutggPlayerForConceptSolver'], { getPositionName: () => null });
  const p = api.normalizeFutggPlayerForConceptSolver({ eaId: 123, overall: 80, rarityEaId: 0, positionId: 25, position: 'ST', alternativePositionIds: [18], alternativePositions: ['CAM'] });
  assert.ok(p.alternativePositionNames.includes('ST'), 'Preferred position must remain playable when alternates are provided');
  assert.ok(p.alternativePositionNames.includes('CAM'));
});

test('eligibility | final acquired items are revalidated, not just counted', () => {
  const required = [sizeRule(11), rule('first_owner_players_count', 'min', 11)];
  const planned = eleven({ concept: false });
  assert.equal(validate(planned, required).valid, true);
  const replaced = planned.map((p, i) => i === 0 ? { ...p, owners: 2, isTradeable: true, tradable: true, isUntradeable: false } : p);
  assert.equal(validate(replaced, required).valid, false);
  assert.equal(validateSquad({ players: replaced, requirementsNormalized: required }).submitReady, false);
});
