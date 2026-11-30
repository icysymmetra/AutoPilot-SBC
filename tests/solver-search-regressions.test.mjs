import test from 'node:test';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { solveSquad, validateSquad } from '../solver/solver.js';
import { planCheapestSquad, planConstrainedSquad } from '../solver/exact-planner.js';
import { card, sizeRule, rule, objective, enumerate } from './solver-contract-reference.mjs';
import { fixture, solve, assertValid } from './solver-contract-support.mjs';

test('large club diversity repair survives hundreds of irrelevant cheap choices', () => {
  const input = fixture('cases/minimal-diversity.json');
  input.players.push(...Array.from({ length: 240 }, (_, i) => card(90000 + i, { leagueId: 1, solverMarketCost: 200 })));
  const result = solve(input); assertValid(result);
  assert.ok(result.result.stats.exactPlanner.method);
});

test('large club replacement search improves the real completion case beyond its original candidate count', () => {
  const input = fixture('cases/partial-cost.json'), oracle = enumerate(input.players, input.rules);
  input.players.push(...Array.from({ length: 120 }, (_, i) => card(91000 + i, { rating: 85, solverMarketCost: 1000000 })));
  const result = solve(input); assertValid(result);
  assert.ok(objective(result.chosen, 150) <= oracle.bestFriction.score);
  assert.equal(result.result.stats.exactPlanner.optimality, 'bounded_search');
});

test('direct solve entry applies user exclusions to both heuristic and purchase planning', () => {
  const players = Array.from({ length: 13 }, (_, i) => card(100 + i, { rating: 85, solverMarketCost: i < 2 ? 200 : 1000 }));
  const r = solveSquad({ players, requirementsNormalized: [sizeRule(11), rule('team_rating', 'min', 85)],
    filters: { allowConceptPlayers: true, excludedPlayerIds: [players[0].id, players[1].id] } });
  assert.equal(r.solved, true);
  assert.ok(r.solutions[0].every(id => ![players[0].id, players[1].id].includes(id)));
});

test('native rarity groups use membership rather than matching a rareflag number', () => {
  const players = Array.from({ length: 11 }, (_, i) => card(200 + i, { rarityId: 1, groups: [77] }));
  const requirementsNormalized = [sizeRule(11), rule('player_rarity_group', 'min', 11, 77)];
  assert.equal(validateSquad({ players, requirementsNormalized }).valid, true);
  assert.equal(validateSquad({ players: players.map(p => ({ ...p, rarityId: 77, groups: [] })), requirementsNormalized }).valid, false);
});

test('native base identity rejects two card versions and search finds a different player', () => {
  const players = Array.from({ length: 12 }, (_, i) => card(300 + i, { rating: 85, solverMarketCost: 1000 + i * 50,
    databaseId: i < 2 ? 12345 : 20000 + i }));
  const rules = [sizeRule(11), rule('team_rating', 'min', 85)];
  assert.equal(validateSquad({ players: players.slice(0, 11), requirementsNormalized: rules }).valid, false);
  const answer = solve({ players, rules }); assertValid(answer);
  assert.equal(new Set(answer.chosen.map(p => p.databaseId)).size, 11);
  const exact = planCheapestSquad({ players, squadSize: 11, ratingTarget: 85, costOf: p => p.solverMarketCost });
  assert.equal(exact.players.length, 11);
  assert.equal(new Set(exact.players.map(p => p.databaseId)).size, 11);
});

test('an expired exact-search budget stops before precomputation and evaluation', () => {
  const players = Array.from({ length: 1000 }, (_, i) => card(10000 + i, { rating: 60 + i % 35 }));
  const start = Date.now();
  const r = planCheapestSquad({ players, squadSize: 11, ratingTarget: 89, costOf: () => 500, deadlineAt: start - 1 });
  assert.equal(r.timedOut, true); assert.equal(r.players, null); assert.ok(Date.now() - start < 100);
  const small = planConstrainedSquad({ players: players.slice(0, 20), squadSize: 11, costOf: () => 500,
    accepts: () => { throw Error('Expired search evaluated a squad'); }, deadlineAt: start - 1 });
  assert.equal(small.timedOut, true);
});

test('large rating plans keep exact cost search with dominated duplicate versions', () => {
  const players = Array.from({ length: 110 }, (_, i) => card(5000 + i, { databaseId: 8000 + Math.floor(i / 2),
    rating: 85, solverMarketCost: i % 2 ? 5000 : 1000 }));
  const answer = solve({ players, rules: [sizeRule(11), rule('team_rating', 'min', 85)] }); assertValid(answer);
  assert.equal(answer.spend, 11000); assert.equal(new Set(answer.chosen.map(p => p.databaseId)).size, 11);
  assert.notEqual(answer.result.stats.exactPlanner.optimality, 'bounded_search');
});

test('an unusably expensive alternate version cannot worsen large quota plans', () => {
  let seed = 1; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  for (let trial = 0; trial < 6; trial++) {
    const players = Array.from({ length: 160 }, (_, i) => {
      const r = 78 + Math.floor(random() * 12);
      return card(5000 + i, { databaseId: 8000 + i, rating: r,
        leagueId: 1 + Math.floor(random() * 4), nationId: 1 + Math.floor(random() * 5),
        solverMarketCost: Math.round(300 + 1.45 ** (r - 78) * 400 * (0.6 + random())) });
    });
    const rules = [sizeRule(11), rule('team_rating', 'min', 84), rule('league_id', 'min', 4, 2), rule('nation_id', 'min', 3, 3)];
    const base = solve({ players, rules }); assertValid(base);
    const extended = solve({ players: [...players, card(9999, { databaseId: 8000, rating: 95,
      leagueId: 2, nationId: 3, solverMarketCost: 900000 })], rules }); assertValid(extended);
    assert.ok(extended.spend <= base.spend, `Trial ${trial}: irrelevant version worsened ${base.spend} to ${extended.spend}`);
  }
});

test('identity aliases overlap without mixing native database and asset namespaces', () => {
  const tail = Array.from({ length: 9 }, (_, i) => card(3000 + i, { databaseId: 50000 + i }));
  const version = card(2000, { databaseId: 100, iconId: 55, assetId: 1000 });
  const missingIcon = card(2001, { databaseId: 100, assetId: 1001 });
  assert.equal(validateSquad({ players: [version, missingIcon, ...tail], requirementsNormalized: [sizeRule(11)] }).valid, false);
  const otherIconVersion = card(2002, { databaseId: 101, iconId: 55, assetId: 1002 });
  assert.equal(validateSquad({ players: [version, otherIconVersion, ...tail], requirementsNormalized: [sizeRule(11)] }).valid, false);
  const unrelated = card(2003, { databaseId: 1000, assetId: 9999 });
  assert.equal(validateSquad({ players: [version, unrelated, ...tail], requirementsNormalized: [sizeRule(11)] }).valid, true,
    'A database number is not an asset number');
  const instanceOnly = card(4000, { id: 123, definitionId: undefined });
  const cardDefinition = card(4001, { definitionId: 123 });
  assert.equal(validateSquad({ players: [instanceOnly, cardDefinition, ...tail], requirementsNormalized: [sizeRule(11)] }).valid, true,
    'An item instance number is not a card definition number');
});

// ---- Player level: EA states quota versus gate in the count, in every web-app language ----
const levelSquad = tiers => tiers.map((tier, i) => card(5000 + i, { concept: false, rating: tier === 3 ? 80 : tier === 2 ? 70 : 60, teamId: 600 + i }));
const levelRule = (count, label) => ({ ...rule('player_level', 'min', count, 2), label });

test('a player_level quota counts only its exact tier, whatever language the label is in', () => {
  const fourSilverSevenGold = levelSquad([2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3]);
  const fiveSilverSixBronze = levelSquad([2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1]);
  for (const label of ['Min. 5 Players: Silver', 'Min. 5 Spieler: Silber', 'Min. 5 joueurs : Argent', 'Min. 5 giocatori: Argento',
    'Mín. 5 jugadores: Plata', 'Mín. 5 jogadores: Prata', 'Min. 5 spelers: Zilver', 'Min. 5 zawodników: Srebro', null]) {
    const rules = [sizeRule(11), levelRule(5, label)];
    assert.equal(validateSquad({ players: fourSilverSevenGold, requirementsNormalized: rules }).valid, false, `${label}: golds counted as silver`);
    assert.equal(validateSquad({ players: fiveSilverSixBronze, requirementsNormalized: rules }).valid, true, `${label}: valid quota rejected`);
    assert.equal(solveSquad({ players: fourSilverSevenGold, requirementsNormalized: rules }).solved, false, `${label}: solver used golds`);
  }
});

test('a player_level rule for every player (count -1) stays a minimum-tier gate in any language', () => {
  for (const label of ['Player Level: Min. Silver', 'Spielerstufe: Min. Silber', 'Niveau des joueurs : Min. Argent', null]) {
    const rules = [sizeRule(11), levelRule(-1, label)];
    assert.equal(validateSquad({ players: levelSquad([2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2]), requirementsNormalized: rules }).valid, true, String(label));
    assert.equal(validateSquad({ players: levelSquad([1, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2]), requirementsNormalized: rules }).valid, false, String(label));
  }
});

// ---- Completion search: tight exact distinct counts the constructive search misses ----
const COUNT_IN_VALUE = new Set(['league_count', 'club_count', 'nation_count', 'same_league_count', 'same_club_count', 'same_nation_count', 'team_rating']);
const transport = (rules, n) => [sizeRule(n), ...rules.map(r => COUNT_IN_VALUE.has(r.type)
  ? { type: r.type, op: r.op, count: -1, value: [r.count] } : { type: r.type, op: r.op, count: r.count, value: r.value })];

test('frozen fuzz clubs that only fit a non-obvious exact league/nation/club count are solved', () => {
  const { cases } = JSON.parse(fs.readFileSync(new URL('./fixtures/solver-webapp-fuzz/club-known-failing.json', import.meta.url), 'utf8'));
  assert.equal(cases.length, 4);
  for (const c of cases) {
    const requirementsNormalized = transport(c.rules, c.n);
    const result = solveSquad({ players: structuredClone(c.club), requirementsNormalized, squadSlots: [], requiredPlayers: c.n,
      filters: { allowConceptPlayers: c.generation, excludeSpecial: true } });
    assert.equal(result.solved, true, c.name);
    const byId = new Map(c.club.map(p => [String(p.id), p]));
    const squad = result.solutions[0].filter(id => id != null).map(id => byId.get(String(id)));
    assert.equal(validateSquad({ players: squad, requirementsNormalized, requiredPlayers: c.n }).valid, true, c.name);
    assert.equal(result.stats.completion?.used, true, `${c.name}: expected the completion search to supply the squad`);
  }
});

test('the completion search never runs after a normal solve and stays inside its budget when nothing fits', () => {
  const easy = solveSquad({ players: Array.from({ length: 14 }, (_, i) => card(7000 + i, { concept: false })), requirementsNormalized: [sizeRule(11)] });
  assert.equal(easy.solved, true);
  assert.equal(easy.stats.completion, undefined);
  // 30 owned cards across 3 leagues cannot make "exactly 5 leagues".
  const players = Array.from({ length: 30 }, (_, i) => card(7100 + i, { concept: false, leagueId: 1 + (i % 3), teamId: 800 + i }));
  const started = Date.now();
  const none = solveSquad({ players, requirementsNormalized: transport([{ type: 'league_count', op: 'exact', count: 5 }], 11) });
  assert.equal(none.solved, false);
  assert.equal(none.stats.completion?.found, false);
  assert.ok(Date.now() - started < 5000, `unsolvable solve took ${Date.now() - started} ms`);
});
