// Independent, deliberately small reference model. Do not import the solver,
// constraint compiler, or production chemistry evaluator into this file.
export const isConcept = p => Boolean(p.isConcept || p.concept);
export const rule = (type, op, count, value) => ({ type, op, count,
  ...(value === undefined ? {} : { value: Array.isArray(value) ? value : [value] }) });
export const sizeRule = n => rule('players_in_squad', 'exact', n);
export const seeded = seed => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
export function permute(list, seed) {
  const rng = seeded(seed), out = list.slice();
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
export function card(id, fields = {}) {
  const concept = fields.concept ?? true;
  return { id: concept ? `concept:${id}` : `owned:${id}`, definitionId: id,
    concept, isConcept: concept, isOwned: !concept, rating: 80, rarityId: 0, rarityName: 'Common',
    nationId: 1, leagueId: 1, teamId: id + 100, preferredPositionName: 'CM', alternativePositionNames: ['CM'],
    isSpecial: false, isTradeable: concept, tradable: concept, isUntradeable: !concept,
    owners: concept ? 2 : 1, solverOwnedValue: 0, solverMarketCost: concept ? 700 : null, ...fields };
}
export const slots = positions => positions.map((positionName, index) => ({ index, positionName, isEditable: true }));
export function rating(players) {
  if (!players.length) return 0;
  const average = players.reduce((sum, p) => sum + p.rating, 0) / players.length;
  const corrected = average + players.reduce((sum, p) => sum + Math.max(0, p.rating - average), 0) / players.length;
  const rounded = Math.round(corrected * 100) / 100;
  return Math.floor(rounded) + (rounded - Math.floor(rounded) >= 0.96 - 1e-9 ? 1 : 0);
}
export function spend(players) {
  let value = 0;
  for (const p of players) if (isConcept(p)) {
    if (!Number.isFinite(p.solverMarketCost) || p.solverMarketCost < 0 || p.isExtinct) return Infinity;
    value += p.solverMarketCost;
  }
  return value;
}
export const objective = (players, friction = 0) => spend(players) + players.filter(isConcept).length * friction;
const counts = (players, attr) => {
  const result = new Map();
  for (const p of players) result.set(p[attr], (result.get(p[attr]) ?? 0) + 1);
  return result;
};
const playable = p => new Set([p.preferredPositionName, ...(p.alternativePositionNames ?? [])].filter(Boolean));
const lockedId = slot => slot.lockedItemId ??
  ((slot.isLocked || slot.isEditable === false) && slot.item ? slot.item.id : null);

export function chemistry(players, formation, fullOnly = false) {
  if (formation.length < players.length) return { total: 0, minimum: 0, assignment: null };
  if (players.length > 11) throw Error('Reference chemistry supports at most 11 players');
  const n = players.length, full = (1 << n) - 1, locks = new Map(), reserved = new Map();
  for (let s = 0; s < n; s++) {
    const id = lockedId(formation[s]); if (id == null) continue;
    const i = players.findIndex(p => String(p.id) === String(id));
    if (i < 0) return { total: 0, minimum: 0, assignment: null };
    locks.set(i, s); reserved.set(s, i);
  }
  const positions = players.map(playable);
  const match = mask => {
    const assigned = new Array(n).fill(-1);
    function visit(i, seen) {
      for (let s = 0; s < n; s++) {
        if (seen[s] || locks.has(i) && locks.get(i) !== s || reserved.has(s) && reserved.get(s) !== i ||
          !positions[i].has(formation[s].positionName)) continue;
        seen[s] = true;
        if (assigned[s] < 0 || visit(assigned[s], seen)) { assigned[s] = i; return true; }
      }
      return false;
    }
    for (let i = 0; i < n; i++) if (mask & (1 << i)) if (!visit(i, new Array(n).fill(false))) return null;
    return assigned;
  };
  let best = { total: 0, minimum: 0, assignment: null };
  for (let mask = full; mask >= (fullOnly ? full : 0); mask--) {
    let size = 0; for (let bits = mask; bits; bits &= bits - 1) size++;
    if (size * 3 < best.total) continue;
    const assignment = match(mask); if (!assignment) continue;
    const onPosition = players.filter((_, i) => mask & (1 << i));
    const club = counts(onPosition, 'teamId'), league = counts(onPosition, 'leagueId'), nation = counts(onPosition, 'nationId');
    const points = (value, thresholds) => thresholds.filter(threshold => value >= threshold).length;
    const perPlayer = players.map((p, i) => !(mask & (1 << i)) ? 0 : Math.min(3,
      points(club.get(p.teamId), [2, 4, 7]) + points(league.get(p.leagueId), [3, 5, 8]) + points(nation.get(p.nationId), [2, 5, 8])));
    const total = perPlayer.reduce((a, b) => a + b, 0), minimum = Math.min(...perPlayer);
    if (total > best.total || total === best.total && minimum > best.minimum) best = { total, minimum, assignment, perPlayer };
    if (total === n * 3) break;
  }
  return best;
}

function predicate(p, r) {
  if (!['nation_id', 'league_id', 'club_id', 'player_rarity', 'player_min_ovr', 'player_max_ovr', 'player_exact_ovr', 'player_tradability'].includes(r.type))
    throw Error(`Unsupported reference predicate ${r.type}`);
  const values = r.value ?? r.values;
  if (!Array.isArray(values) || !values.length) throw Error(`Reference needs values for ${r.type}`);
  const attr = { nation_id: 'nationId', league_id: 'leagueId', club_id: 'teamId', player_rarity: 'rarityId' }[r.type];
  if (attr) return values.includes(p[attr]);
  if (r.type === 'player_min_ovr') return p.rating >= values[0];
  if (r.type === 'player_max_ovr') return p.rating <= values[0];
  if (r.type === 'player_exact_ovr') return p.rating === values[0];
  if (r.type === 'player_tradability') {
    const tradeable = isConcept(p) || p.isTradeable === true || p.tradable === true;
    const wanted = values[0] === 0 || values[0] === 'tradable' || values[0] === 'tradeable';
    return tradeable === wanted;
  }
  throw Error(`Unsupported reference predicate ${r.type}`);
}
export function validate(players, rules, { required = 11, formation = [], eligibilityOperation = 'AND' } = {}) {
  const failures = [];
  if (players.length !== required) failures.push('squad_size');
  if (new Set(players.map(p => String(p.definitionId))).size !== players.length) failures.push('duplicate_definition');
  for (const slot of formation) {
    const id = lockedId(slot);
    if (id != null && !players.some(p => String(p.id) === String(id))) failures.push('locked_player');
  }
  const compare = (a, op, b) => op === 'min' ? a >= b : op === 'max' ? a <= b : op === 'exact' ? a === b : (() => { throw Error(`Bad reference operator ${op}`); })();
  const metrics = [], groups = new Map();
  const chemistryNeeded = rules.some(r => ['chemistry_points', 'all_players_chemistry_points'].includes(r.type));
  const chem = chemistryNeeded ? chemistry(players, formation,
    rules.some(r => r.type === 'chemistry_points' && r.op === 'min' && r.count >= required * 3 - 2)) : null;
  for (const r of rules) {
    if (r.type === 'players_in_squad') { if (!compare(players.length, r.op, r.count)) failures.push('players_in_squad'); continue; }
    if (r.groupId != null) {
      if (!groups.has(r.groupId)) groups.set(r.groupId, []);
      groups.get(r.groupId).push(r); continue;
    }
    let actual;
    const unique = { nation_count: 'nationId', league_count: 'leagueId', club_count: 'teamId' }[r.type];
    const same = { same_nation_count: 'nationId', same_league_count: 'leagueId', same_club_count: 'teamId' }[r.type];
    if (r.type === 'team_rating') actual = rating(players);
    else if (unique) actual = counts(players, unique).size;
    else if (same) actual = Math.max(0, ...counts(players, same).values());
    else if (r.type === 'chemistry_points') actual = chem.total;
    else if (r.type === 'all_players_chemistry_points') actual = chem.minimum;
    else if (r.type === 'first_owner_players_count') actual = players.filter(p => !isConcept(p) && p.owners === 1).length;
    else actual = players.filter(p => predicate(p, r)).length;
    metrics.push({ type: r.type, met: compare(actual, r.op, r.count), actual, target: r.count });
  }
  for (const components of groups.values()) {
    if (!components.every(r => r.count === components[0].count && r.op === components[0].op)) throw Error('Ambiguous combined reference rule');
    const actual = players.filter(p => components.every(r => predicate(p, r))).length;
    metrics.push({ type: 'combined', met: compare(actual, components[0].op, components[0].count), actual });
  }
  const met = eligibilityOperation === 'OR' ? !metrics.length || metrics.some(r => r.met) : metrics.every(r => r.met);
  if (!met) failures.push(...metrics.filter(r => !r.met).map(r => r.type));
  return { valid: failures.length === 0, failures, metrics, chemistry: chem };
}

export function enumerate(players, rules, options = {}) {
  const required = options.required ?? 11;
  if (players.length > 20) throw Error('Exhaustive oracle is restricted to at most 20 candidates');
  let best = null, bestFriction = null, visited = 0;
  const choose = (start, selected) => {
    if (selected.length === required) {
      visited++;
      const cost = spend(selected), score = objective(selected, options.friction ?? 150);
      if (best && cost >= best.cost && bestFriction && score >= bestFriction.score) return;
      if (!validate(selected, rules, options).valid) return;
      if (!best || cost < best.cost) best = { cost, ids: selected.map(p => p.id), conceptCount: selected.filter(isConcept).length };
      if (!bestFriction || score < bestFriction.score) bestFriction = { score, cost, ids: selected.map(p => p.id) };
      return;
    }
    for (let i = start; i <= players.length - (required - selected.length); i++) { selected.push(players[i]); choose(i + 1, selected); selected.pop(); }
  };
  choose(0, []);
  return { feasible: best !== null, best, bestFriction, visited };
}
