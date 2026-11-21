// Streamlined SBC scores come from EA's eligible-item response. Never derive them
// from OVR: rarity, holographics, and future scoring changes affect their value.
const finite = value => value != null && Number.isFinite(Number(value)) ? Number(value) : null;

// Fallback only: the page normally supplies a coin value per card. This keeps
// the market's shape when it does not: cheapest FUT.GG console prices by rating
// (2026-11-06), with cards stuck at the market minimum (golds 81 and below,
// bronze, silver) treated as half-value surplus. Specials, TOTW/TOTS and
// evolutions keep a preservation multiple so base cards are spent first.
const FALLBACK_FLOORS = { 75: 650, 76: 650, 77: 650, 78: 650, 79: 650, 80: 650, 81: 650, 82: 675,
  83: 700, 84: 850, 85: 2300, 86: 4800, 87: 6800, 88: 11250, 89: 20500, 90: 34500, 91: 50000 };
const SPECIAL_PRESERVATION_FACTOR = 4;
const fallbackFloor = rating => rating < 65 ? 200 : rating < 75 ? 450 : FALLBACK_FLOORS[Math.min(91, rating)];

const itemCost = player => {
  const explicitCost = finite(player.cost);
  if (explicitCost != null && explicitCost >= 0) return explicitCost;
  const rating = Math.round(finite(player.rating) ?? 99);
  const special = Boolean(player.isSpecial || player.isTotw || player.isTots || player.isEvolution);
  return fallbackFloor(rating) * (rating <= 81 ? 0.5 : 0.95) *
    (player.isStorage ? 0.99 : 1) * (special ? SPECIAL_PRESERVATION_FACTOR : 1);
};

const gcd = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
const MAX_PLAN_CELLS = 40_000_000;
const SEED_SCORE_BUCKETS = 4000;
const MULTI_SUBMISSION_SAVING = 0.05;

// Count-limited cover DP on scores bucketed to at most SEED_SCORE_BUCKETS
// steps. Scores are rounded down and the target up, so any selection it
// returns really reaches the target. Exact when the target is at most 4,000
// points; otherwise within one bucket of overfill. It seeds the exact search
// below so large targets are not left at a greedy answer when time runs out.
const seedWithinLimit = (items, target, limit, deadline) => {
  const unit = Math.max(1, Math.ceil(target / SEED_SCORE_BUCKETS));
  const cap = Math.ceil(target / unit);
  const useful = items.filter(item => Math.floor(item.score / unit) > 0);
  const width = cap + 1, layer = width * (limit + 1);
  if (!useful.length || useful.length * layer > 160_000_000) return null;
  const dp = Array.from({ length: limit + 1 }, () => new Float64Array(width).fill(Infinity));
  dp[0][0] = 0;
  const took = new Uint8Array(Math.ceil(useful.length * layer / 8));
  const fromCap = new Int32Array(useful.length * (limit + 1)).fill(-1);
  for (let i = 0; i < useful.length; i++) {
    if (Date.now() > deadline) return null;
    const step = Math.floor(useful[i].score / unit), cost = useful[i].cost;
    for (let k = Math.min(limit, i + 1); k >= 1; k--) {
      const from = dp[k - 1], to = dp[k];
      for (let t = cap; t >= 0; t--) {
        const base = from[t]; if (base === Infinity) continue;
        const next = t + step >= cap ? cap : t + step, value = base + cost;
        if (value < to[next]) {
          to[next] = value;
          const bit = i * layer + k * width + next; took[bit >> 3] |= 1 << (bit & 7);
          if (next === cap) fromCap[i * (limit + 1) + k] = t;
        }
      }
    }
  }
  let count = -1;
  for (let k = 1; k <= limit; k++) if (dp[k][cap] < (count < 0 ? Infinity : dp[count][cap])) count = k;
  if (count < 0) return null;
  const chosen = [];
  for (let i = useful.length - 1, k = count, state = cap; i >= 0 && k > 0; i--) {
    const bit = i * layer + k * width + state;
    if (!(took[bit >> 3] & (1 << (bit & 7)))) continue;
    chosen.push(useful[i]);
    state = state === cap ? fromCap[i * (limit + 1) + k] : state - Math.floor(useful[i].score / unit);
    k--;
  }
  return chosen;
};

// Cheapest set of items whose scores reach the target, with no per-submission
// cap (EA keeps partial progress between submissions). Exact 0/1 cover DP on
// scores reduced by their common divisor; falls back to a cost-per-point
// greedy plan when the table would be too large or the deadline passes.
const planWholeTarget = (items, target, deadline) => {
  const greedy = () => {
    const plan = []; let score = 0;
    for (const item of items.slice().sort((a, b) => a.cost / a.score - b.cost / b.score || a.cost - b.cost)) {
      if (score >= target) break;
      plan.push(item); score += item.score;
    }
    if (score < target) return null;
    for (const item of plan.slice().sort((a, b) => b.cost - a.cost)) {
      if (score - item.score >= target) { plan.splice(plan.indexOf(item), 1); score -= item.score; }
    }
    return plan;
  };
  if (items.reduce((sum, item) => sum + item.score, 0) < target) return null;
  if (!items.every(item => Number.isInteger(item.score))) return greedy();
  const unit = items.reduce((g, item) => gcd(g, item.score), 0) || 1;
  const cap = Math.ceil(target / unit);
  if (items.length * (cap + 1) > MAX_PLAN_CELLS) return greedy();
  const dp = new Float64Array(cap + 1).fill(Infinity);
  dp[0] = 0;
  const took = new Uint8Array(Math.ceil(items.length * (cap + 1) / 8));
  const fromCap = new Int32Array(items.length).fill(-1);
  for (let i = 0; i < items.length; i++) {
    if (Date.now() > deadline) return greedy();
    const step = items[i].score / unit, cost = items[i].cost;
    for (let t = cap; t >= 0; t--) {
      const base = dp[t]; if (base === Infinity) continue;
      const next = Math.min(cap, t + step), value = base + cost;
      if (value < dp[next]) {
        dp[next] = value;
        const bit = i * (cap + 1) + next; took[bit >> 3] |= 1 << (bit & 7);
        if (next === cap) fromCap[i] = t;
      }
    }
  }
  if (dp[cap] === Infinity) return null;
  const plan = [];
  for (let i = items.length - 1, state = cap; i >= 0 && state > 0; i--) {
    const bit = i * (cap + 1) + state;
    if (!(took[bit >> 3] & (1 << (bit & 7)))) continue;
    plan.push(items[i]);
    state = state === cap ? fromCap[i] : state - items[i].score / unit;
  }
  return plan;
};

export const solvePointsChallenge = (payload = {}) => {
  const requirement = finite(payload.scoreRequirement);
  const submitted = finite(payload.submittedScore) ?? 0;
  const selected = finite(payload.selectedScore) ?? 0;
  const limit = Math.max(0, Math.min(100, Math.floor(finite(payload.selectionLimit) ?? 30)));
  const batchLimit = Math.max(limit, Math.min(100, Math.floor(finite(payload.batchLimit) ?? limit)));
  const target = Math.max(0, (requirement ?? 0) - submitted - selected);
  const base = { selectedIds: [], selectedScore: 0, targetScore: target, remainingAfterSelection: target, complete: false };
  if (requirement == null || requirement <= 0 || submitted < 0 || selected < 0)
    return { ...base, ok: false, error: { code: 'INVALID_POINTS_TARGET', message: 'EA did not provide a valid score target.' } };
  if (!target) return { ...base, ok: true, complete: true };
  if (!limit) return { ...base, ok: true };

  const seen = new Set();
  const items = (Array.isArray(payload.players) ? payload.players : []).flatMap(player => {
    const id = player?.id == null ? '' : String(player.id);
    const score = finite(player?.sbsScore);
    if (!id || id === '0' || seen.has(id) || score == null || score <= 0 || player?.isConcept || player?.concept) return [];
    seen.add(id);
    return [{ id, score, cost: itemCost(player) }];
  });
  if (!items.length) return { ...base, ok: true };

  const nodeFor = chosen => chosen.reduce((prev, item) => ({ id: item.id, score: prev.score + item.score, cost: prev.cost + item.cost, count: prev.count + 1, prev }), { score: 0, cost: 0, count: 0, prev: null });
  const better = (a, b) => !b || a.cost < b.cost || (a.cost === b.cost && (a.score < b.score || (a.score === b.score && a.count < b.count)));
  const byRatio = (a, b) => a.cost / a.score - b.cost / b.score || a.cost - b.cost;
  const greedy = (order, cap) => {
    const chosen = []; let score = 0;
    for (const item of order) {
      if (score >= target || chosen.length >= cap) break;
      chosen.push(item); score += item.score;
    }
    return nodeFor(chosen);
  };
  // Retain a feasible seed even if the bounded refinement reaches its budget.
  const maximum = greedy(items.slice().sort((a, b) => b.score - a.score || a.cost - b.cost), limit);
  const economical = greedy(items.slice().sort(byRatio), limit);
  let best = maximum.score >= target ? maximum : null;
  if (economical.score >= target && better(economical, best)) best = economical;
  if (!best) return partialBatch();

  // At most `limit` copies of any score can be useful. Distinct owned item IDs
  // remain distinct candidates; no definition-ID deduplication is performed.
  const grouped = new Map();
  for (const item of items) {
    const group = grouped.get(item.score) || [];
    group.push(item); grouped.set(item.score, group);
  }
  const candidates = [...grouped.values()].flatMap(group => group.sort((a, b) => a.cost - b.cost).slice(0, limit))
    .sort(byRatio);
  const budgetMs = Math.max(50, Math.min(4000, finite(payload.timeBudgetMs) ?? 1500));
  const deadline = Date.now() + budgetMs;
  // The seed may use at most half the budget so the exact search keeps time.
  const seed = seedWithinLimit(candidates, target, limit, Date.now() + budgetMs / 2);
  if (seed) { const node = nodeFor(seed); if (node.score >= target && better(node, best)) best = node; }
  const states = Array.from({ length: limit + 1 }, () => new Map());
  states[0].set(0, { score: 0, cost: 0, count: 0, prev: null });
  let truncated = false;
  for (let index = 0; index < candidates.length; index++) {
    if (Date.now() > deadline) { truncated = true; break; }
    const item = candidates[index];
    for (let count = Math.min(limit, index + 1); count > 0; count--) {
      for (const previous of states[count - 1].values()) {
        const cost = previous.cost + item.cost;
        if (cost > best.cost) continue;
        const score = previous.score + item.score;
        const node = { id: item.id, score, cost, count, prev: previous };
        if (score >= target) { if (better(node, best)) best = node; continue; }
        if (better(node, states[count].get(score))) states[count].set(score, node);
      }
      if (index % 10 === 0 || states[count].size > 2000) {
        // A state is dropped only when another has a higher score at a
        // strictly lower cost: every completion of it is then strictly more
        // expensive. Equal-cost lower-score states are kept because they can
        // still reach the target with less overfill.
        const ordered = [...states[count].values()].sort((a, b) => b.score - a.score || a.cost - b.cost);
        let cheapest = Infinity;
        const frontier = ordered.filter(node => { if (node.cost > cheapest) return false; cheapest = Math.min(cheapest, node.cost); return true; });
        if (frontier.length > 2000) truncated = true;
        states[count] = new Map(frontier.slice(0, 2000).map(node => [node.score, node]));
      }
    }
  }
  // EA keeps partial progress, so a cheaper plan spread over several
  // submissions beats a dearer single submission when it saves enough.
  if (limit < (Array.isArray(payload.players) ? payload.players.length : 0)) {
    const plan = planWholeTarget(items, target, Date.now() + 250);
    const planCost = plan ? plan.reduce((sum, item) => sum + item.cost, 0) : Infinity;
    if (plan && plan.length > limit && planCost <= best.cost * (1 - MULTI_SUBMISSION_SAVING))
      return { ...partialBatch(plan), cheaperThanSingleSubmission: true, singleSubmissionCost: best.cost };
  }
  return result(best, true, truncated);

  // The remaining score cannot be reached within the open selection slots.
  // Plan the cheapest completion of the whole target across later submissions
  // and submit the highest-scoring part of that plan now, instead of spending
  // expensive cards for immediate progress.
  function partialBatch(knownPlan = null) {
    const plan = knownPlan ?? planWholeTarget(items, target, Date.now() + Math.max(50, Math.min(4000, finite(payload.timeBudgetMs) ?? 1500)));
    if (!plan) {
      // The inventory cannot complete the challenge; report maximum progress.
      return { ...result(maximum, false), completionReachable: false };
    }
    const batch = plan.slice().sort((a, b) => b.score - a.score || a.cost - b.cost).slice(0, limit);
    const remainingAfterBatch = Math.max(0, target - batch.reduce((sum, item) => sum + item.score, 0));
    return {
      ...result(nodeFor(batch), false),
      completionReachable: true,
      plannedTotalCost: plan.reduce((sum, item) => sum + item.cost, 0),
      plannedSelectionCount: plan.length,
      plannedBatches: 1 + Math.ceil(Math.max(0, plan.length - batch.length) / Math.max(1, batchLimit)),
      remainingAfterSelection: remainingAfterBatch,
    };
  }

  function result(node, complete, searchTruncated = false) {
    const ids = [];
    for (let cursor = node; cursor?.prev; cursor = cursor.prev) ids.push(cursor.id);
    return { ok: true, selectedIds: ids.reverse(), selectedScore: node.score, targetScore: target,
      remainingAfterSelection: Math.max(0, target - node.score), complete,
      estimatedCost: node.cost, searchTruncated };
  }
};
