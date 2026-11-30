// Compact catalogue fields are discovery hints. In particular r is a provider
// category, not an EA rareflag, and pos contains no alternative positions.
export const decodeFutggCatalogue = (index, pool) => {
  const columns = ['o', 'r', 'pos', 'nat', 'lg', 'cl'];
  if (index?.v !== 2 || pool?.v !== 1) throw new Error('Unsupported catalogue version');
  if (!Number.isSafeInteger(pool.n) || pool.n < 1 || pool.n > 100000 ||
    !Array.isArray(index.d) || index.d.length + 1 !== pool.n ||
    columns.some(key => !Array.isArray(pool[key]) || pool[key].length !== pool.n))
    throw new Error('Catalogue/index length mismatch');
  let id = index.id0;
  const rows = [];
  for (let i = 0; i < pool.n; i += 1) {
    if (i) {
      const delta = index.d[i - 1];
      if (!Number.isSafeInteger(delta) || delta <= 0) throw new Error('Invalid catalogue identity delta');
      id += delta;
    }
    if (!Number.isSafeInteger(id) || id <= 0 || columns.some(key => !Number.isSafeInteger(pool[key][i]) || pool[key][i] < 0) ||
      pool.o[i] < 1 || pool.o[i] > 99) throw new Error('Invalid catalogue row');
    rows.push({ definitionId: id, rating: pool.o[i], providerRarityCode: pool.r[i],
      preferredPositionId: pool.pos[i], nationId: pool.nat[i], leagueId: pool.lg[i], teamId: pool.cl[i],
      needsNativeMetadata: true });
  }
  if (rows[0].definitionId !== pool.id0 || id !== pool.idn) throw new Error('Catalogue identity mismatch');
  return rows;
};

const number = value => value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
const values = rule => (Array.isArray(rule.values) ? rule.values : Array.isArray(rule.value) ? rule.value : [rule.value])
  .map(number).filter(v => v != null);
const requirementNumber = rule => [rule.count, rule.derivedCount, rule.target,
  ...(['team_rating', 'players_in_squad'].includes(rule.type) ? values(rule) : [])]
  .map(number).find(value => value != null && value > 0) ?? null;
// Captured EA PlayerPosition enum, including formation-specific split slots.
export const FUT_POSITION_IDS = Object.freeze({ GK: 0, SW: 1, RWB: 2, RB: 3, RCB: 4, CB: 5, LCB: 6, LB: 7, LWB: 8,
  RDM: 9, CDM: 10, LDM: 11, RM: 12, RCM: 13, CM: 14, LCM: 15, LM: 16, RAM: 17, CAM: 18, LAM: 19,
  RF: 20, CF: 21, LF: 22, RW: 23, RS: 24, ST: 25, LS: 26, LW: 27 });

// This working set limits native metadata requests and worker traffic. Reserves
// fit inside the budget; diagnostics disclose truncation. It does not prove
// optimality across the full catalogue or unknown alternative positions.
export const selectFutggCatalogue = (rows, { requirementsNormalized = [], squadSlots = [], filters = {},
  ownedDefinitionIds = [], cachedDefinitionIds = [], limit = 240, eligibilityOperation = null } = {}) => {
  limit = Math.max(11, Math.min(360, Math.floor(number(limit) ?? 240)));
  const owned = new Set(ownedDefinitionIds.map(String));
  const rules = Array.isArray(requirementsNormalized) ? requirementsNormalized : [];
  const operation = eligibilityOperation ?? rules.find(r => ['OR', 'AND'].includes(r.eligibilityOperation))?.eligibilityOperation ?? 'AND';
  const n = Math.max(1, Math.min(11, requirementNumber(rules.find(r => r.type === 'players_in_squad') ?? {}) ?? 11));
  const gates = [], quotas = [];
  const tierOf = p => p.rating >= 75 ? 3 : p.rating >= 65 ? 2 : 1;
  if (String(operation).toUpperCase() !== 'OR') for (const rule of rules) {
    if (!['player_quality', 'player_level'].includes(rule.type)) continue;
    const count = number(rule.count), raw = Array.isArray(rule.value) ? rule.value : rule.value != null ? [rule.value] : rule.values ?? [];
    const ranks = raw.map(v => ({ bronze: 1, silver: 2, gold: 3 }[String(v).toLowerCase()] ?? number(v))).filter(v => v >= 1 && v <= 3);
    if (!ranks.length) continue;
    const quota = count != null && count > 0;
    if (quota && rule.op === 'max') continue;
    // A partial quota ("Silver: Min. 10") cannot gate every card, but the
    // working set must still hold enough cards of that tier to meet it.
    if (quota && count < n) { quotas.push({ count, test: p => ranks.includes(tierOf(p)) }); continue; }
    gates.push(p => {
      const rank = p.rating >= 75 ? 3 : p.rating >= 65 ? 2 : 1;
      if (quota) return ranks.includes(rank);
      return rule.op === 'max' ? rank <= Math.max(...ranks) : rule.op === 'min' ? rank >= Math.min(...ranks) : ranks.includes(rank);
    });
  }
  const excludedLeagues = new Set((filters.excludedLeagueIds ?? []).map(String));
  const excludedNations = new Set((filters.excludedNationIds ?? []).map(String));
  const excludedDefinitions = new Set((filters.excludedDefinitionIds ?? []).map(String));
  const excludedConcepts = new Set((filters.excludedPlayerIds ?? []).map(String));
  const buckets = Array.isArray(filters.allowedCardBuckets) ? filters.allowedCardBuckets.filter(bucket => /^(common|rare)_(bronze|silver|gold)$/.test(bucket)) : [];
  const allowedTiers = buckets.length ? new Set(buckets.map(bucket => bucket.split('_').at(-1))) : null;
  const range = filters.ratingRange ?? {};
  const lo = number(filters.ratingMin ?? range.ratingMin ?? range.min ?? range.minRating ?? range.min_rating) ?? 1;
  const hi = number(filters.ratingMax ?? range.ratingMax ?? range.max ?? range.maxRating ?? range.max_rating) ?? 99;
  const ratingMin = Math.min(lo, hi), ratingMax = Math.max(lo, hi);
  const list = rows.filter(p => !owned.has(String(p.definitionId)) && !excludedLeagues.has(String(p.leagueId)) &&
    !excludedNations.has(String(p.nationId)) && !excludedDefinitions.has(String(p.definitionId)) &&
    !excludedConcepts.has(`concept:${p.definitionId}`) &&
    (!allowedTiers || allowedTiers.has(p.rating >= 75 ? 'gold' : p.rating >= 65 ? 'silver' : 'bronze')) &&
    p.solverMarketCost > 0 && gates.every(test => test(p)) && p.rating >= ratingMin && p.rating <= ratingMax)
    .sort((a, b) => a.solverMarketCost - b.solverMarketCost || b.rating - a.rating || a.definitionId - b.definitionId);
  const chosen = new Map(), requested = new Set();
  const reserve = (predicate, count) => {
    let taken = 0;
    for (const p of list) {
      if (!predicate(p)) continue;
      requested.add(p.definitionId);
      if (chosen.size < limit) chosen.set(p.definitionId, p);
      if (++taken >= count) break;
    }
  };
  const target = Math.max(0, ...rules.filter(r => r.type === 'team_rating' && r.op !== 'max').map(r => requirementNumber(r) ?? 0));
  const attrFor = { nation_id: 'nationId', league_id: 'leagueId', club_id: 'teamId' };
  const predicate = rule => {
    const attr = attrFor[rule.type], ids = values(rule);
    if (attr && ids.length) return p => ids.includes(p[attr]);
    if (rule.type === 'player_min_ovr' && ids.length) return p => p.rating >= ids[0];
    if (rule.type === 'player_max_ovr' && ids.length) return p => p.rating <= ids[0];
    if (rule.type === 'player_exact_ovr' && ids.length) return p => p.rating === ids[0];
    return null;
  };
  for (const quota of quotas) reserve(quota.test, quota.count + 2);
  // Special rarity rules ("Team of the Week: Min. 1"). Special cards never sort
  // among the cheapest, so without this the working set holds none. The catalogue's r
  // equals EA's rarity for TOTW (3) and TOTS (11); it only proposes IDs, and
  // native metadata still decides each card's real rarity before solving.
  for (const rule of rules) {
    if (rule.op === 'max' || !['player_rarity', 'player_rarity_group'].includes(rule.type)) continue;
    const ids = values(rule), codes = new Set();
    if (rule.type === 'player_rarity') for (const id of ids) { if (id === 3 || id === 11) codes.add(id); }
    else { if (ids.includes(43) || ids.includes(44)) codes.add(3); if (ids.includes(44)) codes.add(11); }
    for (const code of codes) reserve(p => p.providerRarityCode === code, 11);
  }
  // A quota covering most of the squad ("Silver: Min. 10" of 11) decides the
  // working set: structures, positions and the cheap fill come from that tier,
  // since at most n - count cards may come from anywhere else. Otherwise the
  // cheapest cards of another tier crowd out every usable structure.
  const dominant = quotas.filter(q => q.count * 2 >= n).sort((a, b) => b.count - a.count)[0] ?? null;
  const primary = dominant ? list.filter(dominant.test) : list;
  const structureLists = [primary];
  const grouped = new Map();
  for (const rule of rules) {
    const test = predicate(rule);
    if (!test || rule.op === 'max') continue;
    const count = Math.min(n, Math.max(1, requirementNumber(rule) ?? n));
    if (rule.groupId != null) {
      if (!grouped.has(rule.groupId)) grouped.set(rule.groupId, { tests: [], count });
      grouped.get(rule.groupId).tests.push(test);
    } else reserve(test, count + 2);
  }
  for (const group of grouped.values()) reserve(p => group.tests.every(test => test(p)), group.count + 2);
  for (const [type, attr] of [['league_count', 'leagueId'], ['nation_count', 'nationId'], ['club_count', 'teamId']]) {
    if (!rules.some(r => r.type === type && r.op !== 'max')) continue;
    const seen = new Set();
    for (const p of list) { if (seen.has(p[attr])) continue; seen.add(p[attr]); reserve(q => q[attr] === p[attr], 2); if (seen.size >= n + 2) break; }
  }
  const positions = squadSlots.map(s => FUT_POSITION_IDS[s.positionName]).filter(id => id != null);
  // Group-shaped rules (chemistry, a minimum from one club/league/nation, a
  // cap on distinct clubs/leagues/nations) are met by squads concentrated in
  // few groups, so whole positioned groups are reserved, not loose cards.
  const groupAttrs = new Set();
  if (rules.some(r => r.type === 'chemistry_points' || r.type === 'all_players_chemistry_points')) { groupAttrs.add('leagueId'); groupAttrs.add('nationId'); }
  for (const [types, attr] of [[['same_club_count', 'club_count'], 'teamId'], [['same_league_count', 'league_count'], 'leagueId'],
    [['same_nation_count', 'nation_count'], 'nationId']]) {
    if (rules.some(r => (r.type === types[0] && r.op !== 'max') || (r.type === types[1] && r.op === 'max'))) groupAttrs.add(attr);
  }
  if (groupAttrs.size && positions.length) for (const source of structureLists) {
    const ranked = [];
    for (const attr of groupAttrs) {
      const structures = [], groups = new Map();
      for (const p of source) { if (!groups.has(p[attr])) groups.set(p[attr], []); groups.get(p[attr]).push(p); }
      for (const group of groups.values()) {
        const picked = [], used = new Set();
        for (const position of positions) {
          const p = group.find(p => p.preferredPositionId === position && !used.has(p.definitionId));
          if (!p) continue;
          used.add(p.definitionId); picked.push(p);
        }
        // Groups covering only part of the formation still matter: a squad
        // capped at five clubs is several such groups joined together.
        if (picked.length >= Math.min(3, positions.length)) structures.push({ group, covered: picked.length,
          cost: picked.reduce((s, p) => s + p.solverMarketCost, 0) });
      }
      const complete = structures.filter(s => s.covered === positions.length).sort((a, b) => a.cost - b.cost).slice(0, 4);
      const partial = structures.filter(s => s.covered < positions.length)
        .sort((a, b) => b.covered - a.covered || a.cost / a.covered - b.cost / b.covered).slice(0, 8);
      ranked.push([...complete, ...partial]);
    }
    // Rank by rank across attributes: cheap complete leagues must not use the
    // whole budget before any club structure for a club cap is kept.
    const order = [];
    for (let rank = 0; ranked.some(list => rank < list.length); rank++)
      for (const list of ranked) if (rank < list.length) order.push(list[rank]);
    for (const { group } of order) {
      const ids = new Set(group.map(p => p.definitionId));
      for (const position of new Set(positions)) reserve(p => ids.has(p.definitionId) && p.preferredPositionId === position,
        positions.filter(id => id === position).length + 2);
    }
  }
  if (target) for (let rating = Math.max(1, target - 6); rating <= Math.min(99, target + 4); rating++) reserve(p => p.rating === rating, n);
  for (const position of new Set(positions)) reserve(p => p.preferredPositionId === position, positions.filter(id => id === position).length + 2);
  if (dominant) for (const position of new Set(positions)) reserve(p => dominant.test(p) && p.preferredPositionId === position,
    positions.filter(id => id === position).length + 2);
  const reserved = chosen.size;
  for (const p of primary) { if (chosen.size >= limit) break; chosen.set(p.definitionId, p); }
  for (const p of list) { if (chosen.size >= limit) break; chosen.set(p.definitionId, p); }
  const cached = new Set(cachedDefinitionIds.slice(0, 1500).map(String));
  const extraCachedRows = list.filter(p => cached.has(String(p.definitionId)) && !chosen.has(p.definitionId));
  return { rows: [...chosen.values()], extraCachedRows, diagnostics: { catalogueEligible: list.length, selected: chosen.size, reserved,
    limit, coverageTruncated: requested.size > limit, nativeMetadataRequired: true, completeCatalogueSearch: false } };
};

export const boundCatalogueResponse = (response, maxBytes = 2 * 1024 * 1024) => {
  const extras = Array.isArray(response.extraCachedRows) ? response.extraCachedRows : [];
  const wasTruncated = Boolean(response.diagnostics?.extrasTruncated);
  const result = { ...response, extraCachedRows: [], diagnostics: { ...response.diagnostics, extrasTruncated: wasTruncated, responseBytes: 0 } };
  const size = () => new TextEncoder().encode(JSON.stringify(result)).byteLength;
  if (size() + 32 > maxBytes) throw new Error('Catalogue priority window exceeds response limit');
  let lo = 0, hi = extras.length;
  while (lo < hi) {
    const middle = Math.ceil((lo + hi) / 2); result.extraCachedRows = extras.slice(0, middle);
    if (size() + 32 <= maxBytes) lo = middle; else hi = middle - 1;
  }
  result.extraCachedRows = extras.slice(0, lo);
  result.diagnostics.extrasTruncated = wasTruncated || lo < extras.length;
  for (let i = 0; i < 3; i++) result.diagnostics.responseBytes = size();
  return result;
};
