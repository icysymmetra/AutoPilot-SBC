import { isConceptPlayer } from './concept-players.js';

export const PURCHASE_FRICTION = 150;
const number = value => value != null && Number.isFinite(Number(value)) ? Number(value) : null;

// Quotes are frozen by the page for this solve. Legacy display prices do not
// establish eligibility. Owned preservation estimates are a separate input.
export const playerCostComponents = player => {
  if (isConceptPlayer(player)) {
    const price = number(player?.solverMarketCost);
    if (!(price > 0) || player?.isExtinct || player?.priceMeta?.isExtinct) return null;
    return { rawSpend: price, purchaseFriction: PURCHASE_FRICTION, ownedValue: 0, tieBreak: 0 };
  }
  return { rawSpend: 0, purchaseFriction: 0, ownedValue: Math.max(0, number(player?.solverOwnedValue) ?? 0),
    tieBreak: (number(player?.rating) ?? 0) / 1000 };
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
