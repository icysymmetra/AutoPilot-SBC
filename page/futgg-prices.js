// Publication time dates the feed, not each player's market observation.
import { decodeFutggCatalogue, selectFutggCatalogue, boundCatalogueResponse } from './futgg-catalogue.js';
export const FUT_GAME_YEAR = 27;
export const PRICE_POLICY = Object.freeze({ revalidateMs: 60_000,
  maxReferenceAgeMs: 30 * 60_000, refreshBudgetMs: 18_000, maxRows: 100_000 });
const ROOT = `https://r2.fut.gg/${FUT_GAME_YEAR}`;
const positiveId = id => Number.isSafeInteger(id) && id > 0;
const marketKey = platform => {
  if (platform !== 'console' && platform !== 'pc') throw new Error('Unknown price market');
  return platform === 'pc' ? 'player-prices-pc-dyn' : 'player-prices-ps5-dyn';
};

export const decodeFutggPrices = (index, blob, platform = 'console') => {
  marketKey(platform);
  if (index?.v !== 2 || blob?.v !== 2) throw new Error('Unsupported FUT.GG price blob version');
  if (!Array.isArray(index.d) || !Array.isArray(blob.p) || !Array.isArray(blob.s) ||
      blob.p.length !== blob.s.length || blob.p.length !== index.d.length + 1 ||
      blob.p.length > PRICE_POLICY.maxRows) throw new Error('FUT.GG price blob/index length mismatch');
  let id = index.id0;
  if (!positiveId(id)) throw new Error('Invalid FUT.GG price index');
  const rows = new Map();
  for (let offset = 0; offset < blob.p.length; offset++) {
    if (offset) {
      const delta = index.d[offset - 1];
      if (!positiveId(delta) || !positiveId(id + delta)) throw new Error('Invalid FUT.GG price index delta');
      id += delta;
    }
    const status = blob.s[offset], amount = blob.p[offset];
    if (!Number.isSafeInteger(status) || status < 0 ||
        (amount !== null && (!Number.isSafeInteger(amount) || amount < 0)))
      throw new Error('Invalid FUT.GG price value');
    const price = amount > 0 ? amount : null;
    const rewardKind = status === 1 ? 'sbc' : status === 2 ? 'objective' :
      index.spp?.[id] != null || index.sps?.[id] != null ? 'season-pass' :
      index.tkn?.[id] != null ? 'token' : null;
    rows.set(String(id), {
      eaId: String(id), definitionId: String(id), provider: 'futgg', gameYear: FUT_GAME_YEAR,
      platform, price, rawStatus: status, rewardKind,
      availability: rewardKind ? 'reward' : status === 0 ? (price == null ? 'no-listings' : 'available') : 'unknown',
      isSbc: status === 1, isObjective: status === 2, isExtinct: status === 0 && price == null,
      priceUpdatedAt: null, missing: false,
      tokenCost: index.tkn?.[id] ?? null, tokenEventId: index.tknt?.[id] ?? null,
    });
  }
  return rows;
};

const blobUrl = (metadata, key) => {
  if (!Number.isSafeInteger(metadata?._version) || metadata._version < 1 ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(metadata?.[key] || ''))
    throw new Error(`Missing FUT.GG CDN manifest entry: ${key}`);
  return `${ROOT}/${key}.v${metadata._version}.${metadata[key]}.json`;
};
const generationOf = (metadata, platform) =>
  `${blobUrl(metadata, 'player-prices-index')}|${blobUrl(metadata, marketKey(platform))}`;

const withSignal = (work, signal) => new Promise((resolve, reject) => {
  const abort = () => reject(new Error('Price refresh timed out'));
  if (signal.aborted) { abort(); return; }
  signal.addEventListener('abort', abort, { once: true });
  Promise.resolve().then(work).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
});

export const createFutggPriceClient = ({
  fetcher = fetch, now = Date.now, elapsedNow = Date.now, storage = null, budgetMs = PRICE_POLICY.refreshBudgetMs,
} = {}) => {
  const states = new Map(), blobs = new Map(), blobPending = new Map(), endpointHealth = new Map();
  let manifestCache = null, manifestPending = null;
  let catalogueHydration = null, catalogueWrites = Promise.resolve();
  const cataloguePending = new Map(), catalogueCache = new Map();
  const stateFor = platform => {
    marketKey(platform);
    if (!states.has(platform)) states.set(platform, {
      platform, snapshot: null, pending: null, hydrated: false, hydration: null,
      error: null, retryAt: 0, persistence: storage ? 'empty' : 'unavailable',
      wantedWrite: null, writing: false,
    });
    return states.get(platform);
  };
  const storageKey = platform => `eaData.prices.v1.${FUT_GAME_YEAR}.${platform}`;
  const recordOf = snapshot => ({ schema: 1, gameYear: FUT_GAME_YEAR, platform: snapshot.platform,
    metadata: snapshot.metadata, index: snapshot.index, blob: snapshot.blob,
    retrievedAt: snapshot.retrievedAt, confirmedAt: snapshot.confirmedAt });
  const persist = (state, snapshot) => {
    if (!storage) return;
    state.wantedWrite = recordOf(snapshot);
    state.persistence = 'pending';
    if (state.writing) return;
    state.writing = true;
    // Retain the lock until the actual write completes, even if callers detach.
    void (async () => {
      try {
        while (state.wantedWrite) {
          const record = state.wantedWrite;
          state.wantedWrite = null;
          try { await storage.set(storageKey(record.platform), record); state.persistence = 'saved'; }
          catch { state.persistence = 'failed'; }
        }
      } finally { state.writing = false; }
    })();
  };
  const hydrate = state => {
    if (state.hydrated) return Promise.resolve();
    if (!state.hydration) state.hydration = (async () => {
      if (!storage) return;
      let timer;
      try {
        const record = await Promise.race([storage.get(storageKey(state.platform)),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })]);
        if (!record || record.schema !== 1 || record.gameYear !== FUT_GAME_YEAR || record.platform !== state.platform) return;
        const generation = generationOf(record.metadata, record.platform);
        const rows = decodeFutggPrices(record.index, record.blob, record.platform);
        const saneTime = value => Number.isFinite(value) && value >= 0 && value <= now() ? value : 0;
        state.snapshot = { ...record, generation, rows,
          retrievedAt: saneTime(record.retrievedAt), confirmedAt: saneTime(record.confirmedAt) };
        state.persistence = 'saved';
        for (const [key, data] of [['player-prices-index', record.index], [marketKey(record.platform), record.blob]])
          blobs.set(key, { url: blobUrl(record.metadata, key), data });
      } catch { state.persistence = 'failed'; }
      finally { clearTimeout(timer); }
    })().finally(() => { state.hydrated = true; });
    return state.hydration;
  };
  const requestJson = async (url, signal, immutable = false) => {
    const health = endpointHealth.get(url);
    if (health?.retryAt > now()) throw Object.assign(new Error(health.message), { retryAt: health.retryAt });
    try {
      return await withSignal(async () => {
      const response = await fetcher(url, { credentials: 'omit', cache: immutable ? 'default' : 'no-cache',
        headers: { accept: 'application/json' }, signal });
      if (!response.ok) {
        const error = Object.assign(new Error(`FUT.GG CDN request failed (${response.status})`), { status: response.status });
        const raw = response.headers?.get?.('retry-after');
        const seconds = raw != null && /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
        const wait = response.status === 429 ? Math.max(1000, Number.isFinite(seconds) ? seconds : 60_000) :
          response.status === 403 ? 300_000 : 5000;
        error.retryAt = now() + Math.min(wait, 900_000);
        endpointHealth.set(url, { retryAt: error.retryAt, message: error.message });
        throw error;
      }
      let data;
      if (typeof response.text === 'function') {
        const text = await response.text();
        if (text.length > 4_000_000) throw new Error('FUT.GG response is too large');
        data = JSON.parse(text);
      } else data = await response.json();
      endpointHealth.delete(url);
      return data;
      }, signal);
    } catch (error) {
      if (!error.retryAt && !signal.aborted) {
        error.retryAt = now() + 5000;
        endpointHealth.set(url, { retryAt: error.retryAt, message: error.message });
      }
      throw error;
    }
  };
  const manifest = signal => {
    if (manifestCache && now() - manifestCache.checkedAt < PRICE_POLICY.revalidateMs) return Promise.resolve(manifestCache);
    if (!manifestPending) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), budgetMs);
      manifestPending = requestJson(`${ROOT}/manifest.json`, controller.signal).then(metadata => {
        blobUrl(metadata, 'player-prices-index');
        return (manifestCache = { metadata, checkedAt: now() });
      }).finally(() => { clearTimeout(timer); manifestPending = null; });
    }
    const pending = manifestPending;
    return withSignal(() => pending, signal);
  };
  const loadBlob = (metadata, key, signal) => {
    const url = blobUrl(metadata, key), cached = blobs.get(key);
    if (cached?.url === url) return Promise.resolve(cached.data);
    if (!blobPending.has(url)) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), budgetMs);
      blobPending.set(url, requestJson(url, controller.signal, true)
        .then(data => { blobs.set(key, { url, data }); return data; })
        .finally(() => { clearTimeout(timer); blobPending.delete(url); }));
    }
    const pending = blobPending.get(url);
    return withSignal(() => pending, signal);
  };
  const refresh = state => {
    if (state.pending) return state.pending;
    if (state.retryAt > now() || (state.snapshot && !state.error &&
        now() >= state.snapshot.confirmedAt && now() - state.snapshot.confirmedAt < PRICE_POLICY.revalidateMs)) return Promise.resolve();
    const controller = new AbortController();
    let timer;
    // Bound manifest, response bodies and blobs together. Caller timeout never
    // aborts this shared refresh. A late response cannot publish after timeout.
    const work = (async () => {
      const { metadata, checkedAt } = await manifest(controller.signal);
      const generation = generationOf(metadata, state.platform);
      const [index, blob] = await Promise.all([loadBlob(metadata, 'player-prices-index', controller.signal),
        loadBlob(metadata, marketKey(state.platform), controller.signal)]);
      if (controller.signal.aborted) throw new Error('Price refresh timed out');
      let rows;
      try { rows = state.snapshot?.generation === generation ? state.snapshot.rows : decodeFutggPrices(index, blob, state.platform); }
      catch (error) { blobs.delete('player-prices-index'); blobs.delete(marketKey(state.platform)); manifestCache = null; throw error; }
      state.snapshot = { platform: state.platform, metadata, generation, index, blob, rows,
        retrievedAt: now(), confirmedAt: checkedAt };
      state.error = null; state.retryAt = 0;
      persist(state, state.snapshot);
    })();
    state.pending = Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('Price refresh timed out')); }, budgetMs);
    })]).catch(error => {
      state.error = error?.message || 'Price refresh failed';
      state.retryAt = error?.retryAt > now() ? error.retryAt : now() + 5000;
    }).finally(() => { clearTimeout(timer); state.pending = null; });
    return state.pending;
  };
  const project = (ids, state) => {
    const at = now(), snapshot = state.snapshot, confirmedAt = snapshot?.confirmedAt ?? 0;
    const seconds = snapshot?.metadata?._published_at?.[marketKey(state.platform)];
    const publishedMs = Number.isFinite(seconds) && seconds > 0 && seconds * 1000 <= at + 60_000 ? seconds * 1000 : null;
    const nextRevalidateAt = confirmedAt + PRICE_POLICY.revalidateMs;
    const matching = Boolean(snapshot && !state.error && at >= confirmedAt && at < nextRevalidateAt);
    const eligibleUntil = publishedMs == null ? 0 : Math.min(nextRevalidateAt, publishedMs + PRICE_POLICY.maxReferenceAgeMs);
    const refreshNeeded = !matching, prices = {};
    for (const id of ids) {
      const row = snapshot?.rows.get(id);
      const eligible = Boolean(matching && at < eligibleUntil && row?.availability === 'available');
      prices[id] = { ...(row || { eaId: id, definitionId: id, provider: 'futgg', gameYear: FUT_GAME_YEAR,
        platform: state.platform, price: null, availability: 'unknown', missing: Boolean(snapshot) }),
        snapshotGeneration: snapshot?.generation ?? null,
        snapshotPublishedAt: publishedMs == null ? null : new Date(publishedMs).toISOString(),
        manifestCheckedAt: confirmedAt, retrievedAt: snapshot?.retrievedAt ?? null,
        nextRevalidateAt, retryAt: state.retryAt, refreshNeeded,
        refreshStatus: state.pending ? 'refreshing' : state.error ? 'failed' : snapshot ? 'ready' : 'unavailable',
        refreshError: state.error, eligibleUntil: eligible ? eligibleUntil : 0,
        solverMarketCost: eligible ? row.price : null,
        eligibilityReason: eligible ? null : !row ? 'unknown' : row.availability !== 'available' ? row.availability :
          !matching ? 'refresh-required' : publishedMs == null ? 'publication-unknown' : 'publication-old' };
    }
    return { prices, platform: state.platform, gameYear: FUT_GAME_YEAR,
      snapshotGeneration: snapshot?.generation ?? null, manifestCheckedAt: confirmedAt,
      nextRevalidateAt, refreshNeeded, retryAt: state.retryAt,
      errorCount: state.error ? 1 : 0, errors: state.error ? [{ message: state.error }] : [],
      requestedCount: ids.length, persistence: state.persistence };
  };
  const readPrices = async (ids = [], platform = 'console', { operation = 'read' } = {}) => {
    const state = stateFor(platform);
    const normalized = [...new Set(ids.map(String).filter(id => /^[1-9]\d*$/.test(id) && positiveId(Number(id))))].slice(0, 1000);
    if (!normalized.length) return project([], state);
    await hydrate(state);
    if (operation === 'refresh' || !state.snapshot) await refresh(state);
    return project(normalized, state);
  };
  const queryCatalogue = async (request = {}) => {
    const startedAt = elapsedNow();
    const platform = request.platform ?? 'console', state = stateFor(platform);
    await hydrate(state);
    await refresh(state);
    const snapshot = state.snapshot;
    if (!snapshot || state.error) return { rows: [], diagnostics: { source: 'r2', skippedReason: 'prices_unavailable', error: state.error } };
    const url = blobUrl(snapshot.metadata, 'streamlined-pool');
    const generation = `${url}|${blobUrl(snapshot.metadata, 'player-prices-index')}`;
    if (!catalogueHydration) catalogueHydration = (async () => {
      if (!storage) return;
      let timer;
      try {
        const record = await Promise.race([storage.get(`eaData.catalogue.v1.${FUT_GAME_YEAR}`),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })]);
        if (record?.schema !== 1 || record.gameYear !== FUT_GAME_YEAR) return;
        const storedGeneration = `${blobUrl(record.metadata, 'streamlined-pool')}|${blobUrl(record.metadata, 'player-prices-index')}`;
        if (record.generation !== storedGeneration) return;
        const rows = decodeFutggCatalogue(record.index, record.pool);
        catalogueCache.set(storedGeneration, rows);
        if (storedGeneration === generation) blobs.set('streamlined-pool', { url, data: record.pool });
      } catch {} finally { clearTimeout(timer); }
    })();
    await catalogueHydration;
    if (!catalogueCache.has(generation)) {
      if (!cataloguePending.has(generation)) {
        const remainingMs = budgetMs - (elapsedNow() - startedAt);
        if (remainingMs <= 0) return { rows: [], diagnostics: { source: 'r2', skippedReason: 'catalogue_timeout' } };
        const controller = new AbortController();
        let timer;
        const work = (async () => {
          try {
            timer = setTimeout(() => controller.abort(), remainingMs);
            const pool = await loadBlob(snapshot.metadata, 'streamlined-pool', controller.signal);
            if (controller.signal.aborted) throw new Error('Catalogue refresh timed out');
            const rows = decodeFutggCatalogue(snapshot.index, pool);
            catalogueCache.set(generation, rows);
            while (catalogueCache.size > 2) catalogueCache.delete(catalogueCache.keys().next().value);
            // Serialize writes without blocking discovery. An old in-flight
            // generation cannot overwrite the current manifest's catalogue.
            const current = manifestCache?.metadata;
            if (storage && current && generation === `${blobUrl(current, 'streamlined-pool')}|${blobUrl(current, 'player-prices-index')}`) {
              const record = { schema: 1, gameYear: FUT_GAME_YEAR, generation,
                metadata: snapshot.metadata, index: snapshot.index, pool };
              catalogueWrites = catalogueWrites.catch(() => {}).then(() => storage.set(`eaData.catalogue.v1.${FUT_GAME_YEAR}`, record));
              void catalogueWrites.catch(() => {});
            }
            return rows;
          } catch (error) { if (blobs.get('streamlined-pool')?.url === url) blobs.delete('streamlined-pool'); throw error; }
          finally { clearTimeout(timer); }
        })();
        cataloguePending.set(generation, work);
      }
      try { await cataloguePending.get(generation); }
      catch (error) { return { rows: [], diagnostics: { source: 'r2', skippedReason: 'catalogue_unavailable', error: error.message } }; }
      finally { cataloguePending.delete(generation); }
    }
    const catalogueRows = catalogueCache.get(generation);
    if (!catalogueRows || state.snapshot !== snapshot) {
      return { rows: [], diagnostics: { source: 'r2', skippedReason: 'generation_changed' } };
    }
    const eligible = project(catalogueRows.map(p => String(p.definitionId)), state);
    const rows = catalogueRows.filter(p => eligible.prices[p.definitionId]?.solverMarketCost > 0)
      .map(p => ({ ...p, solverMarketCost: eligible.prices[p.definitionId].solverMarketCost }));
    const selected = selectFutggCatalogue(rows, request);
    selected.rows = selected.rows.map(p => ({ ...p, priceMeta: eligible.prices[p.definitionId] }));
    selected.extraCachedRows = selected.extraCachedRows.map(p => ({ ...p, priceMeta: eligible.prices[p.definitionId] }));
    selected.diagnostics = { ...selected.diagnostics, source: 'r2', platform, gameYear: FUT_GAME_YEAR,
      catalogueGeneration: generation, snapshotGeneration: snapshot.generation,
      snapshotPublishedAt: selected.rows[0]?.priceMeta?.snapshotPublishedAt ?? null,
      refreshNeeded: eligible.refreshNeeded };
    return boundCatalogueResponse(selected);
  };
  return { readPrices, queryCatalogue,
    async getPrices(ids, platform = 'console') {
      const result = await readPrices(ids, platform, { operation: 'refresh' });
      return new Map(Object.entries(result.prices));
    },
  };
};
