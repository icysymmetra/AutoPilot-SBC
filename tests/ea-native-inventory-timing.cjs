// Timing fixture for spec v3 P1-6 (measurement only; it asserts nothing about
// speed). EA web app build 11502, a 1,500-card fake club and a fixed fake
// round trip, with every request counted at UTUtasRequestQueue.send.
// Env: PW, CHROME as in tests/ea-native-club-cache.cjs; EA_TIMING_RTT_MS
// (default 150); EA_BRIDGE_ROOT to time another build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || process.env.PW || 'playwright');

const root = path.resolve(__dirname, '..');
const bundles = path.resolve(process.env.EA_WEBAPP_DIR || path.join(root, 'artifacts/ea-webapp-11502'));
const bridgeRoot = path.resolve(process.env.EA_BRIDGE_ROOT || root);
const base = 'https://www.ea.com/ea-sports-fc/ultimate-team/web-app/';
const rttMs = Number(process.env.EA_TIMING_RTT_MS || 150);
// The bridge starts in experimental-hybrid; EA_TIMING_APPLY_MODE=default times the other mode.
const applyMode = process.env.EA_TIMING_APPLY_MODE || 'experimental-hybrid';

async function run() {
  const source = fs.readFileSync(path.join(bridgeRoot, 'page/ea-data-bridge.js'), 'utf8');
  const end = source.lastIndexOf('\n})();');
  assert.ok(end > 0, 'Bridge IIFE changed');
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || process.env.CHROME,
  });
  try {
    let servedDocument = false;
    const context = await browser.newContext();
    await context.route('**/*', async route => {
      const request = route.request();
      const url = request.url();
      if (request.isNavigationRequest()) {
        if (servedDocument || !url.startsWith(base)) return route.fulfill({ status: 204 });
        servedDocument = true;
      }
      if (!url.startsWith(base)) return route.fulfill({ status: 404 });
      const rel = new URL(url).pathname.slice(new URL(base).pathname.length) || 'index.html';
      const file = path.resolve(bundles, rel);
      if (!file.startsWith(bundles + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return route.fulfill({ status: 404, body: '' });
      }
      return route.fulfill({ path: file, contentType: rel.endsWith('.js') ? 'application/javascript' : 'text/html' });
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack || error.message));
    await page.goto(base);
    await page.waitForFunction(() => window.services?.Club && window.repositories?.Item);
    await page.addScriptTag({ content: source.slice(0, end) + `
      window.timingTest = {
        submitSbcChallenge, applySolutionWithSelectedMode, observableToPromise,
        setApplyMode(mode) { solverApplyMode = mode; },
        seedMultiSolve(challenge, playerById, solutions) {
          currentChallenge = challenge;
          ensureMultiSolveOverlay();
          multiSolveOverlayState.syncPoolSettings({
            ...getDefaultSolverSettings(), excludeSpecial: false, useEvolutionPlayers: true,
          });
          Object.assign(multiSolveOverlayState, { playerById, solutions, solutionsContext: getPriceActionContext() });
          multiSolveOverlayState.startBtn.disabled = false;
          return multiSolveOverlayState;
        },
      };
    ` + source.slice(end) });
    await page.waitForFunction(() => window.timingTest || false, null, { timeout: 10000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });

    const probe = async (rtt, mode) => {
      const api = window.timingTest;
      const makePlayer = (id, pile) => ({
        id, pile, assetId: 200000 + id, resourceId: 200000 + id, itemType: 'player',
        rating: 75, discardValue: 0, untradeable: true, cardsubtypeid: 3, rareflag: 0,
        preferredPosition: 'ST', possiblePositions: ['ST'], teamid: 1, leagueId: 13,
        nation: 14, itemState: 'free', lastSalePrice: 0, timestamp: 1, owners: 1,
        fitness: 99, injuryType: 'none', injuryGames: 0, loans: -1, loyaltyBonus: 0,
        groups: [], playStyle: 250, attributeArray: [70, 70, 70, 70, 70, 70],
        statsArray: [0, 0, 0, 0, 0], lifetimeStats: [0, 0, 0, 0, 0], skillmoves: 1,
        weakfootabilitytypecode: 3, attackingworkrate: 1, defensiveworkrate: 1,
        preferredfoot: 1, academyAttributes: [], guidAssetId: '',
      });
      const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
      const server = {
        club: new Map(range(100001, 1500).map(id => [id, makePlayer(id, ItemPile.CLUB)])),
        storage: new Map(range(200001, 50).map(id => [id, makePlayer(id, ItemPile.STORAGE)])),
        unassigned: new Map(range(300001, 5).map(id => [id, makePlayer(id, ItemPile.PURCHASED)])),
        transfer: new Map(range(400001, 5).map(id => [id, makePlayer(id, ItemPile.TRANSFER)])),
      };
      const suffixes = { club: '/club', storage: '/storagepile', unassigned: '/purchased/items', transfer: '/tradepile' };
      const requests = [];
      let saved = [];
      services.UTUtasRequestQueue.send = req => {
        const requestPath = String(req.path || req._path || req.url || '');
        const method = req.requestType ?? req._requestType;
        let body = req.requestBody ?? req._requestBody ?? req.body;
        if (typeof body === 'string') body = JSON.parse(body);
        requests.push({ requestPath, method, at: performance.now() });
        const response = new EAObservable();
        setTimeout(() => {
          let data;
          const source = Object.keys(suffixes).find(key => requestPath.endsWith(suffixes[key]));
          if (requestPath.endsWith('/club/stats/club')) {
            data = { stat: [{ type: 'players', typeValue: server.club.size }] };
          } else if (source === 'transfer') {
            data = { auctionInfo: [...server.transfer.values()].map(itemData => ({ itemData, tradeId: itemData.id + 10000, expires: -1 })) };
          } else if (source) {
            const start = Number(body?.start ?? 0);
            // Honour the club search's definition filter, as EA's server does.
            const defIds = body?.defId ? new Set(String(body.defId).split(',').map(Number)) : null;
            const pool = [...server[source].values()].filter(item => !defIds || defIds.has(item.resourceId));
            data = { itemData: pool.slice(start, start + Number(body?.count ?? 90)) };
          } else if (/\/sbs\/challenge\/42(\/squad)?$/.test(requestPath)) {
            if (method === HttpRequestMethod.PUT && body?.players) {
              saved = body.players.filter(slot => slot.itemData.id > 0);
              data = {};
            } else if (method === HttpRequestMethod.PUT) {
              for (const { itemData: { id } } of saved) for (const inv of Object.values(server)) inv.delete(id);
              data = { challengeId: 42, setId: 21 };
            } else {
              data = {
                squad: { id: 0, formation: 'f442', valid: true, players: saved.map(({ index, itemData: { id } }) => {
                  const { pile, ...itemData } = makePlayer(id);
                  return { index, itemData };
                }) },
                playerRequirements: Array.from({ length: UTSquadEntity.FIELD_PLAYERS }, (_, index) => ({ index })),
              };
            }
          }
          response.notify({ success: data != null, status: data != null ? 200 : 404, response: data, maxAge: 300 });
        }, rtt);
        return response;
      };
      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'EA_DATA_PURCHASE_RECEIPT_REQUEST') window.postMessage({ ...data, type: 'EA_DATA_PURCHASE_RECEIPT_RESPONSE', ok: true }, '*');
      });
      const measure = async (label, fn) => {
        const from = requests.length, t0 = performance.now();
        let error = null;
        try { await fn(); } catch (e) { error = e?.message ?? String(e); }
        const slice = requests.slice(from);
        const kinds = {};
        for (const r of slice) {
          const key = r.requestPath.replace(/^.*\/fc27/, '').replace(/\d+/g, '#') + ' ' + (r.method ?? 'GET');
          kinds[key] = (kinds[key] || 0) + 1;
        }
        // Per-request timeline (ms from the step's start), for attributing time to
        // network, pacing and cooldowns.
        const trace = slice.map(r => `${Math.round(r.at - t0)} ${r.requestPath.replace(/^.*\/fc27/, '').replace(/\d+/g, '#')} ${r.method ?? 'GET'}`);
        return { label, requests: slice.length, ms: Math.round(performance.now() - t0), kinds, error, trace };
      };
      const rows = [];
      const payload = () => window.eaData.getSolverPayload({ excludeActiveSquad: false, forcePlayersFetch: true, preferWarmSnapshot: true });
      rows.push(await measure('single solve, cold: "Fetch Solutions" inventory payload', payload));
      rows.push(await measure('single solve, warm (<15 s later): inventory payload', payload));

      services.Configuration.setFeatureEnabled(UTServerSettingsRepository.KEY.SBC_ENABLED, true);
      const challenge = {
        id: 42, setId: 21, timesCompleted: 0, status: 'IN_PROGRESS', onSave: new EAObservable(),
        onDataChange: new EAObservable(), canSubmit: () => true, isInProgress: () => true, hasNotStarted: () => false,
        repeatable: true,
      };
      services.SBC.repository.sets._collection[21] = {
        id: 21, timesCompleted: 0, challengesCompletedCount: 0, repeatabilityMode: SBCRepeatabilityMode.UNLIMITED,
        isRepeatable: true, challengesComplete: () => false, getChallenges: () => [challenge],
      };
      saved = [{ index: 0, itemData: { id: 100001 } }];
      challenge.squad = (await api.observableToPromise(services.SBC.sbcDAO.loadChallenge(42, true))).data.squad;
      api.setApplyMode(mode);
      const eleven = from => range(from, 11);
      const lookup = list => new Map(list.map(id => [String(id), { id, definitionId: 200000 + id, isActiveSquadDef: true }]));
      rows.push(await measure(`single solve: apply 11 club cards (${mode} mode)`, () =>
        api.applySolutionWithSelectedMode(challenge, eleven(100002), {
          playerById: lookup(eleven(100002)), preserveExistingValid: false, preHydratedChallenge: true })));
      rows.push(await measure('single solve: submit', () => api.submitSbcChallenge(challenge)));

      services.Squad.requestSquadById = () => {
        const observable = new EAObservable();
        observable.notify({ success: true, status: 200, data: { squad: null } });
        return observable;
      };
      window.addEventListener('message', ({ data }) => {
        let response;
        if (data?.type === 'EA_DATA_PREF_GET') response = { type: 'EA_DATA_PREF_RES', data: null };
        if (response) window.postMessage({ ...data, ...response, ok: true }, '*');
      });
      const plans = [eleven(100020), eleven(100040), eleven(100060)];
      const planLookup = lookup(plans.flat());
      let status = null;
      // A repeatable challenge completes on each submit, and EA's set refresh
      // resets it: NOT_STARTED with no squad, on the same entity.
      challenge.isInProgress = function () { return this.status === 'IN_PROGRESS'; };
      challenge.hasNotStarted = function () { return this.status === 'NOT_STARTED'; };
      const requestChallengesForSet = services.SBC.requestChallengesForSet.bind(services.SBC);
      services.SBC.requestChallengesForSet = (...args) => {
        const observable = requestChallengesForSet(...args);
        observable.observe(challenge, () => { challenge.status = 'NOT_STARTED'; challenge.squad = null; });
        return observable;
      };
      rows.push(await measure('multi-solve: submit 3 planned squads (refresh, 3 x apply + submit, cooldowns, repeat reset)', async () => {
        const state = api.seedMultiSolve(challenge, planLookup, plans.map(solutionIds => ({ solutionIds })));
        state.startBtn.click();
        const deadline = Date.now() + 170000;
        while (state.running && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        status = state.statusEl.textContent;
      }));
      rows.at(-1).status = status;
      return rows;
    };
    await page.addScriptTag({ content: `(${probe})(${rttMs}, ${JSON.stringify(applyMode)}).then(
      result => { window.timingResult = { result }; },
      error => { window.timingResult = { error: error.stack || String(error) }; });` });
    const handle = await page.waitForFunction(() => window.timingResult || false, null, { timeout: 240000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });
    const { error, result } = await handle.jsonValue();
    if (error) throw new Error(error);
    console.log(JSON.stringify({ bridgeRoot, rttMs, applyMode, rows: result, pageErrors }, null, 2));
    for (const row of result) console.log(`${String(row.ms).padStart(7)} ms  ${String(row.requests).padStart(3)} req  ${row.label}${row.error ? `  (error: ${row.error})` : ''}`);
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
