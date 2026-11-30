const SOLVER_BRIDGE_REQUEST = "EA_SOLVER_REQUEST";
const SOLVER_PORT_NAME = "EA_SOLVER_PORT";
const WORKER_RESPONSE = "SOLVER_WORKER_RESPONSE";
const BRIDGE_INJECT_REQUEST = "EA_PAGE_BRIDGE_INJECT";
const PRICE_BRIDGE_REQUEST = "EA_DATA_PRICE_REQUEST";
const PURCHASE_BRIDGE_REQUEST = "EA_DATA_PURCHASE_RECEIPT_REQUEST";
const FUTGG_PLAYERS_BRIDGE_REQUEST = "EA_DATA_FUTGG_PLAYERS_REQUEST";
const ALLOWED_BRIDGE_INJECT_PATHS = new Set(["page/ea-data-bridge.js", "page/autopilot-settings-controls.js", "page/autopilot-settings-tab.js"]);
const EA_WEBAPP_URL_RE =
  /^https:\/\/www\.ea\.com(?:\/[^/?#]+)?\/ea-sports-fc\/ultimate-team\/web-app(?:\/|$)/i;
const FUT_PLAYERS_API_URL = "https://www.fut.gg/api/fut/players/v2/27/";
const FUT_PRICE_MAX_IDS_PER_REQUEST = 1000;
const FUT_PLAYERS_FETCH_TIMEOUT_MS = 12000;
const FUT_PLAYERS_MIN_GAP_MS = 700;
const FUT_PLAYERS_MAX_PAGES = 5;
const FUT_PLAYERS_PRICE_GTE = 200;
const FUT_PLAYERS_ALLOWED_FILTERS = new Set([
  "club_id",
  "current_price__lte",
  "league_id",
  "nation_id",
  "overall__gte",
  "overall__lte",
  "price__gte",
  "price__lte",
  "rarity_id",
]);
import {
  buildSolverContext,
  solveSquad,
  validateSquad,
  classifySolverContext,
} from "./solver/solver.js?v=2026-02-22d";
import { solvePointsChallenge } from "./solver/points-solver.js";
import { createFutggPriceClient } from "./page/futgg-prices.js";
import { boundCatalogueResponse } from "./page/futgg-catalogue.js";
import { createConceptPurchaseJournal } from "./page/concept-purchase-journal.js";
const purchaseJournal = createConceptPurchaseJournal({ storage: {
  async get(key) { return (await chrome.storage.local.get(key))[key]; },
  async set(key, value) { await chrome.storage.local.set({ [key]: value }); },
} });
const futggPriceClient = createFutggPriceClient({
  storage: chrome.storage?.local ? {
    async get(key) { return (await chrome.storage.local.get(key))[key]; },
    async set(key, value) { await chrome.storage.local.set({ [key]: value }); },
  } : null,
});

console.log("[EA Data] Background loaded", {
  mode: "direct",
  workerAvailable: typeof Worker !== "undefined",
});

// Help diagnose MV3 service worker terminations/crashes.
try {
  self.addEventListener("unhandledrejection", (event) => {
    console.log("[EA Data] Background unhandledrejection", {
      reason: String(event?.reason?.message || event?.reason || ""),
    });
  });
  self.addEventListener("error", (event) => {
    console.log("[EA Data] Background error", {
      message: String(event?.message || ""),
      filename: event?.filename || null,
      lineno: event?.lineno || null,
      colno: event?.colno || null,
    });
  });
} catch {}

// Compact copy of what a solution was validated against, so later readiness
// decisions (after buying concepts) can revalidate the actual squad.
const compactSlotForValidation = (slot, index) => {
  if (!slot || typeof slot !== "object") return null;
  const itemId = slot?.item && typeof slot.item === "object" ? slot.item.id ?? null : null;
  const concept = Boolean(slot?.item?.concept || slot?.item?.isConcept === true);
  return {
    slotIndex: slot.slotIndex ?? slot.index ?? index,
    positionName: slot.positionName ?? slot.positionTypeName ?? slot.position ?? null,
    isLocked: slot.isLocked ?? null,
    isEditable: slot.isEditable ?? null,
    isBrick: slot.isBrick ?? null,
    isValid: slot.isValid ?? null,
    item: itemId == null ? null : { id: itemId, concept },
  };
};

const attachValidationContext = (result, payload, context) => {
  if (!result || typeof result !== "object") return result;
  const validationContext = {
      requirementsNormalized: Array.isArray(payload?.requirementsNormalized)
        ? payload.requirementsNormalized
        : [],
      squadSlots: Array.isArray(payload?.squadSlots)
        ? payload.squadSlots.map(compactSlotForValidation)
        : null,
      requiredPlayers: payload?.requiredPlayers ?? null,
      filters: {
        preserveOccupiedSlots: Boolean(context?.filters?.preserveOccupiedSlots),
      },
      eligibilityOperation: context?.eligibilityOperation ?? "AND",
  };
  return {
    ...result,
    stats: { ...(result.stats || {}), validationContext },
  };
};

const handleSolverRequest = async (message, sendResponse) => {
  const payload = message?.payload || null;
  const workerType = payload?.type ?? "SOLVE";
  const workerPayload = payload?.payload ?? payload ?? null;
  try {
    if (workerType === "INIT") {
      sendResponse({ ok: true, data: { ready: true, mode: "direct" } });
      return;
    }
    if (workerType === "SOLVE") {
      const context = buildSolverContext(workerPayload || {});
      const result = solveSquad(context);
      sendResponse({
        ok: true,
        data: attachValidationContext(result, workerPayload || {}, context),
      });
      return;
    }
    if (workerType === "VALIDATE") {
      sendResponse({ ok: true, data: validateSquad(workerPayload || {}) });
      return;
    }
    if (workerType === "SOLVE_POINTS") {
      sendResponse({ ok: true, data: solvePointsChallenge(workerPayload || {}) });
      return;
    }
    sendResponse({ ok: true, data: { ok: true } });
  } catch (error) {
    sendResponse({
      ok: false,
      error: {
        code: "SOLVER_BRIDGE_FAILED",
        message: error?.message || "Solver bridge failed",
      },
    });
  }
};

const handleBridgeInjectRequest = async (message, sender, sendResponse) => {
  const path = message?.payload?.path || "page/ea-data-bridge.js";
  const tabId = sender?.tab?.id;
  const frameId =
    Number.isInteger(sender?.frameId) && sender.frameId >= 0
      ? sender.frameId
      : 0;
  const senderUrl = String(
    sender?.tab?.url || sender?.url || message?.payload?.href || "",
  );

  try {
    if (tabId == null) {
      throw new Error("Missing sender tab id");
    }
    if (!ALLOWED_BRIDGE_INJECT_PATHS.has(path)) {
      throw new Error("Bridge path not allowed");
    }
    if (frameId !== 0) {
      throw new Error("Bridge injection only allowed in top frame");
    }
    if (!EA_WEBAPP_URL_RE.test(senderUrl)) {
      throw new Error("Bridge injection not allowed for this page");
    }
    if (!chrome?.scripting?.executeScript) {
      throw new Error("chrome.scripting.executeScript is unavailable");
    }
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      files: [path],
      world: "MAIN",
    });
    sendResponse({
      ok: true,
      data: {
        injected: true,
        path,
        tabId,
        frameId: 0,
        senderUrl: senderUrl || null,
      },
    });
  } catch (error) {
    sendResponse({
      ok: false,
      error: {
        code: "PAGE_BRIDGE_INJECT_FAILED",
        message: error?.message || String(error),
        path,
        tabId: tabId ?? null,
        frameId,
        senderUrl: senderUrl || null,
      },
    });
  }
};

let futPlayersQueue = Promise.resolve();
let futPlayersLastFetchAt = 0;

const normalizePriceIds = (ids) => {
  const source = Array.isArray(ids) ? ids : [];
  const normalized = [];
  const seen = new Set();
  for (const raw of source) {
    const text = String(raw ?? "").trim();
    if (!text || seen.has(text)) continue;
    if (!/^\d+$/.test(text)) continue;
    seen.add(text);
    normalized.push(text);
    if (normalized.length >= FUT_PRICE_MAX_IDS_PER_REQUEST) break;
  }
  return normalized;
};

const delayMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const paceFutPlayersFetch = async () => {
  const waitMs = futPlayersLastFetchAt + FUT_PLAYERS_MIN_GAP_MS - Date.now();
  if (waitMs > 0) await delayMs(waitMs);
  futPlayersLastFetchAt = Date.now();
};




const handlePriceRequest = async (message, sendResponse) => {
  try {
    const ids = normalizePriceIds(message?.payload?.ids);
    const platform = message?.payload?.platform;
    if (platform !== "console" && platform !== "pc") throw new Error("Select an EA persona before requesting prices");
    const operation = message?.payload?.operation === "refresh" ? "refresh" : "read";
    const result = await futggPriceClient.readPrices(ids, platform, { operation });
    sendResponse({ ok: true, data: result });
  } catch (error) {
    sendResponse({ ok: false, error: {
      code: "FUT_PRICE_REQUEST_FAILED", message: error?.message || "Price request failed",
    } });
  }
};

const normalizeFutPlayersRequest = (payload = {}) => {
  const pagesRaw = Number(payload?.pages);
  const pages = Number.isFinite(pagesRaw)
    ? Math.max(1, Math.min(FUT_PLAYERS_MAX_PAGES, Math.floor(pagesRaw)))
    : 2;
  const rarityIds = Array.isArray(payload?.rarityIds)
    ? payload.rarityIds
        .map((value) => Number(value))
        .filter((value) => Number.isFinite(value) && value > 0)
        .slice(0, 6)
    : [];
  const priceGteRaw = Number(payload?.priceGte);
  const priceGte = Number.isFinite(priceGteRaw)
    ? Math.max(0, Math.floor(priceGteRaw))
    : FUT_PLAYERS_PRICE_GTE;
  const sorts = String(payload?.sorts || "current_price");
  const rawFilters =
    payload?.filters && typeof payload.filters === "object"
      ? payload.filters
      : {};
  const filters = {};
  for (const [key, value] of Object.entries(rawFilters)) {
    if (!FUT_PLAYERS_ALLOWED_FILTERS.has(key)) continue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) continue;
    filters[key] = Math.floor(numeric);
  }
  const platform = payload?.platform === "pc" ? "pc" : "console";
  return { pages, rarityIds, priceGte, sorts, filters, platform };
};

const fetchFutPlayersPage = async ({
  page,
  rarityId,
  priceGte,
  sorts,
  filters = {},
  platform = "console",
}) => {
  await paceFutPlayersFetch();
  const url = new URL(FUT_PLAYERS_API_URL);
  url.searchParams.set("page", String(page));
  if (rarityId != null) url.searchParams.set("rarity_id", String(rarityId));
  url.searchParams.set("price__gte", String(priceGte));
  for (const [key, value] of Object.entries(filters)) {
    if (key === "rarity_id" || key === "price__gte") continue;
    url.searchParams.set(key, String(value));
  }
  url.searchParams.set("sorts", platform === "pc" ? sorts.replace(/(^|,)(-?)current_price/g, "$1$2pc_current_price") : sorts);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    try {
      controller.abort();
    } catch {}
  }, FUT_PLAYERS_FETCH_TIMEOUT_MS);
  let response;
  try {
    response = await fetch(url.toString(), {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }
  if (!response.ok)
    throw new Error(`Player catalogue request failed (${response.status})`);
  const json = await response.json();
  const rows = (Array.isArray(json?.data) ? json.data : []).filter(row => String(row?.game) === "27");
  // Catalog discovery must remain available when the independent quote feed fails.
  // Consumers enrich the resulting identities through the price bridge separately.
  return { ...json, data: rows };
};

const handleFutPlayersRequest = (message, sendResponse) => {
  if (message?.payload?.operation === "catalogue") {
    const input = message.payload;
    futggPriceClient.queryCatalogue({
      platform: input.platform,
      requirementsNormalized: Array.isArray(input.requirementsNormalized) ? input.requirementsNormalized.slice(0, 100) : [],
      squadSlots: Array.isArray(input.squadSlots) ? input.squadSlots.slice(0, 11) : [],
      ownedDefinitionIds: Array.isArray(input.ownedDefinitionIds) ? input.ownedDefinitionIds.slice(0, 30000) : [],
      filters: input.filters && typeof input.filters === "object" ? input.filters : {},
      limit: input.limit,
      eligibilityOperation: input.eligibilityOperation,
      cachedDefinitionIds: Array.isArray(input.cachedDefinitionIds) ? input.cachedDefinitionIds.slice(0, 1500) : [],
    }).then(data => sendResponse({ ok: true, data: boundCatalogueResponse({ ...data, solverFamily: classifySolverContext({
      requirementsNormalized: Array.isArray(input.requirementsNormalized) ? input.requirementsNormalized.slice(0, 100) : [],
      squadSlots: Array.isArray(input.squadSlots) ? input.squadSlots.slice(0, 11) : [],
      filters: input.filters && typeof input.filters === 'object' ? input.filters : {},
      requiredPlayers: input.requiredPlayers, eligibilityOperation: input.eligibilityOperation }) }) })).catch(error => sendResponse({ ok: false,
      error: { code: "R2_CATALOGUE_FAILED", message: error?.message || "Catalogue unavailable" } }));
    return;
  }
  const requestId = message?.payload?.requestId ?? null;
  const params = normalizeFutPlayersRequest(message?.payload ?? {});
  console.log("[EA Data] Player catalogue request received", {
    requestId,
    pages: params.pages,
    rarityIds: params.rarityIds,
    priceGte: params.priceGte,
    sorts: params.sorts,
    filters: params.filters,
  });

  futPlayersQueue = futPlayersQueue
    .catch(() => {})
    .then(async () => {
      const rows = [];
      const errors = [];
      const rarityIds = params.rarityIds.length ? params.rarityIds : [null];
      for (const rarityId of rarityIds) {
        for (let page = 1; page <= params.pages; page += 1) {
          try {
            const json = await fetchFutPlayersPage({
              page,
              rarityId,
              priceGte: params.priceGte,
              sorts: params.sorts,
              filters: params.filters,
              platform: params.platform,
            });
            const pageRows = Array.isArray(json?.data) ? json.data : [];
            rows.push(...pageRows);
            console.log("[EA Data] Player catalogue page", {
              requestId,
              rarityId,
              page,
              count: pageRows.length,
            });
            if (!pageRows.length) break;
          } catch (error) {
            errors.push({
              rarityId,
              page,
              message: error?.message || String(error),
            });
            break;
          }
        }
      }
      sendResponse({
        ok: true,
        data: {
          rows,
          requestedRarityIds: params.rarityIds,
          pages: params.pages,
          priceGte: params.priceGte,
          sorts: params.sorts,
          filters: params.filters,
          rowCount: rows.length,
          errorCount: errors.length,
          errors,
        },
      });
    })
    .catch((error) => {
      sendResponse({
        ok: false,
        error: {
          code: "FUTGG_PLAYERS_REQUEST_FAILED",
          message: error?.message || "Player catalogue request failed",
        },
      });
    });
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === PURCHASE_BRIDGE_REQUEST) {
    if (sender?.id !== chrome.runtime.id || !EA_WEBAPP_URL_RE.test(sender?.url || sender?.tab?.url || "")) {
      sendResponse({ ok: false, error: { message: "Invalid purchase recovery origin" } });
      return false;
    }
    purchaseJournal.request(message.payload).then(data => sendResponse({ ok: true, data }),
      error => sendResponse({ ok: false, error: { message: error?.message || "Purchase recovery failed" } }));
    return true;
  }
  if (message?.type === BRIDGE_INJECT_REQUEST) {
    handleBridgeInjectRequest(message, sender, sendResponse);
    return true;
  }
  if (message?.type === PRICE_BRIDGE_REQUEST) {
    handlePriceRequest(message, sendResponse);
    return true;
  }
  if (message?.type === FUTGG_PLAYERS_BRIDGE_REQUEST) {
    handleFutPlayersRequest(message, sendResponse);
    return true;
  }
  if (!message || message.type !== SOLVER_BRIDGE_REQUEST) return false;
  console.log("[EA Data] Background request", {
    type: message?.payload?.type ?? null,
    debug: message?.payload?.payload?.debug ?? null,
  });
  handleSolverRequest(message, sendResponse);
  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (!port || port.name !== SOLVER_PORT_NAME) return;

  port.onMessage.addListener((msg) => {
    if (!msg || msg.type !== WORKER_RESPONSE) return;
    const requestId = msg.requestId ?? null;
    const workerType = msg.workerType ?? "SOLVE";
    const workerPayload = msg.payload ?? null;
    if (!requestId) return;

    handleSolverRequest(
      { payload: { type: workerType, payload: workerPayload } },
      (response) => {
        try {
          port.postMessage({
            type: WORKER_RESPONSE,
            requestId,
            ...(response || {}),
          });
        } catch {}
      },
    );
  });
});
