import { isConceptPlayer } from './concept-players.js';

export const PURCHASE_FRICTION = 150;
const number = value => value != null && Number.isFinite(Number(value)) ? Number(value) : null;

// Typical market value of a card by rating: the page's points reference floors
// (page/ea-data-bridge.js POINTS_REFERENCE_FLOORS, kept equal by a test).
export const OWNED_REFERENCE_FLOORS = Object.freeze({ 75: 650, 76: 650, 77: 650, 78: 650, 79: 650, 80: 650,
  81: 650, 82: 675, 83: 700, 84: 850, 85: 2300, 86: 4800, 87: 6800, 88: 11250, 89: 20500, 90: 34500, 91: 50000 });
export const ownedReferenceValue = player => {
  const rating = number(player?.rating) ?? 0;
  const floor = rating < 65 ? 200 : rating < 75 ? 450 : OWNED_REFERENCE_FLOORS[Math.min(91, Math.floor(rating))];
  const special = Boolean(player?.isSpecial || player?.isTotw || player?.isTotwOrTots || player?.isEvolution);
  if (special) return Math.max(10000, floor * 3);
  // Same as the page's protected value without a live quote: untradeable cards
  // rated 81 or lower are plentiful fodder and count half.
  const tradeable = Boolean(player?.tradable || player?.isTradeable);
  return floor * (!tradeable && rating <= 81 ? 0.5 : 0.95);
};
// Among squads that spend the same coins, keep the more valuable owned cards:
// card value rises steeply with rating, so one 88 is worth far more than
// several 81s. Scaled so a whole squad's tie-break stays below one coin; coins
// and protected values always decide first.
export const OWNED_TIE_BREAK_SCALE = 5e-7;

// Quotes are frozen by the page for this solve. Legacy display prices do not
// establish eligibility. Owned preservation estimates are a separate input.
export const playerCostComponents = player => {
  if (isConceptPlayer(player)) {
    const price = number(player?.solverMarketCost);
    if (!(price > 0) || player?.isExtinct || player?.priceMeta?.isExtinct) return null;
    return { rawSpend: price, purchaseFriction: PURCHASE_FRICTION, ownedValue: 0, tieBreak: 0 };
  }
  return { rawSpend: 0, purchaseFriction: 0, ownedValue: Math.max(0, number(player?.solverOwnedValue) ?? 0),
    tieBreak: ownedReferenceValue(player) * OWNED_TIE_BREAK_SCALE };
};

export const exactPlayerCost = player => {
  const parts = playerCostComponents(player);
  return parts ? parts.rawSpend + parts.purchaseFriction + parts.ownedValue + parts.tieBreak : null;
};

export const planCostBreakdown = players => {
  const result = { rawSpend: 0, purchaseFriction: 0, ownedValue: 0, tieBreak: 0, objective: null, complete: true };
  for (const player of players) {
    const parts = playerCostComponents(player);
    if (!parts) { result.complete = false; continue; }
    for (const key of ['rawSpend', 'purchaseFriction', 'ownedValue', 'tieBreak']) result[key] += parts[key];
  }
  if (result.complete) result.objective = result.rawSpend + result.purchaseFriction + result.ownedValue + result.tieBreak;
  return result;
};
