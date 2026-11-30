import { resolvePlayerIdentities } from '../../solver/concept-players.js';
import { ratingSlackNeed } from '../../solver/exact-planner.js';

// Experimental only. For each final rating sum, the nonlinear EA adjustment
// becomes an exact excess bound. Native person groups offer zero or one card.
// Singleton people sharing a rating/quota class retain prefix compression.
export const planCheapestSquadByPerson = ({ players = [], squadSize = 11, ratingTarget = null,
  quotas = [], costOf, upperBound = Infinity, deadlineAt = Infinity, maxRecords = 400000,
  maxBytes = 64 * 1024 * 1024, onProgress = null } = {}) => {
  const n = Math.floor(squadSize), quotaList = quotas.filter(q => q?.min > 0 && typeof q.predicate === 'function');
  if (n < 1 || n > 11 || quotaList.some(q => q.min > n)) return null;
  const caps = quotaList.map(q => Math.ceil(q.min)), radix = caps.map(q => q + 1);
  const space = radix.reduce((a, b) => a * b, 1);
  if (space > 4096) return { players: null, unsupportedReason: 'unsupported_quota_space' };
  const identity = resolvePlayerIdentities(players), people = new Map();
  const expired = () => Date.now() >= deadlineAt;
  for (const player of new Set(players)) {
    if (expired()) return { players: null, timedOut: true, termination: 'time_budget' };
    const cost = costOf(player), rating = Number(player.rating);
    if (!Number.isFinite(cost) || cost < 0 || cost >= upperBound || !Number.isInteger(rating) || rating < 1 || rating > 99) continue;
    const mask = quotaList.reduce((bits, q, i) => q.predicate(player) ? bits | 1 << i : bits, 0);
    const key = identity.get(player), signature = `${rating}:${mask}`;
    if (!people.has(key)) people.set(key, new Map());
    const options = people.get(key), prior = options.get(signature);
    if (!prior || cost < prior.cost) options.set(signature, { player, cost, rating, mask });
  }
  if (people.size < n) return null;
  const groups = [], classes = new Map();
  for (const versions of people.values()) {
    const options = [...versions.values()];
    if (options.length === 1) {
      const option = options[0], key = `${option.rating}:${option.mask}`;
      if (!classes.has(key)) classes.set(key, []);
      classes.get(key).push(option);
    } else groups.push(options.map(o => ({ players: [o.player], count: 1, rating: o.rating, cost: o.cost, mask: o.mask })));
  }
  for (const items of classes.values()) {
    items.sort((a, b) => a.cost - b.cost);
    let cost = 0; const options = [];
    for (let i = 0; i < Math.min(n, items.length); i++) {
      cost += items[i].cost;
      options.push({ players: items.slice(0, i + 1).map(o => o.player), count: i + 1,
        rating: items[0].rating, cost, mask: items[0].mask });
    }
    groups.push(options);
  }
  groups.sort((a, b) => Math.max(...b.map(o => o.rating)) - Math.max(...a.map(o => o.rating)));
  const count = groups.length;
  const suffix = Array.from({ length: count + 1 }, () => ({ min: Infinity, max: -Infinity, capacity: 0, cost: Infinity,
    quotas: new Array(caps.length).fill(0) }));
  for (let i = count - 1; i >= 0; i--) {
    const below = suffix[i + 1], options = groups[i];
    suffix[i] = { min: Math.min(below.min, ...options.map(o => o.rating)), max: Math.max(below.max, ...options.map(o => o.rating)),
      capacity: Math.min(n, below.capacity + Math.max(...options.map(o => o.count))),
      cost: Math.min(below.cost, ...options.map(o => o.cost / o.count)),
      quotas: caps.map((cap, q) => Math.min(cap, below.quotas[q] + Math.max(0, ...options.map(o => o.mask & 1 << q ? o.count : 0)))) };
  }
  const digits = value => { const result = []; for (const r of radix) { result.push(value % r); value = Math.floor(value / r); } return result; };
  const addQuota = (value, option) => {
    const old = digits(value); let next = 0, multiplier = 1;
    for (let i = 0; i < caps.length; i++) { next += Math.min(caps[i], old[i] + (option.mask & 1 << i ? option.count : 0)) * multiplier; multiplier *= radix[i]; }
    return next;
  };
  const full = caps.reduce((sum, cap, i) => sum + cap * radix.slice(0, i).reduce((a, b) => a * b, 1), 0);
  const sums = [];
  if (ratingTarget == null) sums.push(null);
  else for (let sum = n * suffix[0].min; sum <= n * suffix[0].max; sum++) sums.push(sum);
  sums.sort((a, b) => Math.abs(a - n * ratingTarget) - Math.abs(b - n * ratingTarget));
  let best = null, bound = upperBound, records = 0, operations = 0, termination = 'completed', estimatedBytes = groups.reduce((sum, g) => sum + g.length * 160, 0);
  outer: for (const sumTarget of sums) {
    if (expired()) { termination = 'time_budget'; break; }
    const need = sumTarget == null ? 0 : Math.max(0, ratingSlackNeed(n, ratingTarget, sumTarget));
    let layer = new Map([[0, [{ k: 0, sum: 0, q: 0, excess: 0, cost: 0, prev: null, option: null }]]]);
    for (let gi = 0; gi < count; gi++) {
      if (expired()) { termination = 'time_budget'; break outer; }
      const next = new Map(), remaining = suffix[gi + 1];
      const push = entry => {
        const left = n - entry.k;
        if (left < 0 || left > remaining.capacity || entry.cost >= bound) return;
        if (left && entry.cost + left * remaining.cost >= bound) return;
        if (sumTarget != null && (entry.sum > sumTarget || !left && entry.sum !== sumTarget || left &&
          (entry.sum + left * remaining.min > sumTarget || entry.sum + left * remaining.max < sumTarget))) return;
        if (sumTarget != null && entry.excess + left * Math.max(0, n * remaining.max - sumTarget) < need) return;
        const qDigits = digits(entry.q);
        if (caps.some((cap, q) => qDigits[q] + Math.min(left, remaining.quotas[q]) < cap)) return;
        if (!left) {
          if (entry.q === full && entry.excess >= need && entry.cost < bound) { best = entry; bound = entry.cost; }
          return;
        }
        const key = (entry.k * 2048 + entry.sum) * space + entry.q;
        const front = next.get(key) ?? [];
        if (front.some(other => other.cost <= entry.cost && other.excess >= entry.excess)) return;
        next.set(key, [...front.filter(other => !(entry.cost <= other.cost && entry.excess >= other.excess)), entry]);
        records += 1; estimatedBytes += 160; // Conservative cumulative retained-record accounting.
      };
      for (const front of layer.values()) for (const entry of front) {
        push(entry);
        for (const option of groups[gi]) {
          if ((++operations & 255) === 0 && expired()) { termination = 'time_budget'; break outer; }
          if (entry.k + option.count > n) continue;
          push({ k: entry.k + option.count, sum: entry.sum + option.count * option.rating,
            q: addQuota(entry.q, option), excess: Math.min(need, entry.excess + (sumTarget == null ? 0 : option.count * Math.max(0, n * option.rating - sumTarget))),
            cost: entry.cost + option.cost, prev: entry, option });
          if (records >= maxRecords || estimatedBytes >= maxBytes) { termination = 'state_budget'; break outer; }
          if ((records & 255) === 0 && expired()) { termination = 'time_budget'; break outer; }
        }
      }
      layer = next;
      onProgress?.({ records, estimatedBytes });
      if (!layer.size) break;
    }
  }
  const chosen = [];
  for (let entry = best; entry; entry = entry.prev) if (entry.option) chosen.push(...entry.option.players);
  return { players: best ? chosen : null, cost: best?.cost ?? null, timedOut: termination !== 'completed',
    termination, records, estimatedBytes, method: 'experimental_person_dp' };
};
