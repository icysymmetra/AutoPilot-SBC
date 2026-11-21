// Exact cheapest-squad planner for SBCs whose requirements are a team rating
// minimum plus "at least k players matching X" quotas (nation, league, club,
// rarity, quality...). Chemistry, unique-count and max quotas are out of
// scope; the caller decides eligibility and validates the result.
//
// EA team rating: adj = avg + sum(max(0, r - avg)) / n, rounded to 2 decimals,
// floored, plus one when the decimal is >= 0.96. With S = sum of ratings this
// is n^2 * adj = n*S + sum(max(0, n*r - S)), so for a fixed S the requirement
// is a linear "excess >= need" constraint. For each S we run a dynamic
// programme over (cards taken, rating sum, capped quota counts) keeping a
// Pareto front of (excess, cost), and return the cheapest squad over all S.

const ROUND_SLACK = 0.045; // round2(adj) >= T - 0.04  <=>  adj >= T - 0.045

export const ratingSlackNeed = (n, target, S) =>
  Math.ceil(n * n * (target - ROUND_SLACK) - 1e-9) - n * S;

const planRelaxedSquad = ({
  players = [],
  squadSize = 11,
  ratingTarget = null,
  quotas = [],
  costOf,
  deadlineAt = Infinity,
  maxStates = 400000,
  upperBound = Infinity,
} = {}) => {
  const n = Math.max(1, Math.floor(squadSize));
  const target = Number.isFinite(ratingTarget) ? ratingTarget : null;
  const quotaList = quotas.filter((q) => q && typeof q.predicate === "function" && q.min > 0);
  const caps = quotaList.map((q) => Math.min(n, Math.ceil(q.min)));
  if (caps.some((cap, i) => quotaList[i].min > n)) return null;
  const quotaRadix = caps.map((cap) => cap + 1);
  const quotaSpace = quotaRadix.reduce((a, b) => a * b, 1);
  if (quotaSpace > 4096) return null;

  // This is a relaxation: versions/copies are separate alternatives. The
  // identity-aware wrapper branches only if the relaxed answer repeats a person.
  const byDefinition = new Map();
  for (const [index, player] of players.entries()) {
    if (Date.now() >= deadlineAt) return { players: null, timedOut: true };
    const rating = Number(player?.rating);
    const cost = costOf(player);
    if (!Number.isFinite(rating) || !Number.isFinite(cost) || cost < 0) continue;
    const key = player?.id != null ? `i:${player.id}` : `row:${index}`;
    const current = byDefinition.get(key);
    if (!current || cost < current.cost) byDefinition.set(key, { player, rating, cost });
  }
  const items = [...byDefinition.values()];
  for (const item of items) {
    if (Date.now() >= deadlineAt) return { players: null, timedOut: true };
    item.mask = 0;
    quotaList.forEach((q, i) => { if (q.predicate(item.player)) item.mask |= 1 << i; });
  }
  // Raising a card's rating never lowers the team rating, so a card beaten by
  // n others (rated at least as high, no dearer, matching every quota it
  // matches) can never be needed: one of those n is always free to take its place.
  items.sort((a, b) => b.rating - a.rating || a.cost - b.cost);
  const kept = [];
  for (const item of items) {
    let dominators = 0;
    for (const other of kept) {
      if (other.cost <= item.cost && (other.mask & item.mask) === item.mask) {
        dominators += 1;
        if (dominators >= n) break;
      }
    }
    if (dominators < n) kept.push(item);
  }
  // Groups share rating and quota signature; inside a group the cheapest go first.
  const groups = new Map();
  for (const item of kept) {
    const mask = item.mask;
    const key = `${item.rating}|${mask}`;
    if (!groups.has(key)) groups.set(key, { rating: item.rating, mask, items: [] });
    groups.get(key).items.push(item);
  }
  const groupList = [...groups.values()].map((g) => {
    g.items.sort((a, b) => a.cost - b.cost);
    g.items = g.items.slice(0, n);
    g.prefix = [0];
    for (const item of g.items) g.prefix.push(g.prefix[g.prefix.length - 1] + item.cost);
    return g;
  }).sort((a, b) => b.rating - a.rating);
  if (groupList.reduce((a, g) => a + g.items.length, 0) < n) return null;
  // Suffix rating bounds let a partial state prove it can still hit S exactly.
  const suffixMin = new Array(groupList.length + 1).fill(Infinity);
  const suffixMax = new Array(groupList.length + 1).fill(-Infinity);
  for (let i = groupList.length - 1; i >= 0; i -= 1) {
    suffixMin[i] = Math.min(suffixMin[i + 1], groupList[i].rating);
    suffixMax[i] = Math.max(suffixMax[i + 1], groupList[i].rating);
  }

  // comp[gi][k * width + s]: cheapest way to take k more cards from groups
  // gi.. with rating sum exactly s (quotas and excess ignored). It is a lower
  // bound for every partial state and is shared by all sums S.
  const maxRating = Math.max(...groupList.map((g) => g.rating));
  const width = n * maxRating + 1;
  const comp = new Array(groupList.length + 1);
  comp[groupList.length] = new Float64Array((n + 1) * width).fill(Infinity);
  comp[groupList.length][0] = 0;
  for (let gi = groupList.length - 1; gi >= 0; gi -= 1) {
    if (Date.now() >= deadlineAt) return { players: null, timedOut: true };
    const g = groupList[gi];
    const below = comp[gi + 1];
    const here = Float64Array.from(below);
    for (let k = 1; k <= n; k += 1) {
      for (let take = 1; take <= Math.min(k, g.items.length); take += 1) {
        const add = g.prefix[take];
        const shift = take * g.rating;
        const fromBase = (k - take) * width;
        const toBase = k * width;
        for (let s = shift; s < width; s += 1) {
          const value = below[fromBase + s - shift] + add;
          if (value < here[toBase + s]) here[toBase + s] = value;
        }
      }
    }
    comp[gi] = here;
  }
  const compAny = comp.map((table) => {
    const out = new Float64Array(n + 1).fill(Infinity);
    for (let k = 0; k <= n; k += 1) for (let s = 0; s < width; s += 1) out[k] = Math.min(out[k], table[k * width + s]);
    return out;
  });

  const addQuota = (qIndex, mask, take) => {
    if (!take || !mask) return qIndex;
    let index = qIndex, mul = 1, out = 0;
    for (let i = 0; i < caps.length; i += 1) {
      let digit = index % quotaRadix[i];
      index = Math.floor(index / quotaRadix[i]);
      if (mask & (1 << i)) digit = Math.min(caps[i], digit + take);
      out += digit * mul;
      mul *= quotaRadix[i];
    }
    return out;
  };
  const fullQuota = caps.reduce((acc, cap, i) => acc + cap * quotaRadix.slice(0, i).reduce((a, b) => a * b, 1), 0);

  let best = null;
  let bound = Number.isFinite(upperBound) ? upperBound : Infinity;
  let statesVisited = 0;
  let timedOut = false, termination = 'completed';
  const runForSum = (S, need) => {
    // Front entries: { w, cost, prev, group, take }. w is capped at need.
    let layer = new Map();
    const startKey = 0;
    layer.set(startKey, [{ w: 0, cost: 0, prev: null, group: -1, take: 0, k: 0, sum: 0, q: 0 }]);
    for (let gi = 0; gi < groupList.length; gi += 1) {
      if (Date.now() >= deadlineAt) { timedOut = true; termination = 'time_budget'; return; }
      const g = groupList[gi];
      const unitW = S == null ? 0 : Math.max(0, n * g.rating - S);
      const next = new Map();
      const push = (entry) => {
        const key = (entry.k * 2048 + entry.sum) * quotaSpace + entry.q;
        let front = next.get(key);
        if (!front) { next.set(key, [entry]); return; }
        for (const other of front) if (other.w >= entry.w && other.cost <= entry.cost) return;
        front = front.filter((other) => !(entry.w >= other.w && entry.cost <= other.cost));
        front.push(entry);
        next.set(key, front);
      };
      for (const front of layer.values()) {
        for (const entry of front) {
          const room = n - entry.k;
          const maxTake = Math.min(room, g.items.length);
          for (let take = 0; take <= maxTake; take += 1) {
            const k = entry.k + take;
            const sum = entry.sum + take * g.rating;
            const left = n - k;
            if (S != null) {
              if (sum > S) break;
              if (left > 0 && (sum + left * suffixMin[gi + 1] > S || sum + left * suffixMax[gi + 1] < S)) continue;
              if (left === 0 && sum !== S) continue;
            } else if (left > 0 && !Number.isFinite(suffixMin[gi + 1])) continue;
            const cost = entry.cost + g.prefix[take];
            if (cost >= bound) break;
            const rest = S != null ? comp[gi + 1][left * width + (S - sum)] : compAny[gi + 1][left];
            if (!(cost + rest < bound)) continue;
            const w = need == null ? 0 : Math.min(need, entry.w + take * unitW);
            // Remaining groups are rated no higher, so they add at most this much excess.
            if (need != null && left > 0 && w + left * Math.max(0, n * suffixMax[gi + 1] - S) < need) continue;
            if (need != null && left === 0 && w < need) continue;
            push({ w, cost, prev: entry, group: gi, take, k, sum, q: addQuota(entry.q, g.mask, take) });
            statesVisited += 1;
          }
        }
      }
      if (statesVisited > maxStates * 40) { timedOut = true; termination = 'state_budget'; return; }
      layer = next;
      if (layer.size > maxStates) { timedOut = true; termination = 'state_budget'; return; }
    }
    for (const front of layer.values()) {
      for (const entry of front) {
        if (entry.k !== n || entry.q !== fullQuota) continue;
        if (need != null && entry.w < need) continue;
        if (entry.cost < bound) { best = { cost: entry.cost, entry, S }; bound = entry.cost; }
      }
    }
  };

  if (target == null) {
    runForSum(null, null);
  } else {
    const ratings = groupList.map((g) => g.rating);
    const lo = n * Math.min(...ratings);
    const hi = n * Math.max(...ratings);
    // Sums nearest the target first: they hold the cheap answers, which then
    // prune the far sums.
    const sums = [];
    for (let S = lo; S <= hi; S += 1) sums.push(S);
    sums.sort((a, b) => Math.abs(a - n * target) - Math.abs(b - n * target));
    for (const S of sums) {
      if (S >= width || !(comp[0][n * width + S] < bound)) continue;
      const need = Math.max(0, ratingSlackNeed(n, target, S));
      runForSum(S, need);
      if (timedOut) break;
    }
  }
  if (!best) return timedOut ? { timedOut: true, players: null, termination } : null;
  const chosen = [];
  for (let entry = best.entry; entry && entry.group >= 0; entry = entry.prev) {
    const g = groupList[entry.group];
    for (let i = 0; i < entry.take; i += 1) chosen.push(g.items[i].player);
  }
  return { players: chosen, cost: best.cost, timedOut, statesVisited, termination };
};

// The relaxed optimum is a lower bound for every valid squad. A unique-person
// relaxed answer is therefore already exact. For a repeated person, every
// valid answer can use at most one version of a conflicting person. Branch
// on the permitted version and retain an incumbent under one deadline.
export const planCheapestSquad = (options = {}) => {
  const { players = [], costOf, deadlineAt = Infinity, upperBound = Infinity } = options;
  const quotas = (options.quotas ?? []).filter(q => q && typeof q.predicate === 'function' && q.min > 0);
  const n = Math.max(1, Math.floor(options.squadSize ?? 11));
  const quotaSpace = quotas.reduce((space, q) => space * (Math.min(n, Math.ceil(q.min)) + 1), 1);
  if (quotaSpace > 4096) return { players: null, unsupportedReason: 'unsupported_quota_space', timedOut: false };
  const identityOf = resolvePlayerIdentities(players);
  let entries = [...new Set(players)].map((player, index) => ({ player, index, cost: costOf(player),
    mask: quotas.reduce((mask, q, i) => q.predicate(player) ? mask | (1 << i) : mask, 0) }))
    .filter(e => Number.isFinite(e.cost) && e.cost >= 0 && e.cost < upperBound);
  // Within one person, a no-dearer, no-lower-rated version satisfying every
  // matching minimum quota can substitute in any valid answer. Keep all
  // incomparable versions rather than disabling exact planning for the pool.
  const people = new Map();
  for (const e of entries) {
    const key = identityOf.get(e.player);
    if (!people.has(key)) people.set(key, []);
    people.get(key).push(e);
  }
  entries = entries.filter(e => !people.get(identityOf.get(e.player)).some(other => other !== e &&
    other.cost <= e.cost && Number(other.player.rating) >= Number(e.player.rating) && (other.mask & e.mask) === e.mask &&
    (other.cost < e.cost || Number(other.player.rating) > Number(e.player.rating) || other.mask !== e.mask || other.index < e.index)));
  const pending = [new Set()], seen = new Set();
  let best = null, bound = upperBound, timedOut = false, relaxations = 0, seeded = false, termination = 'completed';
  while (pending.length) {
    if (Date.now() >= deadlineAt || relaxations >= 4096) {
      timedOut = true; termination = Date.now() >= deadlineAt ? 'time_budget' : 'state_budget'; break;
    }
    const excluded = pending.pop(), signature = [...excluded].sort((a, b) => a - b).join(',');
    if (seen.has(signature)) continue;
    seen.add(signature);
    const available = entries.filter(e => !excluded.has(e.index) && e.cost < bound).map(e => e.player);
    const plan = planRelaxedSquad({ ...options, players: available, upperBound: bound });
    relaxations += 1;
    if (plan?.timedOut) { timedOut = true; termination = plan.termination ?? 'time_budget'; }
    if (!plan?.players) { if (plan?.timedOut) break; continue; }
    const identities = new Map(); let conflict = null;
    for (const player of plan.players) {
      const key = identityOf.get(player);
      if (identities.has(key)) { conflict = [identities.get(key), player]; break; }
      identities.set(key, player);
    }
    if (!conflict) {
      if (plan.cost < bound) { best = plan; bound = plan.cost; }
    } else {
      if (!seeded) {
        seeded = true;
        // One version per person gives a cheap feasible incumbent search.
        // Its optional timeout says nothing about the complete search proof.
        const target = options.ratingTarget ?? 0, byPerson = new Map();
        for (const e of entries) {
          const key = identityOf.get(e.player), previous = byPerson.get(key);
          const suitable = Number(e.player.rating) >= target, wasSuitable = previous && Number(previous.player.rating) >= target;
          if (!previous || suitable && !wasSuitable || suitable === wasSuitable &&
            (suitable ? e.cost < previous.cost : Number(e.player.rating) > Number(previous.player.rating))) byPerson.set(key, e);
        }
        const seed = planRelaxedSquad({ ...options, players: [...byPerson.values()].map(e => e.player),
          upperBound: bound, deadlineAt: Math.min(deadlineAt, Date.now() + 150) });
        if (seed?.players && seed.cost < bound) { best = seed; bound = seed.cost; }
      }
      const person = identityOf.get(conflict[0]);
      const versions = entries.filter(e => !excluded.has(e.index) && identityOf.get(e.player) === person);
      // A solution using none of these versions is included in every branch;
      // no extra 'use none' branch is needed for completeness.
      for (const allowed of versions.slice().reverse()) pending.push(new Set([...excluded,
        ...versions.filter(e => e !== allowed).map(e => e.index)]));
    }
    if (plan.timedOut) break; // An unfinished relaxation cannot prove a bound.
  }
  return best ? { ...best, timedOut, relaxations, termination } : timedOut ? { players: null, timedOut, relaxations, termination } : null;
};

// Same rating rule as the solver, for the planner's own checks.
export const plannerSquadRating = (ratings) => {
  const n = ratings.length;
  if (!n) return 0;
  const avg = ratings.reduce((a, b) => a + b, 0) / n;
  const adj = avg + ratings.reduce((a, r) => a + Math.max(0, r - avg), 0) / n;
  const rounded = Math.round(adj * 100 + 1e-9) / 100;
  const base = Math.floor(rounded + 1e-9);
  return base + (rounded - base >= 0.96 - 1e-9 ? 1 : 0);
};
// Small, structurally complex pools need no lossy reduction. Enumerate sets
// with a cost lower bound; the caller supplies the same final rule evaluator
// used by the solver. A deadline preserves the best validated incumbent.
export const planConstrainedSquad = ({ players, squadSize, costOf, accepts,
  canComplete = () => true, mandatoryIds = new Set(), upperBound = Infinity, deadlineAt = Infinity }) => {
  if (!Number.isInteger(squadSize) || squadSize < 1 || players.length > 22) return null;
  const entries = players.map(player => ({ player, cost: costOf(player) }))
    .filter(entry => Number.isFinite(entry.cost) && entry.cost >= 0)
    .sort((a, b) => a.cost - b.cost || b.player.rating - a.player.rating ||
      String(a.player.definitionId ?? a.player.id).localeCompare(String(b.player.definitionId ?? b.player.id)));
  const fixed = entries.filter(e => mandatoryIds.has(String(e.player.id)));
  if (fixed.length !== mandatoryIds.size || fixed.length > squadSize) return null;
  const available = entries.filter(e => !mandatoryIds.has(String(e.player.id)));
  const chosen = fixed.map(e => e.player);
  const used = new Set(chosen.map(getPlayerIdentityKey));
  if (used.size !== chosen.length) return null;
  const prefix = [0];
  for (const entry of available) prefix.push(prefix.at(-1) + entry.cost);
  let bound = upperBound, best = null, visited = 0, timedOut = false;
  const visit = (start, cost) => {
    visited += 1;
    if (Date.now() >= deadlineAt) timedOut = true;
    if (timedOut) return;
    const left = squadSize - chosen.length;
    if (available.length - start < left || cost + prefix[start + left] - prefix[start] >= bound) return;
    if (left && !canComplete(chosen, available.slice(start).map(e => e.player), left)) return;
    if (!left) {
      if (Date.now() < deadlineAt && accepts(chosen)) { bound = cost; best = chosen.slice(); }
      return;
    }
    for (let i = start; i <= available.length - left; i += 1) {
      const { player, cost: add } = available[i];
      if (cost + add >= bound) break;
      const key = getPlayerIdentityKey(player);
      if (used.has(key)) continue;
      used.add(key); chosen.push(player);
      visit(i + 1, cost + add);
      chosen.pop(); used.delete(key);
      if (timedOut) break;
    }
  };
  visit(0, fixed.reduce((sum, e) => sum + e.cost, 0));
  return { players: best, cost: best ? bound : null, timedOut, visited };
};

// Position-aware branch and bound for linked chemistry blocks. Slot cost
// minima are a relaxed lower bound (they may reuse a player), hence safe.
// Full rule validation remains with the caller. This is a bounded search,
// never a claim of a global optimum over a reduced catalogue.
export const planPositionedSquad = ({ players, positions, costOf, accepts,
  canExtend = () => true, mandatoryIds = new Set(), upperBound = Infinity, deadlineAt }) => {
  const entries = players.map(player => ({ player, cost: costOf(player) }))
    .filter(e => Number.isFinite(e.cost) && e.cost >= 0)
    .sort((a, b) => a.cost - b.cost || (Number(b.player.rating) || 0) - (Number(a.player.rating) || 0) ||
      String(a.player.definitionId ?? a.player.id).localeCompare(String(b.player.definitionId ?? b.player.id)));
  const slots = positions.map(position => entries.filter(e =>
    [e.player.preferredPositionName, ...(e.player.alternativePositionNames || [])].includes(position)))
    .sort((a, b) => a.length - b.length);
  if (!slots.length || slots.some(s => !s.length)) return null;
  const lower = new Array(slots.length + 1).fill(0);
  for (let i = slots.length - 1; i >= 0; i -= 1) lower[i] = lower[i + 1] + slots[i][0].cost;
  const chosen = [], used = new Set();
  let bound = upperBound, best = null, timedOut = false, visited = 0;
  const visit = (depth, cost) => {
    visited += 1;
    if (Date.now() >= deadlineAt) { timedOut = true; return; }
    if (cost + lower[depth] >= bound) return;
    if (depth === slots.length) {
      if ([...mandatoryIds].every(id => chosen.some(p => String(p.id) === id)) && accepts(chosen)) {
        best = chosen.slice(); bound = cost;
      }
      return;
    }
    for (const entry of slots[depth]) {
      if (cost + entry.cost + lower[depth + 1] >= bound) break;
      const key = getPlayerIdentityKey(entry.player);
      if (used.has(key)) continue;
      chosen.push(entry.player); used.add(key);
      if (canExtend(chosen, slots.length - depth - 1)) visit(depth + 1, cost + entry.cost);
      chosen.pop(); used.delete(key);
      if (timedOut) break;
    }
  };
  visit(0, 0);
  return { players: best, cost: best ? bound : null, timedOut, visited };
};

import { getPlayerIdentityKey, resolvePlayerIdentities } from './concept-players.js';
