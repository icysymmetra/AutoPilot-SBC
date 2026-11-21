// Exact purchase planning: the cheapest valid squad from owned cards plus
// priced concepts, the owned-versus-buy value check, and the rating search
// hint that concept fallback depends on.
import test from "node:test";
import assert from "node:assert/strict";
import { planCheapestSquad, plannerSquadRating } from "../solver/exact-planner.js";
import { planCheapestSquadByPerson } from "./experimental/person-group-planner.mjs";
import { buildSolverContext, getSquadRating, solveSquad } from "../solver/solver.js";

const seeded = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

test("planner returns the brute-force optimum on random small pools", () => {
  const rnd = seeded(4);
  for (let round = 0; round < 150; round += 1) {
    const n = 3 + Math.floor(rnd() * 4);
    const pool = Array.from({ length: 10 + Math.floor(rnd() * 6) }, (_, i) => ({
      definitionId: i,
      rating: 70 + Math.floor(rnd() * 20),
      nation: Math.floor(rnd() * 3),
      rare: rnd() < 0.5,
      cost: Math.round(rnd() * 5000),
    }));
    const target = 74 + Math.floor(rnd() * 12);
    const quotas = rnd() < 0.6 ? [{ predicate: (p) => p.nation === 0, min: 1 + Math.floor(rnd() * 2) }] : [];
    if (rnd() < 0.4) quotas.push({ predicate: (p) => p.rare, min: 1 + Math.floor(rnd() * n) });
    let best = Infinity;
    const search = (start, chosen) => {
      if (chosen.length === n) {
        if (plannerSquadRating(chosen.map((p) => p.rating)) >= target &&
          quotas.every((q) => chosen.filter(q.predicate).length >= q.min)) {
          best = Math.min(best, chosen.reduce((a, p) => a + p.cost, 0));
        }
        return;
      }
      for (let i = start; i < pool.length; i += 1) {
        chosen.push(pool[i]);
        search(i + 1, chosen);
        chosen.pop();
      }
    };
    search(0, []);
    const plan = planCheapestSquad({ players: pool, squadSize: n, ratingTarget: target, quotas, costOf: (p) => p.cost });
    assert.equal(plan?.players ? plan.cost : Infinity, best, `round ${round}`);
    const grouped = planCheapestSquadByPerson({ players: pool, squadSize: n, ratingTarget: target, quotas, costOf: p => p.cost });
    assert.equal(grouped?.players ? grouped.cost : Infinity, best, `grouped round ${round}`);
  }
});

test("planner rating rule matches the solver's EA team rating", () => {
  const rnd = seeded(11);
  for (let round = 0; round < 2000; round += 1) {
    const ratings = Array.from({ length: 11 }, () => 70 + Math.floor(rnd() * 22));
    assert.equal(plannerSquadRating(ratings), getSquadRating(ratings.map((rating) => ({ rating }))));
  }
});

test("identity branching matches independent enumeration with incomparable useful versions", () => {
  const random = seeded(17);
  for (let round = 0; round < 40; round++) {
    const people = Array.from({ length: 7 }, (_, person) => Array.from({ length: 2 }, (_, version) => ({
      id: person * 2 + version, definitionId: person * 2 + version, databaseId: person + 1,
      rating: 75 + Math.floor(random() * 18), cost: 100 + Math.floor(random() * 4000), nation: Math.floor(random() * 3),
    })));
    const target = 80 + Math.floor(random() * 7), minimum = 1 + Math.floor(random() * 2);
    let best = Infinity;
    const visit = (index, chosen, cost) => {
      if (chosen.length === 4) {
        // Independent arithmetic, plus one option per real person by construction.
        const avg = chosen.reduce((sum, p) => sum + p.rating, 0) / 4;
        const adjusted = avg + chosen.reduce((sum, p) => sum + Math.max(0, p.rating - avg), 0) / 4;
        const rounded = Math.round(adjusted * 100) / 100, floor = Math.floor(rounded);
        const rating = floor + (rounded - floor >= 0.96 - 1e-9 ? 1 : 0);
        if (rating >= target && chosen.filter(p => p.nation === 1).length >= minimum) best = Math.min(best, cost);
        return;
      }
      if (index === people.length) return;
      visit(index + 1, chosen, cost);
      for (const player of people[index]) visit(index + 1, [...chosen, player], cost + player.cost);
    };
    visit(0, [], 0);
    const plan = planCheapestSquad({ players: people.flat(), squadSize: 4, ratingTarget: target,
      quotas: [{ predicate: p => p.nation === 1, min: minimum }], costOf: p => p.cost });
    assert.equal(plan?.players ? plan.cost : Infinity, best, `Round ${round}`);
    const grouped = planCheapestSquadByPerson({ players: people.flat(), squadSize: 4, ratingTarget: target,
      quotas: [{ predicate: p => p.nation === 1, min: minimum }], costOf: p => p.cost });
    assert.equal(grouped?.players ? grouped.cost : Infinity, best, `Grouped round ${round}`);
    if (plan?.players) assert.equal(new Set(plan.players.map(p => p.databaseId)).size, 4);
  }
});

test('unsupported quota capacity has an explicit diagnostic and repeated object references remain one card', () => {
  const a = { definitionId: 10, databaseId: 20, rating: 85, cost: 100 };
  const b = { definitionId: 11, databaseId: 21, rating: 85, cost: 400 };
  const plan = planCheapestSquad({ players: [a, b, a], squadSize: 2, ratingTarget: 85, costOf: p => p.cost });
  assert.equal(plan.cost, 500); assert.equal(new Set(plan.players).size, 2);
  const unsupported = planCheapestSquad({ players: [a, b], squadSize: 11,
    quotas: Array.from({ length: 4 }, () => ({ predicate: () => true, min: 8 })), costOf: p => p.cost });
  assert.equal(unsupported.players, null); assert.equal(unsupported.unsupportedReason, 'unsupported_quota_space');
});

test('clustered versions retain a valid incumbent when the exact proof exceeds the budget', () => {
  let seed = 11; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
  const players = [];
  for (let person = 0; person < 40; person++) {
    const factor = 0.3 + random() * 2, league = 1 + Math.floor(random() * 4), nation = 1 + Math.floor(random() * 5);
    for (let version = 0; version < 6; version++) {
      const rating = 80 + Math.floor(random() * 12);
      players.push({ id: `c${person}_${version}`, definitionId: person * 100 + version, databaseId: person + 1000,
        rating, leagueId: random() < 0.5 ? league : 1 + Math.floor(random() * 4), nationId: nation,
        cost: Math.round(1.4 ** (rating - 80) * 500 * factor) });
    }
  }
  const plan = planCheapestSquad({ players, squadSize: 11, ratingTarget: 86,
    quotas: [{ min: 4, predicate: p => p.leagueId === 2 }, { min: 2, predicate: p => p.nationId === 3 }],
    costOf: p => p.cost, deadlineAt: Date.now() + 1500 });
  assert.equal(plan.players.length, 11); assert.equal(new Set(plan.players.map(p => p.databaseId)).size, 11);
  assert.ok(plannerSquadRating(plan.players.map(p => p.rating)) >= 86);
  assert.ok(plan.players.filter(p => p.leagueId === 2).length >= 4);
  assert.ok(plan.players.filter(p => p.nationId === 3).length >= 2);
  assert.equal(typeof plan.timedOut, 'boolean');
});

const ratingRules = (target, extra = []) => [
  { type: "players_in_squad", key: -1, op: "exact", count: 11, target: 11, values: [11], label: "Players: 11" },
  { type: "team_rating", op: "min", count: target, target, values: [target], label: `Team Rating: Min. ${target}` },
  ...extra,
];
let nextId = 1;
const card = ({ rating, concept = false, price = null, value = null, nation = 1, tradable = false }) => {
  const id = nextId++;
  return {
    id: concept ? `concept:${id}` : id,
    definitionId: id,
    conceptId: concept ? id : null,
    rating,
    rarityId: 1,
    nationId: nation,
    leagueId: 13,
    teamId: 100 + (id % 17),
    preferredPositionName: "CM",
    alternativePositionNames: ["CM"],
    concept,
    isConcept: concept,
    tradable: concept || tradable,
    isTradeable: concept || tradable,
    isUntradeable: !(concept || tradable),
    solverMarketCost: price,
    marketPrice: price,
    solverOwnedValue: value,
  };
};
const solve = (players, rules, filters = {}) =>
  solveSquad(buildSolverContext({
    players,
    requirementsNormalized: rules,
    requiredPlayers: 11,
    filters: { allowConceptPlayers: true, excludeSpecial: true, ...filters },
  }));
const conceptCoins = (result, players) => {
  const byId = new Map(players.map((p) => [String(p.id), p]));
  return (result.solutions[0] ?? []).reduce((sum, id) => {
    const player = byId.get(String(id));
    return sum + (player?.concept ? player.solverMarketCost : 0);
  }, 0);
};

test("a thin club buys the cheapest squad, using its own fodder", () => {
  const owned = [75, 76, 76, 76].map((rating) => card({ rating, value: 325 }));
  const concepts = [
    ...Array.from({ length: 11 }, () => card({ rating: 83, concept: true, price: 700 })),
    ...Array.from({ length: 11 }, () => card({ rating: 81, concept: true, price: 650 })),
    ...Array.from({ length: 6 }, () => card({ rating: 85, concept: true, price: 2500 })),
  ];
  const players = [...owned, ...concepts];
  const result = solve(players, ratingRules(82));
  assert.ok(result.solutions.length);
  assert.equal(result.stats.exactPlanner?.used, true);
  // Seven 83s plus the four owned cards is the cheapest TR 82 here.
  assert.equal(conceptCoins(result, players), 7 * 700);
});

test("an empty club still gets the cheapest all-bought squad", () => {
  const concepts = [
    ...Array.from({ length: 11 }, () => card({ rating: 84, concept: true, price: 950 })),
    ...Array.from({ length: 6 }, () => card({ rating: 85, concept: true, price: 2500 })),
    ...Array.from({ length: 4 }, () => card({ rating: 87, concept: true, price: 7200 })),
  ];
  const result = solve(concepts, ratingRules(85));
  assert.ok(result.solutions.length);
  // 84 x6 + 85 x4 + 87 is the cheapest 85 from this pool.
  assert.equal(conceptCoins(result, concepts), 6 * 950 + 4 * 2500 + 7200);
});

test("a ready owned squad is kept unless buying saves the set margin", () => {
  const owned = [
    ...Array.from({ length: 7 }, () => card({ rating: 76, value: 325 })),
    ...[86, 86, 88, 88].map((rating) => card({ rating, tradable: true, value: rating === 88 ? 10700 : 4750 })),
  ];
  const concepts = Array.from({ length: 11 }, () => card({ rating: 83, concept: true, price: 700 }));
  const players = [...owned, ...concepts];
  const kept = solve(players, ratingRules(82));
  assert.equal(kept.stats.conceptCount ?? 0, 0, "no margin set: owned squad stands");
  const swapped = solve(players, ratingRules(82), { conceptSwapMinSaving: 5000 });
  assert.ok(swapped.stats.exactPlanner?.valueSwap, "buying 83s saves far more than 5,000");
  assert.ok(swapped.stats.conceptCount > 0);
  const tooSmall = solve(players, ratingRules(82), { conceptSwapMinSaving: 100000 });
  assert.equal(tooSmall.stats.conceptCount ?? 0, 0);
});

test("a nation quota is met by buying only what is missing", () => {
  const owned = Array.from({ length: 30 }, () => card({ rating: 80, value: 325, nation: 1 }));
  const concepts = [
    ...Array.from({ length: 5 }, () => card({ rating: 64, concept: true, price: 200, nation: 7 })),
    ...Array.from({ length: 5 }, () => card({ rating: 82, concept: true, price: 700, nation: 7 })),
  ];
  const players = [...owned, ...concepts];
  const rules = ratingRules(75, [{ type: "nation_id", op: "min", count: 2, value: [7], label: "Nation: Min. 2" }]);
  const result = solve(players, rules);
  assert.ok(result.solutions.length);
  assert.equal(conceptCoins(result, players), 400);
});

test("the rating search hint is not blocked by excluding special cards", () => {
  const owned = Array.from({ length: 30 }, () => card({ rating: 76, value: 325 }));
  const result = solveSquad(buildSolverContext({
    players: owned,
    requirementsNormalized: ratingRules(84),
    requiredPlayers: 11,
    filters: { allowConceptPlayers: true, excludeSpecial: true },
  }));
  const hint = result.stats.scopeAnalysis.searchHints.find((entry) => entry.reason === "rating_shortfall");
  assert.ok(hint, "rating hint exists");
  assert.deepEqual(hint.blockedBySettings, []);
  assert.ok(hint.ratingBand.min < 84, "searches just under the target too");
});
