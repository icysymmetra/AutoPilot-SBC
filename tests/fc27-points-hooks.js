const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('page/ea-data-bridge.js', 'utf8');
const load = (name, globals) => {
  const start = source.indexOf(`  const ${name} =`);
  const end = source.indexOf('\n  const ', start + 1);
  const context = vm.createContext(globals);
  vm.runInContext(`${source.slice(start, end)}\nthis.fn = ${name};`, context);
  return context.fn;
};
const loadApply = (reserved = new Set()) => {
  const services = { SBC: { isItemInSquad: id => reserved.has(id) } };
  const isPointsItemProtected = load('isPointsItemProtected', { services });
  return load('applyPointsSelection', { isPointsItemProtected });
};
const makeModel = () => {
  const selected = new Set([1]);
  return {
    _itemEntityMap: new Map(), _itemTabMap: new Map(), _itemScoreMap: new Map([[1, 20]]),
    getSelectedItemIds: () => [...selected], getSelectedScore() { return [...selected].reduce((sum, id) => sum + this._itemScoreMap.get(id), 0); },
    getSelectionLimit: () => 3, selectItem(item) { selected.add(item.id); return true; },
    deselectItem(item) { selected.delete(item.id); },
  };
};
test('points selection registers native scores and retains the existing selection', () => {
  const apply = loadApply();
  const model = makeModel();
  const candidates = new Map([['2', { item: { id: 2, sbsScore: 35 }, tab: 'storage' }]]);
  apply(model, candidates, { selectedIds: ['2'], selectedScore: 35 }, ['1'], 20);
  assert.deepEqual(model.getSelectedItemIds(), [1, 2]);
  assert.equal(model.getSelectedScore(), 55);
  assert.equal(model._itemTabMap.get(2), 'storage');
  assert.equal(model._itemEntityMap.get(2).id, 2);
});
test('changed selection, duplicate IDs and invalid scores do not alter native selection', () => {
  const apply = loadApply();
  const candidates = new Map([['2', { item: { id: 2, sbsScore: 35 }, tab: 1 }]]);
  for (const [result, expected, score] of [
    [{ selectedIds: ['2'], selectedScore: 35 }, [], 0],
    [{ selectedIds: ['2', '2'], selectedScore: 70 }, ['1'], 20],
    [{ selectedIds: ['2'], selectedScore: 99 }, ['1'], 20],
  ]) {
    const model = makeModel();
    assert.throws(() => apply(model, candidates, result, expected, score));
    assert.deepEqual(model.getSelectedItemIds(), [1]);
  }
});
test('players that became protected after gathering are never selected', () => {
  for (const [item, reserved, active] of [
    [{ id: 2, sbsScore: 35, isFavorite: true }, new Set(), null],
    [{ id: 2, sbsScore: 35 }, new Set([2]), null],
    [{ id: 2, sbsScore: 35, definitionId: 500 }, new Set(), new Set(['500'])],
  ]) {
    const apply = loadApply(reserved);
    const model = makeModel();
    const candidates = new Map([['2', { item, tab: 0 }]]);
    assert.throws(() => apply(model, candidates, { selectedIds: ['2'], selectedScore: 35 }, ['1'], 20,
      { activeDefinitions: active }), /became protected/);
    assert.deepEqual(model.getSelectedItemIds(), [1]);
  }
});
test('native selection failure rolls back only the newly added players', () => {
  const apply = loadApply();
  const model = makeModel();
  const select = model.selectItem;
  model.selectItem = item => item.id !== 3 && select(item);
  const candidates = new Map([2, 3].map(id => [String(id), { item: { id, sbsScore: 35 }, tab: 0 }]));
  assert.throws(() => apply(model, candidates, { selectedIds: ['2', '3'], selectedScore: 70 }, ['1'], 20));
  assert.deepEqual(model.getSelectedItemIds(), [1]);
});
test('points candidate search uses challenge eligibility for club and storage and propagates failures', async () => {
  const requests = [];
  const controller = { getViewModel: () => ({ getChallenge: () => ({ id: 27 }), getSelectedItemIds: () => [1], getSelectionLimit: () => 30 }) };
  const globals = {
    log() {},
    currentPointsController: controller,
    getActiveSquadPlayerIds: async () => [900], getUnassignedItems: async () => [], buildDuplicateDefIdSet: () => new Set(),
    window: { UTSearchCriteriaDTO: class {}, OneClickSBCWorkAreaTab: { CLUB: 0, STORAGE: 1 }, PileSearchType: { CLUB: 7, STORAGE: 10 }, SearchSortOrder: { ASCENDING: 1 }, SearchUntradeables: { DEFAULT: 0 } },
    services: { Item: { isFavoritePlayersEnabled: () => true }, Club: { search(criteria) { requests.push(criteria); return { success: true, data: { retrievedAll: true, items: [
      { id: 1, sbsScore: 20 }, { id: 2, definitionId: 900, sbsScore: 20 }, { id: 3, sbsScore: 35 },
    ].slice(criteria.offset) } }; } }, SBC: { isItemInSquad: () => false } },
    sbcApiCall: async (_, fn) => fn(), observableToPromise: async value => value,
    observableReadToPromise: async value => value,
    attachPointsSacrificeCosts: async () => ({ model: 'rating', priced: 0, total: 0 }),
    readStorageFill: () => null,
    toPlainPlayer: (item, { source }) => ({ ...item, isStorage: source === 'storage' }),
    filterPlayersBySolverPoolSettings: players => ({ filteredPlayers: players }), delayMs: async () => {},
  };
  globals.readNumeric = value => (Number.isFinite(Number(value)) ? Number(value) : null);
  globals.ensurePointsChallengeStarted = async () => ({ ok: true });
  globals.searchPointsCandidates = load('searchPointsCandidates', globals);
  const gather = load('gatherPointsCandidates', globals);
  const result = await gather(controller, {});
  // A short page is not trusted as the end; each source stops on an empty page.
  assert.deepEqual(requests.map(req => [req.sbcChallengeId, req.pileSearchType, req.offset]),
    [[27, 10, 0], [27, 10, 3], [27, 7, 0], [27, 7, 3]]);
  assert.ok(requests.every(req => req.count === 61 && req.sort === 1 && req.untradeables === 0));
  assert.equal(result.players.length, 1);
  assert.equal(result.players[0].id, 3);
  globals.services.Club.search = () => ({ success: false, status: 521 });
  await assert.rejects(gather(controller, {}), /521/);
});
test('points candidate search keeps the 2,000 scan cap strict and reports truncation', async () => {
  const requests = [];
  const globals = {
    log() {},
    getActiveSquadPlayerIds: async () => [], getUnassignedItems: async () => [], buildDuplicateDefIdSet: () => new Set(),
    window: { UTSearchCriteriaDTO: class {}, OneClickSBCWorkAreaTab: { CLUB: 0, STORAGE: 1 }, PileSearchType: { CLUB: 7, STORAGE: 10 }, SearchSortOrder: { ASCENDING: 1 }, SearchUntradeables: { DEFAULT: 0 } },
    // An endless pile: every page is full of new items.
    services: { Item: { isFavoritePlayersEnabled: () => false }, Club: { search(criteria) {
      requests.push({ offset: criteria.offset, count: criteria.count });
      return { success: true, data: { retrievedAll: false, items: Array.from({ length: criteria.count }, (_, i) => ({ id: criteria.offset + i + 1, sbsScore: 1 })) } };
    } }, SBC: { isItemInSquad: () => false } },
    sbcApiCall: async (_, fn) => fn(), observableReadToPromise: async value => value,
    attachPointsSacrificeCosts: async () => ({ model: 'rating', priced: 0, total: 0 }),
    readStorageFill: () => null,
    toPlainPlayer: (item, { source }) => ({ ...item, isStorage: source === 'storage' }),
    filterPlayersBySolverPoolSettings: players => ({ filteredPlayers: players }), delayMs: async () => {},
  };
  globals.readNumeric = value => (Number.isFinite(Number(value)) ? Number(value) : null);
  globals.ensurePointsChallengeStarted = async () => ({ ok: true });
  const search = load('searchPointsCandidates', globals);
  const result = await search({ challenge: { id: 27 }, selectionLimit: 30, settings: { onlyStorage: true } });
  assert.equal(requests.reduce((sum, req) => sum + req.count, 0), 2000);
  assert.ok(requests.slice(0, -1).every(req => req.count === 61));
  assert.equal(requests.at(-1).count, 2000 - 61 * 32);
  assert.equal(result.candidates.size, 2000);
  assert.equal(result.truncated, true);
});
test('manual selection changes clear the previous target-reached status', () => {
  const status = { textContent: 'Target reached' };
  const actions = { dataset: { result: JSON.stringify({ totalSelectedScore: 1255, totalSelectedCount: 30 }) }, querySelector: () => status };
  const controller = {
    getViewModel: () => ({ getSelectedScore: () => 0, getSelectedCount: () => 0 }),
    getView: () => ({ getRootElement: () => ({ querySelector: () => actions }) }),
  };
  load('syncPointsSelectionStatus', {})(controller);
  assert.equal(actions.dataset.result, undefined);
  assert.equal(status.textContent, 'Selection changed. Run Solve Points to update it.');
});
const POINT_CONSTS = { POINTS_SALE_FACTOR: 0.95, POINTS_FODDER_FACTOR: 0.95, POINTS_SPECIAL_MIN_VALUE: 10000,
  POINTS_SPECIAL_FLOOR_MULTIPLE: 3, POINTS_MINIMUM_TOLERANCE: 1.05, POINTS_STORAGE_PRESSURE_FILL: 0.9,
  POINTS_STORAGE_PRESSURE_FACTOR: 0.9, POINTS_STORAGE_TIE_FACTOR: 0.99 };
const readNumeric = value => (value == null || !Number.isFinite(Number(value)) ? null : Number(value));
const loadValues = () => {
  const POINTS_REFERENCE_FLOORS = { 75: 650, 76: 650, 77: 650, 78: 650, 79: 650, 80: 650, 81: 650, 82: 675,
    83: 700, 84: 850, 85: 2300, 86: 4800, 87: 6800, 88: 11250, 89: 20500, 90: 34500, 91: 50000 };
  const pointsReferenceFloor = load('pointsReferenceFloor', { POINTS_REFERENCE_FLOORS });
  return load('computePointsSacrificeValues', { ...POINT_CONSTS, readNumeric, pointsReferenceFloor, Map, Infinity, Math, Number, String,
    isPointsSpecial: p => Boolean(p.isSpecial) });
};
const card = (definitionId, rating, extra = {}) => ({ definitionId, rating, tradable: false, ...extra });
test('surplus 81s are spent before an untradeable 86 that overshoots the target', () => {
  // The reported case: one 86 (5,600) for 4,100 points vs six 81s plus a tradable 84 for 2,510.
  const players = [card(86, 86), card(84, 84, { tradable: true }), ...[1, 2, 3, 4, 5, 6].map(i => card(810 + i, 81))];
  const references = new Map([['86', 5600], ['84', 950], ['811', 750], ['812', 750], ['813', 800], ['814', 750], ['815', 950], ['816', 950]]);
  const { values } = loadValues()(players, references, { surplusPercent: 50 });
  const eightySix = values[0];
  const alternative = values.slice(1).reduce((sum, value) => sum + value, 0);
  assert.ok(alternative < eightySix, `${alternative} should be below ${eightySix}`);
  // Untradeable 81s use the 81 floor (650) at the surplus share, not their own 750-950 prices.
  assert.deepEqual(values.slice(2), [325, 325, 325, 325, 325, 325]);
  assert.equal(eightySix, Math.floor(4800 * 0.95), 'the 86 is valued at its buy-back floor');
  assert.equal(values[1], Math.floor(950 * 0.95));
});
test('untradeable base cards are valued at the buy-back floor, specials are preserved', () => {
  const players = [card(1, 84), card(2, 84), card(3, 85, { isSpecial: true }), card(4, 88, { isSpecial: true }), card(5, 83)];
  const references = new Map([['1', 800], ['2', 3000], ['3', 15000], ['4', null], ['5', null]]);
  const result = loadValues()(players, references, {});
  assert.equal(result.values[0], Math.floor(800 * 0.95), 'a cheaper owned listing lowers the floor');
  assert.equal(result.values[1], Math.floor(800 * 0.95), 'own price above the floor is ignored for untradeables');
  assert.equal(result.values[2], 15000);
  assert.equal(result.values[3], Math.max(10000, 11250 * 3));
  assert.equal(result.values[4], Math.floor(700 * 0.95), 'unpriced cards fall back to the reference floor');
  assert.equal(result.priced, 3);
});
test('storage wins ties and is preferred when nearly full; surplus share is configurable', () => {
  const players = [card(1, 80), card(2, 80, { isStorage: true })];
  const references = new Map();
  const compute = loadValues();
  const calm = compute(players, references, { storageFill: 0.5 });
  assert.ok(calm.values[1] < calm.values[0] && calm.values[1] >= calm.values[0] * 0.98);
  assert.equal(calm.storagePressure, false);
  const full = compute(players, references, { storageFill: 0.95 });
  assert.equal(full.storagePressure, true);
  assert.equal(full.values[1], Math.floor(650 * 0.5 * 0.9));
  assert.equal(compute(players, references, { surplusPercent: 100 }).values[0], 650);
  assert.equal(compute(players, references, { surplusPercent: 0 }).values[0], 0);
});
test('points values attach to every candidate even when some prices are missing', async () => {
  const now = Date.now() + 60000;
  const computePointsSacrificeValues = loadValues();
  const attach = load('attachPointsSacrificeCosts', {
    Date, Map, String, log() {}, getPriceActionContext: () => ({}), isPriceActionContextCurrent: () => true,
    normalizePriceIdList: ids => ids.map(String), readNumeric, readCachedPlayerPrice: () => null,
    requestPlayerPricesForIds: async () => ({ prices: { 1: { eligibleUntil: now, solverMarketCost: 1000 } } }),
    computePointsSacrificeValues,
  });
  const players = [card(1, 84, { tradable: true }), card(2, 88, { isSpecial: true })];
  const model = await attach(players, { surplusPercent: 50 });
  assert.equal(model.model, 'value');
  assert.equal(model.priced, 1);
  assert.deepEqual(players.map(p => p.cost), [950, 33750]);
});

test('points overlay leads with points needed and reuses the squad solver summary', () => {
  const calls = [];
  const buildSolverLoadingSettingsSummary = (settings, poolFilters) => {
    calls.push(poolFilters);
    return [{ type: 'metric', label: 'Rating window' }, { type: 'group', label: 'Card types' }];
  };
  const build = load('buildPointsLoadingSummary', { buildSolverLoadingSettingsSummary });
  const pending = build({}, { needed: 120 });
  assert.equal(pending[0].label, 'Points needed');
  assert.equal(pending[0].value, '120');
  assert.equal(pending.length, 3);
  assert.equal(calls[0], null);
  build({}, { needed: -4, poolSize: 37 });
  assert.equal(calls[1].poolSize, 37);
  assert.equal(build({}, { needed: -4 })[0].value, '0');
});

test('sequence points plan solves each submission after the previous one', async () => {
  const plan = load('planPointsSubmissionBatches', {
    readNumeric: value => (value == null || !Number.isFinite(Number(value)) ? null : Number(value)),
    POINTS_MAX_PLANNED_BATCHES: 10,
  });
  const players = Array.from({ length: 8 }, (_, i) => ({ id: i + 1, sbsScore: 10 }));
  const calls = [];
  // Fake solver: takes up to `selectionLimit` players, complete when the target is met.
  const solve = async payload => {
    calls.push(payload);
    const need = payload.scoreRequirement - payload.submittedScore;
    const chosen = payload.players.slice(0, Math.min(payload.selectionLimit, Math.ceil(need / 10)));
    const score = chosen.length * 10;
    return { ok: true, selectedIds: chosen.map(p => p.id), selectedScore: score, complete: score >= need };
  };
  const result = await plan({ players, scoreRequirement: 70, submittedScore: 20, limit: 3, solve });
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(result.batches.map(b => b.ids))), [['1', '2', '3'], ['4', '5']]);
  assert.deepEqual(calls.map(c => c.submittedScore), [20, 50]);
  assert.equal(calls[1].players.length, 5, 'chosen players are not reused');

  const short = await plan({ players: players.slice(0, 2), scoreRequirement: 70, submittedScore: 0, limit: 3,
    solve: async () => ({ ok: true, selectedIds: [1, 2], selectedScore: 20, complete: false, completionReachable: false }) });
  assert.equal(short.ok, false);
  assert.match(short.reason, /70 needed/);
  const done = await plan({ players, scoreRequirement: 70, submittedScore: 70, limit: 3, solve });
  assert.deepEqual([done.ok, done.batches.length], [true, 0]);
});

test('points batches are submitted by item ID and squad conflicts are reported', async () => {
  const sent = [];
  let response = { success: true, data: { challengeCompleted: true } };
  const started = [];
  const services = { SBC: {
    submitOneClickChallenge: (challenge, set, ids) => { sent.push([challenge.id, set.id, ids]); return response; },
    initiateOneClickChallenge: challenge => { started.push(challenge.id); return { success: true }; },
  } };
  const globals = { sbcApiCall: async (_, fn) => fn(), observableReadToPromise: async value => value, services,
    observableMutationToPromise: async value => value, runGuardedSubmission: async (_, dispatch) => dispatch(),
    evictConfirmedEaItems() {}, getPriceActionContext: () => ({ key: 'k', epoch: 1 }),
    isPriceActionContextCurrent: () => true,
    isSparsePointsAcknowledgement: () => false }; // tested in the EA-native harness
  globals.ensurePointsChallengeStarted = load('ensurePointsChallengeStarted', globals);
  const submit = load('submitPointsBatch', globals);
  assert.deepEqual(JSON.parse(JSON.stringify(await submit({ id: 5 }, { id: 9 }, ['11', '12']))), { ok: true, data: { challengeCompleted: true } });
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0])), [5, 9, [11, 12]]);
  response = { success: false, status: 409, data: { itemViolations: [{ name: 'Squad', itemIds: [11, 12] }] } };
  assert.match((await submit({ id: 5 }, { id: 9 }, ['11'])).reason, /2 player\(s\) are in other squads/);
});

test('after multi submissions the Work Area drops its cached list and reloads in place', () => {
  const calls = [];
  const model = {
    clearSelection: () => calls.push('clear'), resetCache: () => calls.push('reset'),
    loadInitialPage: done => { calls.push('load'); done(); },
  };
  const controller = { getViewModel: () => model, _updateProgressBar: () => calls.push('progress'), _refreshCurrentPage: () => calls.push('refresh') };
  const refresh = load('refreshPointsWorkArea', { currentPointsController: controller, log() {} });
  refresh();
  assert.deepEqual(calls, ['clear', 'reset', 'progress', 'load', 'refresh']);
});

test('set solver shows a points target instead of squad requirements', () => {
  const build = load('buildPointsRequirementsSnapshot', {
    readNumeric: value => (value == null || !Number.isFinite(Number(value)) ? null : Number(value)),
  });
  const fresh = build({ scoreRequirement: 4500, submittedScore: 0 });
  assert.equal(fresh.requirementsNormalized[0], 'Points: Min. 4500');
  assert.equal(fresh.requirements.length, 0);
  assert.equal(build({ scoreRequirement: 4500, submittedScore: 1200 }).requirementsNormalized[0],
    'Points: Min. 4500 (1200 already submitted)');
});

test('a not-started points challenge is started before submitting, as EA does', async () => {
  const calls = [];
  let startResult = { success: true };
  const services = { SBC: {
    initiateOneClickChallenge: challenge => { calls.push(['start', challenge.id]); return startResult; },
    submitOneClickChallenge: (challenge, set, ids) => { calls.push(['submit', challenge.id]); return { success: true, data: {} }; },
  } };
  const globals = { sbcApiCall: async (_, fn) => fn(), observableReadToPromise: async value => value, services,
    observableMutationToPromise: async value => value, runGuardedSubmission: async (_, dispatch) => dispatch(),
    evictConfirmedEaItems() {}, getPriceActionContext: () => ({ key: 'k', epoch: 1 }),
    isPriceActionContextCurrent: () => true,
    isSparsePointsAcknowledgement: () => false }; // tested in the EA-native harness
  globals.ensurePointsChallengeStarted = load('ensurePointsChallengeStarted', globals);
  const submit = load('submitPointsBatch', globals);
  await submit({ id: 7, hasNotStarted: () => true }, { id: 1 }, ['3']);
  await submit({ id: 8, hasNotStarted: () => false }, { id: 1 }, ['4']);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['start', 7], ['submit', 7], ['submit', 8]]);
  startResult = { success: false, status: 500 };
  const failed = await submit({ id: 9, hasNotStarted: () => true }, { id: 1 }, ['5']);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /could not start/);
  assert.equal(calls.filter(c => c[0] === 'submit').length, 2, 'no submit after a failed start');
});
