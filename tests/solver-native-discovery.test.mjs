import test from 'node:test';
import assert from 'node:assert/strict';
import { selectFutggCatalogue } from '../page/futgg-catalogue.js';
import { card, rule } from './solver-contract-reference.mjs';
import { select, bridge } from './solver-contract-support.mjs';
import fs from 'node:fs';
import vm from 'node:vm';

// EA uses count:-1 as a sentinel and carries this challenge's actual target
// in derivedCount/value. Synthetic count-only fixtures missed this contract.
const nativeRating = { type: 'team_rating', op: 'min', count: -1, derivedCount: 76, value: [76] };
const pool = [
  ...Array.from({ length: 400 }, (_, i) => card(i + 1, { rating: 64, solverMarketCost: 200 })),
  ...Array.from({ length: 121 }, (_, i) => card(1000 + i, { rating: 70 + Math.floor(i / 11), solverMarketCost: 300 + i })),
];

test('catalogue discovery gives native sentinel targets the same rating supply as explicit targets', () => {
  const rows = pool.map(p => ({ ...p, preferredPositionId: 14 }));
  const native = selectFutggCatalogue(rows, { requirementsNormalized: [nativeRating], limit: 360 });
  const explicit = selectFutggCatalogue(rows, { requirementsNormalized: [rule('team_rating', 'min', 76)], limit: 360 });
  assert.deepEqual(native.rows.map(p => p.definitionId), explicit.rows.map(p => p.definitionId));
  for (let rating = 70; rating <= 80; rating++) assert.equal(native.rows.filter(p => p.rating === rating).length, 11);
});

test('page working-set selection retains native rating supply instead of reverting to cheap bronzes', () => {
  const native = select(pool, [nativeRating]), explicit = select(pool, [rule('team_rating', 'min', 76)]);
  assert.deepEqual(native.map(p => p.id), explicit.map(p => p.id));
  for (let rating = 70; rating <= 80; rating++) assert.equal(native.filter(p => p.rating === rating).length, 11);
});

test('native scalar representations preserve discovery across bronze, silver and gold targets', () => {
  for (const target of [55, 65, 76, 83, 89]) {
    const candidates = pool.map((p, index) => index < 400 ? { ...p, rating: 45 }
      : { ...p, rating: target - 6 + Math.floor((index - 400) / 11), preferredPositionId: 14 });
    const explicit = rule('team_rating', 'min', target);
    const wanted = select(candidates, [explicit]).map(p => p.id);
    const wantedCatalogue = selectFutggCatalogue(candidates, { requirementsNormalized: [explicit], limit: 360 }).rows.map(p => p.id);
    for (const fields of [{ count: -1, derivedCount: target, value: [target] },
      { count: -1, value: [target] }, { count: -1, values: [target] }]) {
      const native = { type: 'team_rating', op: 'min', ...fields };
      assert.deepEqual(select(candidates, [native]).map(p => p.id), wanted);
      assert.deepEqual(selectFutggCatalogue(candidates, { requirementsNormalized: [native], limit: 360 }).rows.map(p => p.id), wantedCatalogue);
    }
  }
});

test('concept placement uses the populated native entity rather than manufacturing a blank card', () => {
  const source = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
  const start = source.indexOf('        const createConceptItemFromDefinition =');
  const end = source.indexOf('        const readSolutionPlayer =', start);
  const native = { id: 123, definitionId: 123, rating: 79, _metaData: { id: 123 } };
  const context = bridge(['readNumeric'], { Map, Error,
    window: { UTItemEntity: class { rating = 0; } }, ensureSquadPlayerApi: item => item,
    conceptApplyItems: new Map([['123', native]]) });
  vm.runInContext(source.slice(start, end) + '\nthis.create=createConceptItemFromDefinition;', context);
  assert.equal(context.create(123), native);
  assert.throws(() => context.create(456), /native concept/i);
});

test('directed concept placement preserves null field slots and rejects genuinely missing owned items', () => {
  const source = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
  const native = { id: 123, definitionId: 123, rating: 79 };
  const owned = { id: 42, definitionId: 456, rating: 80 };
  const context = bridge(['readNumeric'], { conceptApplyItems: new Map([['123', native]]),
    ensureSquadPlayerApi: item => item, isConceptPlayerRecord: player => !!player?.concept });
  const names = ['createConceptItemFromDefinition', 'readSolutionPlayer', 'buildSolutionPlayerRefs',
    'buildApplyDefinitionLookup', 'resolvePlayerRefToItem', 'buildPlayersToApplyFromRefs', 'applyConceptPlanToChallengeUi'];
  for (let i = 0; i < names.length - 1; i++) {
    const start = source.indexOf(`        const ${names[i]} =`);
    const end = source.indexOf(`        const ${names[i + 1]} =`, start);
    assert.ok(start >= 0 && end > start);
    vm.runInContext(source.slice(start, end) + `\nthis.${names[i]}=${names[i]};`, context);
  }
  const solution = ['concept:123', null, 42];
  const refs = context.buildSolutionPlayerRefs(solution, new Map([['concept:123', { ...native, concept: true }], ['42', owned]]), {});
  const result = context.buildPlayersToApplyFromRefs({ squad: { getPlayers: () => [null, null, null] }, refs,
    lookup: new Map([[42, owned]]), slotSolution: { fieldSlotIndices: [2, 0, 1], fieldSlotToPlayerId: solution } });
  assert.equal(result[0], null); assert.equal(result[1], owned); assert.equal(result[2], native);
  assert.throws(() => context.resolvePlayerRefToItem(refs[2], new Map(), new Map()), /native concept/i);
});

test('reload after a successful save explicitly loads the in-progress squad instead of the old empty state', async () => {
  const calls = [], squad = { getPlayers: () => [{ id: 1 }] };
  const api = bridge(['adoptLoadedChallengeSquad', 'loadChallenge'], { lastOpenedChallengeId: 0, window: {},
    services: { SBC: { sbcDAO: { loadChallenge: (id, inProgress) => {
      calls.push(inProgress); return { success: inProgress, status: inProgress ? 200 : 403, data: inProgress ? { squad } : null };
    } } } }, sbcApiCall: async (label, factory) => factory(), observableReadToPromise: async result => result,
    extractRequirements: () => [], SBC_AUTOMATION_MIN_GAP_MS: 0,
  });
  const challenge = { id: 168, isInProgress: () => false };
  const result = await api.loadChallenge(challenge, true, { force: true, inProgress: true });
  assert.equal(result.status, 200); assert.equal(result.data.squad, squad); assert.deepEqual(calls, [true]);
  // One request per reload; the loaded squad is installed on the challenge.
  assert.equal(challenge.squad, squad);
});
