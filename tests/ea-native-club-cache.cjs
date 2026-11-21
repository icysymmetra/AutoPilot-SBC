// EA web app build 11502 with a fake UTAS transport. Set EA_WEBAPP_DIR to
// another local bundle directory or EA_BRIDGE_ROOT to a previous extension build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || process.env.PW || 'playwright');

const root = path.resolve(__dirname, '..');
const bundles = path.resolve(process.env.EA_WEBAPP_DIR || path.join(root, 'artifacts/ea-webapp-11502'));
const bridgeRoot = path.resolve(process.env.EA_BRIDGE_ROOT || root);
const base = 'https://www.ea.com/ea-sports-fc/ultimate-team/web-app/';

async function run() {
  const source = fs.readFileSync(path.join(bridgeRoot, 'page/ea-data-bridge.js'), 'utf8');
  const end = source.lastIndexOf('\n})();');
  assert.ok(end > 0, 'Bridge IIFE changed');
  assert.ok(fs.existsSync(path.join(bundles, 'index.html')), 'EA_WEBAPP_DIR must contain the local EA index and js bundles');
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
        // A 204 leaves the booted document alive when EA redirects to sign-in.
        if (servedDocument || !url.startsWith(base)) return route.fulfill({ status: 204 });
        servedDocument = true;
      }
      if (!url.startsWith(base)) return route.fulfill({ status: 404 });
      const rel = new URL(url).pathname.slice(new URL(base).pathname.length) || 'index.html';
      const file = path.resolve(bundles, rel);
      if (!file.startsWith(bundles + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return route.fulfill({ status: 404, body: '' });
      }
      return route.fulfill({
        path: file,
        contentType: rel.endsWith('.js') ? 'application/javascript' : 'text/html',
      });
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.stack || error.message));
    await page.goto(base);
    await page.waitForFunction(() => window.services?.Club && window.repositories?.Item);
    await page.addScriptTag({ content: source.slice(0, end) + `
      window.inventoryTest = {
        ensureRawInventorySource, submitSbcChallenge, applySolutionWithSelectedMode,
        observableToPromise,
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
    await page.waitForFunction(() => window.inventoryTest || false, null, { timeout: 10000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });

    const probe = async () => {
      const checks = [];
      const observations = {};
      const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
      const { ensureRawInventorySource: read, submitSbcChallenge, applySolutionWithSelectedMode,
        observableToPromise: observe, setApplyMode } = window.inventoryTest;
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
      const sources = {
        club: ['/club', ItemPile.CLUB, 5000],
        storage: ['/storagepile', ItemPile.STORAGE, 6000],
        unassigned: ['/purchased/items', ItemPile.PURCHASED, 7000],
        transfer: ['/tradepile', ItemPile.TRANSFER, 8000],
      };
      const server = Object.fromEntries(Object.entries(sources).map(([key, [, pile, id]]) => [
        key, new Map([id + 1, id + 2, id + 3, id + 4].map(value => [value, makePlayer(value, pile)])),
      ]));
      const requests = [];
      const submitAttempts = [];
      let missingAtSubmit = null;
      let failChallengeLoads = false; // challenge reloads (non-PUT) return 404
      let saved = [];
      services.UTUtasRequestQueue.send = req => {
        const requestPath = String(req.path || req._path || req.url || '');
        const method = req.requestType ?? req._requestType;
        let body = req.requestBody ?? req._requestBody ?? req.body;
        if (typeof body === 'string') body = JSON.parse(body);
        requests.push({ requestPath, method });
        const response = new EAObservable();
        setTimeout(() => {
          let data;
          const source = Object.entries(sources).find(([, [suffix]]) => requestPath.endsWith(suffix))?.[0];
          if (requestPath.endsWith('/club/stats/club')) {
            data = { stat: [{ type: 'players', typeValue: server.club.size }] };
          } else if (source === 'transfer') {
            data = { auctionInfo: [...server.transfer.values()].map(itemData => ({
              itemData, tradeId: itemData.id + 10000, expires: -1,
            })) };
          } else if (source) {
            const start = Number(body?.start ?? 0);
            const count = Number(body?.count ?? 90);
            data = { itemData: [...server[source].values()].slice(start, start + count) };
          } else if (requestPath.endsWith('/sbs/challenge/42/squad') || requestPath.endsWith('/sbs/challenge/42')) {
            if (method !== HttpRequestMethod.PUT && failChallengeLoads) {
              data = null;
            } else if (method === HttpRequestMethod.PUT && body?.players) {
              saved = body.players.filter(slot => slot.itemData.id > 0);
              data = {};
            } else if (method === HttpRequestMethod.PUT) {
              submitAttempts.push(saved.map(slot => slot.itemData.id));
              if (saved.some(slot => slot.itemData.id === missingAtSubmit)) {
                server.club.delete(missingAtSubmit);
                missingAtSubmit = null;
                response.notify({ success: false, status: 400, response: { message: 'Player missing from club/storage' } });
                return;
              }
              for (const { itemData: { id } } of saved) {
                for (const inventory of Object.values(server)) inventory.delete(id);
              }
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
        }, 5);
        return response;
      };
      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'EA_DATA_PURCHASE_RECEIPT_REQUEST') window.postMessage({
          ...data, type: 'EA_DATA_PURCHASE_RECEIPT_RESPONSE', ok: true,
        }, '*');
      });

      const ids = list => list.map(item => item.id);
      for (const [key, [suffix, , baseId]] of Object.entries(sources)) {
        const removed = baseId + 1;
        const initial = ids(await read(key, { force: true }));
        check(`${key}: seeded through the production read`, initial.includes(removed), initial);
        if (key === 'club') await observe(services.Club.clubDao.getStats());
        server[key].delete(removed);
        const before = requests.length;
        const warm = ids(await read(key));
        check(`${key}: warm snapshot reused without a request`, warm.includes(removed) && requests.length === before, warm);
        const fresh = ids(await read(key, { force: true }));
        const networkReads = requests.slice(before).filter(request => request.requestPath.endsWith(suffix)).length;
        observations[key] = { warm, fresh, networkReads };
        check(`${key}: forced read matches the server after removal`,
          fresh.length === server[key].size && fresh.every(id => server[key].has(id)) && networkReads === 1,
          observations[key]);
      }
      const payload = await window.eaData.getSolverPayload({ excludeActiveSquad: false, forcePlayersFetch: true });
      check('public solver payload excludes the removed club item', !ids(payload.clubPlayers).includes(5001), ids(payload.clubPlayers));

      services.Configuration.setFeatureEnabled(UTServerSettingsRepository.KEY.SBC_ENABLED, true);
      const challenge = {
        id: 42, setId: 21, timesCompleted: 0, onSave: new EAObservable(),
        onDataChange: new EAObservable(), canSubmit: () => true,
        isInProgress: () => true, hasNotStarted: () => false,
      };
      services.SBC.repository.sets._collection[21] = {
        id: 21, timesCompleted: 0, challengesCompletedCount: 0,
        repeatabilityMode: SBCRepeatabilityMode.NON_REPEATABLE,
        challengesComplete: () => false, getChallenges: () => [challenge],
      };
      const dao = services.SBC.sbcDAO;
      const submittedIds = [5002, 6002, 7002];
      saved = submittedIds.map((id, index) => ({ index, itemData: { id } }));
      const reload = await observe(dao.loadChallenge(challenge.id, true));
      challenge.squad = reload.data.squad;
      const fieldItems = () => challenge.squad.getFieldPlayers().map(slot => slot.item).filter(item => item.id > 0);
      const fields = fieldItems();
      check('native squad DAO creates pile-zero copies from a response without pile',
        fields.length === 3 && fields.every(item => item.pile === 0), fields.map(item => [item.id, item.pile]));

      const submit = await submitSbcChallenge(challenge);
      check('real EA service dispatches fake save and submit successfully',
        submit.success && requests.some(req => req.method === HttpRequestMethod.PUT && req.requestPath.endsWith('/sbs/challenge/42')));
      const caches = [repositories.Item.getClub().items, repositories.Item.storage, repositories.Item.unassigned];
      const cachedAfterSubmit = submittedIds.filter((id, index) => caches[index].has(id));
      check('successful submit immediately removes consumed IDs regardless of pile', !cachedAfterSubmit.length, cachedAfterSubmit);
      check('targeted submit cleanup retains all three unrelated cards', caches.every((cache, index) => cache.has(submittedIds[index] + 1)));
      const nextInventory = (await Promise.all(['club', 'storage', 'unassigned'].map(key => read(key, { force: true })))).flat();
      check('next forced read excludes all submitted IDs',
        !nextInventory.some(item => submittedIds.includes(item.id)), ids(nextInventory));

      for (const mode of ['experimental-hybrid', 'default']) {
        setApplyMode(mode);
        await read('unassigned', { force: true });
        await read('transfer', { force: true });
        const otherPiles = [ItemPile.PURCHASED, ItemPile.TRANSFER];
        const cleanBefore = otherPiles.every(pile => !repositories.Item.isDirty(pile));
        const originalSquad = challenge.squad;
        await applySolutionWithSelectedMode(challenge, [5003], {
          playerById: new Map([['5003', { id: 5003, definitionId: 205003, isActiveSquadDef: true }]]),
          preserveExistingValid: false, preHydratedChallenge: true,
        });
        const applied = fieldItems();
        check(`${mode}: preserves the original squad binding and restores the applied item's pile`,
          challenge.squad === originalSquad && applied.length === 1 && applied[0].id === 5003 && applied[0].pile === ItemPile.CLUB,
          applied.map(item => [item.id, item.pile]));
        check(`${mode}: apply dirties EA unassigned and transfer lists`,
          cleanBefore && otherPiles.every(pile => repositories.Item.isDirty(pile)));
      }
      // The loaded stats still say four players. A cacheable crawl can stop
      // after page one once the newly repopulated repository exceeds that count.
      for (let id = 5100; id < 5195; id++) server.club.set(id, makePlayer(id, ItemPile.CLUB));
      const beforePaging = requests.length;
      const paged = ids(await read('club', { force: true }));
      const pageRequests = requests.slice(beforePaging).filter(req => req.requestPath.endsWith('/club')).length;
      check('forced club paging continues past the old stats count',
        paged.length === server.club.size && pageRequests === 2, {
          found: paged.length, expected: server.club.size, pageRequests,
        });

      if (window.inventoryTestRunMulti) {
        // The unlogged-in app has no active squad. Supply that independent input
        // and simulate the solver worker's response while running the real overlay,
        // inventory reads, apply logic, and EA save/submit DAOs.
        services.Squad.requestSquadById = () => {
          const observable = new EAObservable();
          observable.notify({ success: true, status: 200, data: { squad: null } });
          return observable;
        };
        challenge.repeatable = true;
        const solveCalls = [];
        let replacementId = 9999;
        window.addEventListener('message', ({ data }) => {
          let response;
          if (data?.type === 'EA_DATA_PREF_GET') response = { type: 'EA_DATA_PREF_RES', data: null };
          if (data?.type === 'EA_SOLVER_REQUEST' && data.payload?.type === 'SOLVE') {
            solveCalls.push(data.payload.payload);
            response = { type: 'EA_SOLVER_RESPONSE', data: { solutions: [[replacementId]] } };
          }
          if (response) window.postMessage({ ...data, ...response, ok: true }, '*');
        });
        const stalePlan = { solutionIds: [5003] };
        const reservedPlan = { solutionIds: [5004] };
        const planLookup = new Map([5003, 5004].map(id => [String(id), { id, definitionId: 200000 + id }]));
        server.club.delete(5003);
        const runMulti = async solutions => {
          const state = window.inventoryTest.seedMultiSolve(challenge, planLookup, solutions);
          state.startBtn.click();
          const end = Date.now() + 55000;
          while (state.running && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
          return state.statusEl.textContent;
        };
        const attemptsBefore = submitAttempts.length;
        const errorStatus = await runMulti([stalePlan, reservedPlan]);
        check('multi-solve stops after one re-solve if its replacement is also missing',
          solveCalls.length === 1 && /missing from club\/storage/.test(errorStatus) && submitAttempts.length === attemptsBefore,
          { solveCalls: solveCalls.length, errorStatus });
        replacementId = 5100;
        server.club.set(5003, makePlayer(5003, ItemPile.CLUB));
        missingAtSubmit = 5003;
        const successStatus = await runMulti([stalePlan, reservedPlan]);
        const recovery = solveCalls[1];
        check('multi-solve uses fresh items and reserves the next planned squad during re-solve',
          solveCalls.length === 2 && recovery?.players.some(item => String(item.id) === String(replacementId)) &&
          !recovery?.players.some(item => String(item.id) === '5003') &&
          recovery?.filters.excludedPlayerIds.includes('5004'),
          { solveCalls: solveCalls.length, excluded: recovery?.filters.excludedPlayerIds,
            poolSize: recovery?.players.length, firstIds: recovery?.players.slice(0, 5).map(item => item.id),
            rating: [recovery?.filters.ratingMin, recovery?.filters.ratingMax] });
        check('multi-solve submits the replacement and the next planned squad',
          !server.club.has(replacementId) && !server.club.has(5004) && /Submitted 2 \/ 2/.test(successStatus) &&
          JSON.stringify(submitAttempts.slice(attemptsBefore)) === JSON.stringify([[5003], [replacementId], [5004]]),
          { successStatus, attempts: submitAttempts.slice(attemptsBefore), lastRequests: requests.slice(-15) });

        // Review finding 2: with an old squad still on the entity, a failed
        // reload must stop the apply before any save.
        const ownedPlan = { solutionIds: [5150] };
        const ownedLookup = new Map([['5150', { id: 5150, definitionId: 205150 }]]);
        const runSeeded = async (lookup, solutions) => {
          const state = window.inventoryTest.seedMultiSolve(challenge, lookup, solutions);
          state.startBtn.click();
          const end = Date.now() + 55000;
          while (state.running && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
          return state;
        };
        const saves = from => requests.slice(from).filter(req =>
          req.method === HttpRequestMethod.PUT && req.requestPath.endsWith('/sbs/challenge/42/squad')).length;
        const oldSquad = challenge.squad;
        failChallengeLoads = true;
        const reloadBefore = requests.length;
        const reloadState = await runSeeded(ownedLookup, [ownedPlan]);
        failChallengeLoads = false;
        check('multi-solve writes nothing when the challenge reload fails, even with an old squad on the entity',
          Boolean(oldSquad) && saves(reloadBefore) === 0 && /could not be reloaded/.test(reloadState.statusEl.textContent) &&
            server.club.has(5150),
          { hadOldSquad: Boolean(oldSquad), saves: saves(reloadBefore), status: reloadState.statusEl.textContent });

        // Review finding 3: a plan made under one EA session is refused under
        // another, before any request.
        const originalSession = services.Authentication.getUtasSession;
        services.Authentication.getUtasSession = () => ({ id: 'session-generated' });
        const state = window.inventoryTest.seedMultiSolve(challenge, ownedLookup, [ownedPlan]);
        services.Authentication.getUtasSession = () => ({ id: 'session-later' });
        const sessionBefore = requests.length;
        state.startBtn.click();
        await new Promise(resolve => setTimeout(resolve, 300));
        const sentAfterSwitch = requests.length - sessionBefore;
        check('multi-solve refuses a plan generated under another EA session before any request',
          sentAfterSwitch === 0 && !state.running && state.solutions.length === 0 && server.club.has(5150),
          { sent: sentAfterSwitch, running: state.running, solutionsLeft: state.solutions.length });
        services.Authentication.getUtasSession = originalSession;

        // Review round 2, finding 1: the session changes inside the apply,
        // after the run's own context checks and just before its save (apply
        // clears the squad with removeAllItems() right before setPlayers and
        // the save; the reload's in-place copy passes an argument). The save
        // must be refused at dispatch.
        services.Authentication.getUtasSession = () => ({ id: 'session-run' });
        const midState = window.inventoryTest.seedMultiSolve(challenge, ownedLookup, [ownedPlan]);
        let switchedInApply = false;
        const squadProto = Object.getPrototypeOf(challenge.squad);
        const originalRemoveAll = squadProto.removeAllItems;
        squadProto.removeAllItems = function (...args) {
          if (!args.length && !switchedInApply) {
            switchedInApply = true;
            services.Authentication.getUtasSession = () => ({ id: 'session-mid-run' });
          }
          return originalRemoveAll.apply(this, args);
        };
        const midBefore = requests.length;
        midState.startBtn.click();
        const midEnd = Date.now() + 55000;
        while (midState.running && Date.now() < midEnd) await new Promise(resolve => setTimeout(resolve, 50));
        const midSubmits = requests.slice(midBefore).filter(req =>
          req.method === HttpRequestMethod.PUT && req.requestPath.endsWith('/sbs/challenge/42')).length;
        squadProto.removeAllItems = originalRemoveAll;
        check('multi-solve refuses every write at dispatch once the EA session changes mid-run',
          switchedInApply && saves(midBefore) === 0 && midSubmits === 0 && server.club.has(5150),
          { switched: switchedInApply, saves: saves(midBefore), submits: midSubmits,
            status: midState.statusEl.textContent });
        services.Authentication.getUtasSession = originalSession;
      }
      return { checks, observations };
    };
    await page.addScriptTag({ content: `window.inventoryTestRunMulti = ${!process.env.EA_BRIDGE_ROOT};
    (${probe})().then(
      result => { window.inventoryResult = { result }; },
      error => { window.inventoryResult = { error: error.stack || String(error) }; }
    );` });
    const resultHandle = await page.waitForFunction(() => window.inventoryResult || false, null, { timeout: 120000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });
    const { error, result } = await resultHandle.jsonValue();
    if (error) throw new Error(error);
    const { checks, observations } = result;
    const failed = checks.filter(check => !check.ok);
    console.log(JSON.stringify({ bridgeRoot, observations, checks, ...(failed.length && { pageErrors }) }, null, 2));
    console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
    assert.equal(failed.length, 0, failed.map(check => check.name).join('\n'));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
