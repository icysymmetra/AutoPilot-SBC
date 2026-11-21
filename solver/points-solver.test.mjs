import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solvePointsChallenge } from './points-solver.js';

const player = (id, sbsScore, rating = 75, cost = null) => ({ id, sbsScore, rating, cost });
test('uses remaining EA score rather than rating or eleven-player size', () => {
  const result = solvePointsChallenge({ players: [player('a', 150, 60), player('b', 250, 65), player('c', 500, 80)], scoreRequirement: 1000, submittedScore: 600, selectionLimit: 30 });
  assert.equal(result.complete, true);
  assert.equal(result.selectedScore, 400);
  assert.deepEqual(result.selectedIds, ['a', 'b']);
});
test('minimizes estimated cost and uses each owned item once', () => {
  const result = solvePointsChallenge({ players: [player('a', 60, 75, 10), player('b', 40, 75, 10), player('c', 100, 75, 50), player('a', 60, 75, 10)], scoreRequirement: 100, selectionLimit: 3 });
  assert.deepEqual(result.selectedIds, ['a', 'b']);
  assert.equal(result.selectedScore, 100);
});
test('returns an honest partial batch under EA selection limit', () => {
  const result = solvePointsChallenge({ players: [player('a', 20), player('b', 40), player('c', 60)], scoreRequirement: 500, selectionLimit: 2 });
  assert.equal(result.complete, false);
  assert.equal(result.selectedScore, 100);
  assert.equal(result.selectedIds.length, 2);
  assert.equal(result.remainingAfterSelection, 400);
});
test('rejects invalid and concept item scores', () => {
  const result = solvePointsChallenge({ players: [player('zero', 0), player('bad', NaN), { ...player('concept', 100), isConcept: true }, player('owned', 40)], scoreRequirement: 40, selectionLimit: 30 });
  assert.deepEqual(result.selectedIds, ['owned']);
});
test('preserves manually selected item slots and score', () => {
  const result = solvePointsChallenge({ players: [player('a', 40), player('b', 60)], scoreRequirement: 200, submittedScore: 50, selectedScore: 90, selectionLimit: 1 });
  assert.equal(result.targetScore, 60);
  assert.deepEqual(result.selectedIds, ['b']);
});
test('never returns a batch for an invalid target or limit', () => {
  assert.equal(solvePointsChallenge({ players: [player('a', 100)], scoreRequirement: 0, selectionLimit: 30 }).ok, false);
  assert.equal(solvePointsChallenge({ players: [player('a', 100)], scoreRequirement: 100, selectionLimit: 0 }).selectedIds.length, 0);
});
test('partial batches follow the cheapest completion plan', () => {
  const players = [player('expensive', 80, 75, 1000), ...[0, 1, 2].map(i => player('cheap' + i, 60, 75, 1))];
  const first = solvePointsChallenge({ players, scoreRequirement: 180, selectionLimit: 2 });
  assert.equal(first.complete, false);
  assert.equal(first.completionReachable, true);
  assert.ok(!first.selectedIds.includes('expensive'));
  assert.equal(first.plannedTotalCost, 3);
  const second = solvePointsChallenge({ players: players.filter(p => !first.selectedIds.includes(p.id)),
    scoreRequirement: 180, submittedScore: first.selectedScore, selectionLimit: 2 });
  assert.equal(second.complete, true);
  assert.ok(!second.selectedIds.includes('expensive'));
});
test('equal-cost search keeps the exact-fit selection instead of overfilling', () => {
  const players = [player('fifty', 50, 75, 1), player('forty', 40, 75, 1),
    ...Array.from({ length: 9 }, (_, i) => player('pad' + i, 39 - i, 75, 1)), player('sixty', 60, 75, 2)];
  const result = solvePointsChallenge({ players, scoreRequirement: 100, selectionLimit: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.estimatedCost, 3);
  assert.equal(result.selectedScore, 100);
});
test('allowed specials are preserved when base cards reach the same score', () => {
  const special = { ...player('special', 100, 75), isSpecial: true };
  const result = solvePointsChallenge({ players: [special, player('base1', 60, 75), player('base2', 60, 75)],
    scoreRequirement: 100, selectionLimit: 3 });
  assert.deepEqual(result.selectedIds.sort(), ['base1', 'base2']);
});
test('large targets reach the count-limited optimum within the default budget', () => {
  // 20 x 85 (2,100 pts) + 10 x 84 (830 pts) = 50,300 for 51,300 is the cheapest
  // way to reach 50,000 with at most 30 cards; noise cards widen the search.
  const players = [
    ...Array.from({ length: 30 }, (_, i) => player('85-' + i, 2100, 85, 2185)),
    ...Array.from({ length: 10 }, (_, i) => player('84-' + i, 830, 84, 760)),
    ...Array.from({ length: 200 }, (_, i) => player('n-' + i, 90 + (i % 40) * 7, 80, 1000 + (i % 13) * 37)),
  ];
  const result = solvePointsChallenge({ players, scoreRequirement: 50000, selectionLimit: 30 });
  assert.equal(result.complete, true);
  assert.equal(result.estimatedCost, 51300);
});
test('multi-submission plans use the cheapest whole-target set', () => {
  // 90 surplus 81s (29,250) beat twelve 85s (34,800) once partial progress is allowed.
  const players = [...Array.from({ length: 100 }, (_, i) => player('81-' + i, 280, 81, 325)),
    ...Array.from({ length: 12 }, (_, i) => player('85-' + i, 2100, 85, 2900))];
  const result = solvePointsChallenge({ players, scoreRequirement: 25000, selectionLimit: 30, batchLimit: 30 });
  assert.equal(result.complete, false);
  assert.equal(result.completionReachable, true);
  assert.ok(result.plannedTotalCost <= 90 * 325, String(result.plannedTotalCost));
  assert.ok(result.selectedIds.every(id => id.startsWith('81-')));
  assert.equal(result.cheaperThanSingleSubmission, true);
  assert.equal(result.plannedBatches, 3);
});
