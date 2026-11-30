const toNumber = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};

const popcount = (mask) => {
  let count = 0;
  let n = mask >>> 0;
  while (n) {
    n &= n - 1;
    count += 1;
  }
  return count;
};

const masksByCardinality = new Map();
const matchingMasks = (n, size) => {
  if (n <= 11) {
    if (!masksByCardinality.has(n)) {
      const buckets = Array.from({ length: n + 1 }, () => []);
      for (let mask = 0; mask < (1 << n); mask++) buckets[popcount(mask)].push(mask);
      masksByCardinality.set(n, buckets);
    }
    return masksByCardinality.get(n)[size];
  }
  // Preserve the existing general path outside ordinary SBC squad sizes.
  return (function* () {
    for (let mask = 0; mask < (1 << n); mask++) if (popcount(mask) === size) yield mask;
  })();
};

const pointsForCount = (count, t1, t2, t3) => {
  if (count >= t3) return 3;
  if (count >= t2) return 2;
  if (count >= t1) return 1;
  return 0;
};

// pointsForCount for every count 0..n, for table lookups in hot loops.
const pointTable = (n, t1, t2, t3) => {
  const table = new Int8Array(n + 1);
  for (let count = 0; count <= n; count += 1) table[count] = pointsForCount(count, t1, t2, t3);
  return table;
};

const countByAttr = (players, attr) => {
  const counts = new Map();
  for (const player of players || []) {
    const value = player?.[attr];
    if (value == null) continue;
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
};

const getPlayablePositionNames = (player) => {
  const alt = Array.isArray(player?.alternativePositionNames)
    ? player.alternativePositionNames
    : [];
  if (alt.length) {
    return alt.map((name) => String(name));
  }
  const preferred = player?.preferredPositionName ?? null;
  if (preferred) return [String(preferred)];
  return [];
};

const computeChemistryFromMask = (players, mask) => {
  const list = Array.isArray(players) ? players : [];
  const n = list.length;

  const included = [];
  for (let i = 0; i < n; i += 1) {
    if (mask & (1 << i)) included.push(list[i]);
  }

  const byClub = countByAttr(included, "teamId");
  const byLeague = countByAttr(included, "leagueId");
  const byNation = countByAttr(included, "nationId");

  // FC24/25 SBC chemistry thresholds (0-3 per dimension, sum capped at 3).
  const perPlayerChem = new Array(n).fill(0);
  let totalChem = 0;
  let minChem = 3;

  for (let i = 0; i < n; i += 1) {
    if (!(mask & (1 << i))) continue;
    const player = list[i];
    const clubCount = byClub.get(player?.teamId) || 0;
    const leagueCount = byLeague.get(player?.leagueId) || 0;
    const nationCount = byNation.get(player?.nationId) || 0;

    const clubPts = pointsForCount(clubCount, 2, 4, 7);
    const leaguePts = pointsForCount(leagueCount, 3, 5, 8);
    const nationPts = pointsForCount(nationCount, 2, 5, 8);
    const chem = Math.min(3, clubPts + leaguePts + nationPts);
    perPlayerChem[i] = chem;
    totalChem += chem;
    minChem = Math.min(minChem, chem);
  }

  if (mask === 0) minChem = 0;
  return { totalChem, minChem, perPlayerChem };
};

export const computeBestChemistryAssignment = (players, slots) => {
  const squad = Array.isArray(players) ? players : [];
  const slotList = Array.isArray(slots) ? slots : [];
  const n = Math.min(squad.length, slotList.length);
  if (n <= 0) {
    return {
      slotCount: 0,
      totalChem: 0,
      minChem: 0,
      onPositionCount: 0,
      slotToPlayerIndex: [],
      perSlotChem: [],
      onPosition: [],
      potentialByPlayer: [],
    };
  }

  const workingPlayers = squad.slice(0, n);
  const workingSlots = slotList.slice(0, n);

  const positionSets = workingPlayers.map((player) => new Set(getPlayablePositionNames(player)));
  const slotPosNames = workingSlots.map((slot) => {
    const slotPos = slot?.positionName ?? slot?.position ?? null;
    return slotPos == null ? null : String(slotPos);
  });

  // Locked slots keep their actual item: that item may only use its slot and
  // no other player may take it. Apply preserves locks, so validating any
  // other arrangement would describe a squad that cannot be produced.
  const forcedSlotByPlayer = new Map();
  const lockedSlots = new Set();
  const lockViolations = [];
  for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
    const lockedId = workingSlots[slotIndex]?.lockedItemId;
    if (lockedId == null) continue;
    lockedSlots.add(slotIndex);
    const playerIndex = workingPlayers.findIndex(
      (player) => player?.id != null && String(player.id) === String(lockedId),
    );
    if (playerIndex < 0) lockViolations.push(String(lockedId));
    else forcedSlotByPlayer.set(playerIndex, slotIndex);
  }

  // Build edges: player -> slots they can play.
  const edges = new Array(n).fill(null).map(() => []);
  for (let playerIndex = 0; playerIndex < n; playerIndex += 1) {
    const forcedSlot = forcedSlotByPlayer.get(playerIndex);
    for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
      if (forcedSlot != null ? slotIndex !== forcedSlot : lockedSlots.has(slotIndex)) {
        continue;
      }
      const slotPosName = slotPosNames[slotIndex];
      if (!slotPosName) continue;
      if (positionSets[playerIndex]?.has(slotPosName)) {
        edges[playerIndex].push(slotIndex);
      }
    }
  }

  // In SBC, players out of position contribute 0 chem and do not count towards chemistry
  // thresholds for other players. So chemistry counts are computed from the subset of
  // players that are on-position in the final assignment.
  const seenStamp = new Int32Array(n);
  let stamp = 0;
  const tryMatch = (playerIndex, matchToPlayer, allowedMask) => {
    const playerEdges = edges[playerIndex];
    for (let e = 0; e < playerEdges.length; e += 1) {
      const slotIndex = playerEdges[e];
      if (seenStamp[slotIndex] === stamp) continue;
      seenStamp[slotIndex] = stamp;
      const other = matchToPlayer[slotIndex];
      if (other === -1) {
        matchToPlayer[slotIndex] = playerIndex;
        return true;
      }
      if ((allowedMask & (1 << other)) && tryMatch(other, matchToPlayer, allowedMask)) {
        matchToPlayer[slotIndex] = playerIndex;
        return true;
      }
    }
    return false;
  };

  const findMatchingForMask = (allowedMask) => {
    const matchToPlayer = new Array(n).fill(-1); // slot -> player
    let sizeMatched = 0;
    for (let playerIndex = 0; playerIndex < n; playerIndex += 1) {
      if (!(allowedMask & (1 << playerIndex))) continue;
      stamp += 1;
      if (tryMatch(playerIndex, matchToPlayer, allowedMask)) {
        sizeMatched += 1;
      }
    }
    return { matchToPlayer, sizeMatched };
  };

  // Determine the maximum number of players that can be placed on-position.
  const fullMask = (1 << n) - 1;
  const { sizeMatched: maxOnPos } = findMatchingForMask(fullMask);

  // Search for the best on-position subset of size maxOnPos that yields the highest
  // total chemistry when only on-position players are counted.
  let bestAllowedMask = 0;
  let bestMatchToPlayer = new Array(n).fill(-1);
  let bestTotalChem = -1;
  let bestMinChem = -1;

  // The chosen subset is the matchable mask with the highest total chemistry,
  // then the highest minimum, earliest in ascending mask order on a tie. So
  // every mask is scored first (attribute values as small integer ids, with
  // the same equality and null handling as countByAttr; masks holding a
  // player with no playable slot skipped, as they can never fully match) and
  // the matching is only run in that preference order until one succeeds.
  const attributeIds = (attr) => {
    const ids = new Map();
    return workingPlayers.map((player) => {
      const value = player?.[attr];
      if (value == null) return -1;
      if (!ids.has(value)) ids.set(value, ids.size);
      return ids.get(value);
    });
  };
  const clubIds = attributeIds("teamId");
  const leagueIds = attributeIds("leagueId");
  const nationIds = attributeIds("nationId");
  const clubCounts = new Int32Array(n);
  const leagueCounts = new Int32Array(n);
  const nationCounts = new Int32Array(n);
  const allClubCounts = new Int32Array(n);
  const allLeagueCounts = new Int32Array(n);
  const allNationCounts = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (clubIds[i] >= 0) allClubCounts[clubIds[i]] += 1;
    if (leagueIds[i] >= 0) allLeagueCounts[leagueIds[i]] += 1;
    if (nationIds[i] >= 0) allNationCounts[nationIds[i]] += 1;
  }
  const clubPoints = pointTable(n, 2, 4, 7);
  const leaguePoints = pointTable(n, 3, 5, 8);
  const nationPoints = pointTable(n, 2, 5, 8);
  let playableMask = 0;
  for (let i = 0; i < n; i += 1) if (edges[i].length) playableMask |= 1 << i;

  // Highest possible key: every on-position player at 3 chemistry.
  const perfectKey = maxOnPos > 0 ? maxOnPos * 12 + 3 : 0;
  const candidateMasks = [];
  const candidateKeys = [];
  for (const mask of matchingMasks(n, maxOnPos)) {
    if (mask & ~playableMask) continue;
    clubCounts.set(allClubCounts);
    leagueCounts.set(allLeagueCounts);
    nationCounts.set(allNationCounts);
    for (let i = 0; i < n; i += 1) {
      if (mask & (1 << i)) continue;
      if (clubIds[i] >= 0) clubCounts[clubIds[i]] -= 1;
      if (leagueIds[i] >= 0) leagueCounts[leagueIds[i]] -= 1;
      if (nationIds[i] >= 0) nationCounts[nationIds[i]] -= 1;
    }
    let totalChem = 0;
    let minChem = 3;
    for (let i = 0; i < n; i += 1) {
      if (!(mask & (1 << i))) continue;
      const sum =
        (clubIds[i] >= 0 ? clubPoints[clubCounts[clubIds[i]]] : 0) +
        (leagueIds[i] >= 0 ? leaguePoints[leagueCounts[leagueIds[i]]] : 0) +
        (nationIds[i] >= 0 ? nationPoints[nationCounts[nationIds[i]]] : 0);
      const chem = sum < 3 ? sum : 3;
      totalChem += chem;
      if (chem < minChem) minChem = chem;
    }
    if (mask === 0) minChem = 0;
    const key = totalChem * 4 + minChem;
    if (key === perfectKey) {
      // Nothing can score higher, and every earlier mask with this key
      // already failed to match, so the first match here is the answer.
      const { matchToPlayer, sizeMatched } = findMatchingForMask(mask);
      if (sizeMatched === maxOnPos) {
        bestAllowedMask = mask;
        bestMatchToPlayer = matchToPlayer;
        bestTotalChem = totalChem;
        bestMinChem = minChem;
        break;
      }
      continue;
    }
    candidateMasks.push(mask);
    candidateKeys.push(key);
  }
  // Try the highest key first, ascending mask order within a key, and fall
  // to the next key only if none of its masks can be fully matched.
  while (bestTotalChem < 0) {
    let topKey = -1;
    for (let index = 0; index < candidateKeys.length; index += 1) {
      if (candidateKeys[index] > topKey) topKey = candidateKeys[index];
    }
    if (topKey < 0) break;
    for (let index = 0; index < candidateKeys.length; index += 1) {
      if (candidateKeys[index] !== topKey) continue;
      candidateKeys[index] = -1;
      const mask = candidateMasks[index];
      const { matchToPlayer, sizeMatched } = findMatchingForMask(mask);
      if (sizeMatched !== maxOnPos) continue;
      bestAllowedMask = mask;
      bestMatchToPlayer = matchToPlayer;
      bestTotalChem = topKey >> 2;
      bestMinChem = topKey & 3;
      break;
    }
    if (bestTotalChem >= 0) break;
  }

  // If we couldn't find any subset (shouldn't happen), fall back to no on-position players.
  if (bestTotalChem < 0) {
    bestAllowedMask = 0;
    bestMatchToPlayer = new Array(n).fill(-1);
    bestTotalChem = 0;
    bestMinChem = 0;
  }

  // Build a full slot assignment from the best maximum matching.
  const slotToPlayerIndex = new Array(n).fill(-1);
  const usedPlayers = new Set();
  for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
    const playerIndex = bestMatchToPlayer[slotIndex];
    if (playerIndex == null || playerIndex < 0) continue;
    slotToPlayerIndex[slotIndex] = playerIndex;
    usedPlayers.add(playerIndex);
  }

  // Off-position locked players still occupy their own slot.
  for (const [playerIndex, slotIndex] of forcedSlotByPlayer) {
    if (usedPlayers.has(playerIndex)) continue;
    slotToPlayerIndex[slotIndex] = playerIndex;
    usedPlayers.add(playerIndex);
  }
  const remainingPlayers = [];
  for (let playerIndex = 0; playerIndex < n; playerIndex += 1) {
    if (!usedPlayers.has(playerIndex)) remainingPlayers.push(playerIndex);
  }
  const remainingSlots = [];
  for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
    if (slotToPlayerIndex[slotIndex] < 0) remainingSlots.push(slotIndex);
  }
  for (let i = 0; i < remainingSlots.length; i += 1) {
    slotToPlayerIndex[remainingSlots[i]] = remainingPlayers[i] ?? -1;
  }

  const onPosition = new Array(n).fill(false);
  const perSlotChem = new Array(n).fill(0);

  // Determine which players are actually on-position in the constructed assignment.
  let onPosMask = 0;
  for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
    const playerIndex = slotToPlayerIndex[slotIndex];
    const slotPosName = slotPosNames[slotIndex];
    const onPos =
      playerIndex >= 0 && slotPosName
        ? positionSets[playerIndex]?.has(slotPosName) ?? false
        : false;
    onPosition[slotIndex] = onPos;
    if (onPos && playerIndex >= 0) onPosMask |= 1 << playerIndex;
  }

  const chemEval = computeChemistryFromMask(workingPlayers, onPosMask);
  let totalChem = 0;
  for (let slotIndex = 0; slotIndex < n; slotIndex += 1) {
    const playerIndex = slotToPlayerIndex[slotIndex];
    const onPos = onPosition[slotIndex];
    const chem = onPos && playerIndex >= 0 ? chemEval.perPlayerChem[playerIndex] : 0;
    perSlotChem[slotIndex] = chem;
    totalChem += chem;
  }
  const minChem = perSlotChem.length > 0 ? perSlotChem.reduce((min, v) => Math.min(min, v), 3) : 0;

  return {
    slotCount: n,
    totalChem,
    minChem,
    onPositionCount: onPosition.reduce((sum, v) => sum + (v ? 1 : 0), 0),
    slotToPlayerIndex,
    perSlotChem,
    onPosition,
    // The best-case chem each player can contribute in the chosen assignment (0 if off-position).
    potentialByPlayer: chemEval.perPlayerChem,
    lockViolation: lockViolations.length ? lockViolations : null,
  };
};

const readLockedItemId = (slot, preserveOccupiedSlots) => {
  const mandatory =
    (preserveOccupiedSlots && slot?.isValid === true) ||
    slot?.isBrick === true ||
    slot?.isLocked === true ||
    slot?.isEditable === false;
  if (!mandatory) return null;
  const item = slot?.item;
  if (!item || typeof item !== "object") return null;
  const concept =
    typeof item.isConcept === "function" ? item.isConcept() : Boolean(item.concept);
  if (concept || item.id == null) return null;
  const id = String(item.id);
  return id && id !== "0" ? id : null;
};

export const normalizeSlotsForChemistry = (
  squadSlots,
  requiredPlayers = null,
  options = {},
) => {
  const list = Array.isArray(squadSlots) ? squadSlots : [];
  const required = toNumber(requiredPlayers);
  const preserveOccupiedSlots = options?.preserveOccupiedSlots === true;
  const filtered = list
    .map((slot, index) => {
      if (!slot || typeof slot !== "object") return null;
      const slotIndex = toNumber(slot.slotIndex ?? slot.index ?? index);
      const positionName = slot.positionName ?? slot.positionTypeName ?? slot.position ?? null;
      return {
        slotIndex: slotIndex == null ? index : slotIndex,
        positionName: positionName == null ? null : String(positionName),
        lockedItemId: readLockedItemId(slot, preserveOccupiedSlots),
      };
    })
    .filter((slot) => slot && slot.positionName);
  if (required != null && required > 0) return filtered.slice(0, required);
  return filtered;
};
