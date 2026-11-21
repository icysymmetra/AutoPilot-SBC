// Spec v3 Phase 1 regression checks against EA web app build 11502 with a fake
// UTAS transport. Every check names the defect it pins. Run against a previous
// build with EA_BRIDGE_ROOT=<package dir> to see which checks the baseline fails.
// Env: PW (playwright-core path) and CHROME (chromium executable), as in
// tests/ea-native-club-cache.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || process.env.PW || 'playwright');

const root = path.resolve(__dirname, '..');
const bundles = path.resolve(process.env.EA_WEBAPP_DIR || path.join(root, 'artifacts/ea-webapp-11502'));
const bridgeRoot = path.resolve(process.env.EA_BRIDGE_ROOT || root);
const base = 'https://www.ea.com/ea-sports-fc/ultimate-team/web-app/';

// Internals the probe drives. Missing ones (older builds) are reported as
// failed checks instead of aborting the run.
const EXPORTS = [
  'ensureRawInventorySource', 'submitSbcChallenge', 'applySolutionWithSelectedMode',
  'observableToPromise', 'submitPointsBatch', 'moveItemsToClub', 'buyTransferMarketItem',
  'handleSetSolveCompletionState', 'clearPlayersSnapshotCache', 'getPriceActionContext',
  'classifySbcOutcome',
];

async function run() {
  let source = fs.readFileSync(path.join(bridgeRoot, 'page/ea-data-bridge.js'), 'utf8');
  // Shorten the mutation and read deadlines so a lost response resolves in
  // test time. Both builds read these constants; only the deadline changes.
  source = source
    .replace('const MUTATION_UNRESOLVED_AFTER_MS = 30000;', 'const MUTATION_UNRESOLVED_AFTER_MS = 1500;')
    .replace('const OBSERVABLE_READ_TIMEOUT_MS = 30000;', 'const OBSERVABLE_READ_TIMEOUT_MS = 1500;');
  const end = source.lastIndexOf('\n})();');
  assert.ok(end > 0, 'Bridge IIFE changed');
  assert.ok(fs.existsSync(path.join(bundles, 'index.html')), 'EA_WEBAPP_DIR must contain the local EA index and js bundles');
  const exportsSource = EXPORTS.map(name =>
    `${JSON.stringify(name)}: (() => { try { return ${name}; } catch { return null; } })()`).join(',\n');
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
      window.inventoryP1 = {
        ${exportsSource},
        setApplyMode(mode) { solverApplyMode = mode; },
        // False on builds without the guard.
        submissionPending(challenge) {
          try { return submissionStates.has(getSubmissionKey(challenge)); } catch { return false; }
        },
      };
    ` + source.slice(end) });
    await page.waitForFunction(() => window.inventoryP1 || false, null, { timeout: 10000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });

    const probe = async () => {
      const checks = [];
      const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
      const api = window.inventoryP1;
      const missing = Object.entries(api).filter(([, value]) => value == null).map(([name]) => name);
      if (missing.length) check('build exposes every probed internal', false, missing);
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      const waitUntil = async (condition, ms = 2000) => {
        const deadline = Date.now() + ms;
        while (!condition() && Date.now() < deadline) await wait(10);
      };
      const settle = async promise => {
        try { return { value: await promise }; } catch (error) { return { error }; }
      };
      const read = (...args) => api.ensureRawInventorySource(...args);
      const observe = observable => api.observableToPromise(observable);
      const ids = list => (list ?? []).map(item => item.id);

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
      // Knobs the checks flip. Each check restores what it changes.
      const knobs = {
        latencyMs: 5,
        failClubPageAt: null, // offset whose club page returns 400
        clubExtra: [], // extra items returned once by the next club search
        saveResponse: null, // override for the next squad save
        reloadDrop: null, // id omitted from squad reloads
        holdOneClick: false, // hold One-Click submits unanswered (see held)
        held: [], // held One-Click submits: { response, ids, challengeId }
        oneClickStatus: null, // status for the next One-Click submit (e.g. 503)
        oneClickSparse: false, // the next One-Click submit answers 200 {} without counting
        reloadFail: false, // squad reload GETs return 404
        failUnassigned: false, // the next unassigned read returns 400
        challengeList: {}, // setId -> challenge DTOs for /sbs/setId/<id>/challenges
        holdSave: false, // hold the next squad save (see heldSave)
        heldSave: [], // release functions for held saves
        holdClubPage: false, // hold the next club page (see heldClub)
        heldClub: [], // release functions for held club pages
      };
      // Answer a held One-Click submit late, as a committed success.
      const deliverHeld = () => {
        for (const { response, ids, challengeId } of knobs.held.splice(0)) {
          for (const id of ids) for (const inventory of Object.values(server)) inventory.delete(id);
          response.notify({ success: true, status: 200, response: { challengeId, setId: 31, submittedScore: 50 } });
        }
      };
      const requests = [];
      let saved = [];
      services.UTUtasRequestQueue.send = req => {
        const requestPath = String(req.path || req._path || req.url || '');
        const method = req.requestType ?? req._requestType;
        let body = req.requestBody ?? req._requestBody ?? req.body;
        if (typeof body === 'string') body = JSON.parse(body);
        const kind =
          /\/sbs\/challenge\/\d+\/squad$/.test(requestPath) && method === HttpRequestMethod.PUT ? 'save'
            : /\/sbs\/challenge\/\d+$/.test(requestPath) && method === HttpRequestMethod.PUT ? 'submit'
              : /\/item\/submit$/.test(requestPath) ? 'oneclick'
                : /\/sbs\/challenge\/\d+\/squad$/.test(requestPath) ? 'reload'
                  : /\/sbs\/setId\/\d+\/challenges$/.test(requestPath) ? 'challenges'
                    : 'other';
        requests.push({ requestPath, method, kind, start: body?.start ?? null });
        const response = new EAObservable();
        if (knobs.holdClubPage && requestPath.endsWith('/club') && !requestPath.endsWith('/stats/club')) {
          knobs.holdClubPage = false;
          const start = Number(body?.start ?? 0);
          const itemData = [...server.club.values()].slice(start, start + Number(body?.count ?? 90));
          knobs.heldClub.push(() => response.notify({ success: true, status: 200, response: { itemData }, maxAge: 300 }));
          return response;
        }
        if (kind === 'oneclick' && knobs.holdOneClick) {
          knobs.held.push({ response, ids: body?.playerItemIds ?? [],
            challengeId: Number(requestPath.match(/challenge\/(\d+)\//)[1]) });
          return response;
        }
        setTimeout(() => {
          let data;
          const source = Object.entries(sources).find(([, [suffix]]) => requestPath.endsWith(suffix))?.[0];
          if (requestPath.endsWith('/club/stats/club')) {
            data = { stat: [{ type: 'players', typeValue: server.club.size }] };
          } else if (source === 'transfer') {
            data = { auctionInfo: [...server.transfer.values()].map(itemData => ({
              itemData, tradeId: itemData.id + 10000, expires: -1,
            })) };
          } else if (source === 'unassigned' && knobs.failUnassigned) {
            knobs.failUnassigned = false;
            response.notify({ success: false, status: 400, response: null });
            return;
          } else if (source) {
            const start = Number(body?.start ?? 0);
            const count = Number(body?.count ?? 90);
            if (source === 'club' && knobs.failClubPageAt != null && start === knobs.failClubPageAt) {
              response.notify({ success: false, status: 400, response: null });
              return;
            }
            data = { itemData: [...server[source].values()].slice(start, start + count) };
            if (source === 'club' && knobs.clubExtra.length) {
              data.itemData = data.itemData.concat(knobs.clubExtra);
              knobs.clubExtra = [];
            }
          } else if (kind === 'save' && knobs.holdSave) {
            knobs.holdSave = false;
            const players = body.players.filter(slot => slot.itemData.id > 0);
            knobs.heldSave.push(() => {
              saved = players;
              response.notify({ success: true, status: 200, response: {}, maxAge: 300 });
            });
            return;
          } else if (kind === 'save') {
            if (knobs.saveResponse) {
              const override = knobs.saveResponse;
              knobs.saveResponse = null;
              response.notify(override);
              return;
            }
            saved = body.players.filter(slot => slot.itemData.id > 0);
            data = {};
          } else if (kind === 'submit') {
            for (const { itemData: { id } } of saved) {
              for (const inventory of Object.values(server)) inventory.delete(id);
            }
            data = { challengeId: 42, setId: 21 };
          } else if (kind === 'reload' && knobs.reloadFail) {
            data = null;
          } else if (kind === 'reload') {
            data = {
              squad: { id: 0, formation: 'f442', valid: true, players: saved
                .filter(({ itemData: { id } }) => id !== knobs.reloadDrop)
                .map(({ index, itemData: { id } }) => {
                  const { pile, ...itemData } = makePlayer(id);
                  return { index, itemData };
                }) },
              playerRequirements: Array.from({ length: UTSquadEntity.FIELD_PLAYERS }, (_, index) => ({ index })),
            };
          } else if (kind === 'oneclick' && knobs.oneClickSparse) {
            knobs.oneClickSparse = false;
            data = {}; // nothing consumed, no progress
          } else if (kind === 'oneclick' && knobs.oneClickStatus) {
            const status = knobs.oneClickStatus;
            knobs.oneClickStatus = null;
            response.notify({ success: false, status, response: null });
            return;
          } else if (kind === 'oneclick') {
            for (const id of body?.playerItemIds ?? []) {
              for (const inventory of Object.values(server)) inventory.delete(id);
            }
            const challengeId = Number(requestPath.match(/challenge\/(\d+)\//)[1]);
            data = { challengeId, setId: 31, submittedScore: 50 };
          } else if (kind === 'challenges') {
            const setId = Number(requestPath.match(/setId\/(\d+)\//)[1]);
            data = knobs.challengeList[setId] ? { challenges: knobs.challengeList[setId] } : null;
          }
          response.notify({ success: data != null, status: data != null ? 200 : 404, response: data, maxAge: 300 });
        }, knobs.latencyMs);
        return response;
      };
      window.addEventListener('message', ({ data }) => {
        if (data?.type === 'EA_DATA_PURCHASE_RECEIPT_REQUEST') window.postMessage({
          ...data, type: 'EA_DATA_PURCHASE_RECEIPT_RESPONSE', ok: true,
        }, '*');
      });
      let sessionId = 'session-a';
      services.Authentication.getUtasSession = () => ({ id: sessionId });
      const count = (from, kind) => requests.slice(from).filter(entry => entry.kind === kind).length;
      const clubPages = from => requests.slice(from).filter(entry => entry.requestPath.endsWith('/club')).length;

      // ---- P1-4: stats from an older, smaller club must not certify a partial crawl.
      await observe(services.Club.clubDao.getStats()); // EA now believes the club has 4 cards
      for (let id = 5100; id < 5193; id++) server.club.set(id, makePlayer(id, ItemPile.CLUB)); // 97 on the server
      {
        const result = await settle(read('club'));
        const found = ids(result.value);
        check('P1-4 first club read with stale stats returns all 97 cards, never 90 as complete',
          found.length === server.club.size, { found: found.length, server: server.club.size, error: result.error?.message });
      }

      // ---- P1-4: a failed second page publishes nothing.
      {
        knobs.failClubPageAt = 90;
        const failed = await settle(read('club', { force: true }));
        knobs.failClubPageAt = null;
        check('P1-4 forced club read with a failed second page rejects instead of returning a partial club',
          failed.error && !failed.value, { returned: failed.value?.length ?? null, error: failed.error?.message });
        const before = requests.length;
        const next = ids(await read('club'));
        check('P1-4 the next read after a failed crawl crawls again and returns the whole club',
          next.length === server.club.size && clubPages(before) >= 2, { found: next.length, pages: clubPages(before) });
      }

      // ---- P1-4: a forced read never joins a weaker in-flight read.
      {
        server.club.delete(5100);
        const soft = read('club', { ttlMs: 0 });
        const hard = read('club', { force: true });
        const [softResult, hardResult] = await Promise.all([settle(soft), settle(hard)]);
        const cachedAfter = ids(await read('club'));
        check('P1-4 overlapping soft and forced reads: the forced read sees the server, and so does the cache afterwards',
          hardResult.value && !ids(hardResult.value).includes(5100) && !cachedAfter.includes(5100),
          { hard: hardResult.value?.length, hardHas5100: ids(hardResult.value).includes(5100),
            cacheHas5100: cachedAfter.includes(5100), softError: softResult.error?.message ?? null });
      }

      // ---- P1-4: a local mutation during the crawl drops the crawl (existing behaviour, regression guard).
      {
        knobs.latencyMs = 40;
        const pending = settle(read('club', { force: true }));
        await wait(15);
        api.clearPlayersSnapshotCache({ clearWarmLookup: true, bumpRevision: true });
        const result = await pending;
        knobs.latencyMs = 5;
        check('P1-4 a crawl that overlaps a local invalidation is not published',
          Boolean(result.error), { returned: result.value?.length ?? null });
      }

      // ---- P1-5: a UTAS session change invalidates snapshots.
      {
        await read('club', { force: true });
        sessionId = 'session-b';
        server.club.delete(5101);
        const before = requests.length;
        const after = ids(await read('club'));
        check('P1-5 a same-persona session change forces a fresh read',
          !after.includes(5101) && clubPages(before) >= 1, { has5101: after.includes(5101), pages: clubPages(before) });
      }

      // ---- P1-5: a response that returns after the session changed is dropped.
      {
        knobs.latencyMs = 40;
        const pending = settle(read('club', { force: true }));
        await wait(15);
        sessionId = 'session-c';
        const result = await pending;
        knobs.latencyMs = 5;
        check('P1-5 a late response from the old session generation is dropped',
          Boolean(result.error), { returned: result.value?.length ?? null });
      }
      // ---- P1-5: storage is also re-read after a session change (review finding 5).
      {
        await read('storage', { force: true });
        await read('storage');
        server.storage.delete(6002);
        sessionId = 'session-d';
        const before = requests.length;
        const after = ids(await read('storage'));
        const storageReads = requests.slice(before).filter(entry => entry.requestPath.endsWith('/storagepile')).length;
        check('P1-5 a session change also forces a fresh storage read',
          !after.includes(6002) && storageReads >= 1, { has6002: after.includes(6002), storageReads });
      }

      // ---- P1-4: a late page from an obsolete crawl cannot repopulate later reads (review 2, finding 5).
      {
        await read('club', { force: true });
        knobs.holdClubPage = true;
        const old = settle(read('club', { force: true })); // first page held: still has 5120
        await wait(20);
        sessionId = 'session-e';
        server.club.delete(5120);
        const replacement = ids(await read('club', { force: true }));
        for (const release of knobs.heldClub.splice(0)) release();
        const oldResult = await old;
        const nativeHas = repositories.Item.getClub().items.has(5120);
        const before = requests.length;
        const after = ids(await read('club', { ttlMs: 0 }));
        check('P1-4 a late page from an obsolete club read cannot repopulate a later warm read',
          !replacement.includes(5120) && Boolean(oldResult.error) && !after.includes(5120) && clubPages(before) >= 1,
          { replacementHas: replacement.includes(5120), oldError: oldResult.error?.message ?? null, nativeHas,
            afterHas: after.includes(5120), pages: clubPages(before) });
      }

      // ---- P1-4: a failed hard read of a small pile publishes nothing (review finding 8).
      {
        await read('unassigned', { force: true });
        knobs.failUnassigned = true;
        const failed = await settle(read('unassigned', { force: true }));
        const next = ids(await read('unassigned'));
        check('P1-4 a failed hard unassigned read rejects, and the next read returns the pile',
          failed.error && !failed.value && next.length === server.unassigned.size,
          { returned: failed.value ?? null, error: failed.error?.message ?? null, next });
      }
      await read('club', { force: true });
      await read('storage', { force: true });

      // ---- Challenge fixture shared by apply and submit checks.
      services.Configuration.setFeatureEnabled(UTServerSettingsRepository.KEY.SBC_ENABLED, true);
      const challenge = {
        id: 42, setId: 21, timesCompleted: 0, status: 'IN_PROGRESS', onSave: new EAObservable(),
        onDataChange: new EAObservable(), canSubmit: () => true,
        isInProgress: () => true, hasNotStarted: () => false,
      };
      services.SBC.repository.sets._collection[21] = {
        id: 21, timesCompleted: 0, challengesCompletedCount: 0,
        repeatabilityMode: SBCRepeatabilityMode.NON_REPEATABLE,
        challengesComplete: () => false, getChallenges: () => [challenge],
      };
      const dao = services.SBC.sbcDAO;
      const hydrate = async squadIds => {
        saved = squadIds.map((id, index) => ({ index, itemData: { id } }));
        challenge.squad = (await observe(dao.loadChallenge(challenge.id, true))).data.squad;
      };
      const lookupFor = list => new Map(list.map(id => [String(id), { id, definitionId: 200000 + id, isActiveSquadDef: true }]));
      api.setApplyMode?.('default');

      // ---- P1-1: a 409 save is final: one save PUT, no second save, no submit.
      {
        await hydrate([5004]);
        knobs.saveResponse = { success: false, status: 409, response: { itemViolations: [{ itemIds: [5003] }] } };
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: false, preHydratedChallenge: true,
        }));
        // A caller submits only after apply resolves.
        if (!applied.error) await settle(api.submitSbcChallenge(challenge));
        const outcome = applied.error?.outcome ?? null;
        check('P1-1 a 409 save sends exactly one save PUT and zero submits',
          applied.error && count(before, 'save') === 1 && count(before, 'submit') === 0,
          { threw: Boolean(applied.error), saves: count(before, 'save'), submits: count(before, 'submit'),
            message: applied.error?.message ?? null });
        check('P1-1 a 409 save is classified as a squad conflict, not an ownership failure',
          outcome?.kind === 'conflict' && applied.error?.code !== 'EA_APPLY_IDS_MISSING', { outcome, code: applied.error?.code });
      }

      // ---- P1-1: an apply without a loaded squad fails (review 2, finding 3).
      {
        const before = requests.length;
        const bare = { ...challenge, squad: null };
        const applied = await settle(api.applySolutionWithSelectedMode(bare, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: false, preHydratedChallenge: true,
        }));
        check('P1-1 an apply to a challenge without a loaded squad fails instead of returning an empty success',
          Boolean(applied.error) && count(before, 'save') === 0,
          { code: applied.error?.code ?? null, value: applied.value ?? null, saves: count(before, 'save') });
      }

      // ---- P1-1: a reload that lost a card is detected.
      {
        await hydrate([5004]);
        knobs.reloadDrop = 5003;
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: false, preHydratedChallenge: true,
        }));
        knobs.reloadDrop = null;
        if (!applied.error) await settle(api.submitSbcChallenge(challenge));
        check('P1-1 a reload missing a requested card fails the apply as missing inventory, with no submit',
          applied.error?.code === 'EA_APPLY_IDS_MISSING' && count(before, 'submit') === 0,
          { code: applied.error?.code ?? null, submits: count(before, 'submit'), message: applied.error?.message ?? null });
      }

      // ---- P1-1: without a server reload the apply is not verified (review finding 4).
      {
        await hydrate([5004]);
        knobs.reloadFail = true;
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5106], {
          playerById: lookupFor([5106]), preserveExistingValid: false, preHydratedChallenge: true,
        }));
        knobs.reloadFail = false;
        check('P1-1 an apply whose verification reload fails is reported unverified, not applied',
          applied.error?.code === 'EA_APPLY_UNVERIFIED' && count(before, 'save') === 1,
          { code: applied.error?.code ?? null, saves: count(before, 'save'), message: applied.error?.message ?? null });
      }

      // ---- P1-1: hybrid apply stops after a rejected save (review finding 7).
      {
        api.setApplyMode?.('experimental-hybrid');
        await hydrate([5004]);
        knobs.saveResponse = { success: false, status: 409, response: { itemViolations: [{ itemIds: [5107] }] } };
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5107], {
          playerById: lookupFor([5107]), preserveExistingValid: false, preHydratedChallenge: true,
        }));
        api.setApplyMode?.('default');
        check('P1-1 hybrid apply: a 409 save sends one save, no reload, no fallback save, and reports a conflict',
          applied.error?.outcome?.kind === 'conflict' && count(before, 'save') === 1 && count(before, 'reload') === 0,
          { kind: applied.error?.outcome?.kind ?? null, saves: count(before, 'save'), reloads: count(before, 'reload') });
      }

      // ---- P1-1: outcome classification.
      {
        const classify = api.classifySbcOutcome;
        const cases = [
          [{ success: false, error: '470' }, 'rejected'],
          [{ success: false, status: null, error: '470' }, 'rejected'],
          [{ success: false, status: 503 }, 'unresolved'],
          // A 5xx stays unresolved whatever code or text comes with it (review 3, finding 5).
          [{ success: false, status: 503, error: 'SERVER_BUSY' }, 'unresolved'],
          [{ success: false, status: 502, errorMessage: 'Rate limit, try again later' }, 'unresolved'],
          [{ success: false, status: 200 }, 'unresolved'],
          [{ success: false, status: 409 }, 'conflict'],
          [{ success: false, status: 400, errorMessage: 'Player missing from club/storage' }, 'ownership'],
          [{ success: false, status: 446 }, 'chemistry'],
          [{ success: false, status: 429 }, 'throttled'],
          [{ success: false, status: 0 }, 'unresolved'],
          [{ success: false, status: null }, 'unresolved'],
          [{ success: false, error: 'UNRESOLVED', unresolved: true }, 'unresolved'],
          [{ success: true, status: 200 }, 'ok'],
        ];
        const got = cases.map(([input, expected]) => ({ expected, got: classify ? classify(input) : null }));
        check('P1-1 code-only, conflict, ownership, chemistry, throttled and unresolved outcomes are distinct',
          got.every(entry => entry.expected === entry.got), got);
      }

      // ---- P1-2: a competing submit while one is pending is refused.
      {
        await hydrate([5002]);
        knobs.latencyMs = 60;
        const before = requests.length;
        const [first, second] = await Promise.all([
          settle(api.submitSbcChallenge(challenge)),
          (async () => { await wait(5); return settle(api.submitSbcChallenge(challenge)); })(),
        ]);
        knobs.latencyMs = 5;
        check('P1-2 a second submit for the same challenge while the first is pending is refused',
          first.value?.success === true && second.value?.success !== true && count(before, 'submit') === 1,
          { first: first.value?.success, second: second.value?.error ?? second.error?.message, submits: count(before, 'submit') });
      }

      // ---- P1-2: the native Submit button and the extension share one lock (review finding 2).
      {
        await hydrate([5105]);
        knobs.latencyMs = 60;
        const before = requests.length;
        const setEntity = services.SBC.repository.sets._collection[21];
        const [ours, native] = await Promise.all([
          settle(api.submitSbcChallenge(challenge)),
          (async () => { await wait(5); return settle(observe(services.SBC.submitChallenge(challenge, setEntity, true, false, true, true))); })(),
        ]);
        knobs.latencyMs = 5;
        check('P1-2 an overlapping native Submit is refused while the extension submit is pending',
          // Require the refusal itself: one PUT alone also happens when our own submit fails for another reason.
          count(before, 'submit') === 1 && ours.value?.success === true && native.value?.success !== true
            && String(native.value?.error?.code ?? native.value?.error ?? '') === 'EA_SUBMIT_IN_FLIGHT',
          { ours: ours.value?.success ?? ours.error?.message, native: native.value?.success ?? native.error?.message,
            nativeError: native.value?.error ?? null, submits: count(before, 'submit') });
      }

      // ---- P1-2: no other save can replace the squad while our submit is pending (review 3, finding 4).
      {
        await hydrate([5131]);
        const before = requests.length;
        knobs.holdSave = true;
        const ours = settle(api.submitSbcChallenge(challenge));
        await waitUntil(() => knobs.heldSave.length > 0);
        knobs.holdSave = false; // a build whose submit sends no save must not hold the competing one
        const other = { ...challenge, squad: challenge.squad };
        const competing = await observe(services.SBC.saveChallenge(other));
        const savesWhileHeld = count(before, 'save');
        for (const release of knobs.heldSave.splice(0)) release();
        const result = await ours;
        check('P1-2 a competing squad save is refused while our submit is pending; EA\'s own save goes through',
          competing.success !== true && String(competing.error?.code ?? competing.error ?? '') === 'EA_SUBMIT_IN_FLIGHT'
            && savesWhileHeld === 1 && result.value?.success === true && count(before, 'submit') === 1,
          { competing: competing.error?.code ?? competing.success, savesWhileHeld,
            ours: result.value?.success ?? result.error?.message, submits: count(before, 'submit') });
      }

      // ---- P1-2: a save already in flight holds off the submit (review 5).
      {
        await hydrate([5151]);
        const before = requests.length;
        knobs.holdSave = true;
        const other = { ...challenge, squad: challenge.squad };
        const earlier = observe(services.SBC.saveChallenge(other)); // EA's UI saving, still in flight
        await waitUntil(() => knobs.heldSave.length > 0);
        knobs.holdSave = false;
        const refused = await settle(api.submitSbcChallenge(challenge));
        const submitsWhileSaving = count(before, 'submit');
        for (const release of knobs.heldSave.splice(0)) release();
        await earlier;
        const after = await settle(api.submitSbcChallenge(challenge));
        check('P1-2 a squad save already in flight holds off our submit until it settles',
          refused.value?.success !== true && String(refused.value?.error ?? '') === 'EA_SUBMIT_SAVE_PENDING'
            && submitsWhileSaving === 0 && after.value?.success === true && count(before, 'submit') === 1,
          { refused: refused.value?.error ?? refused.error?.message, submitsWhileSaving,
            after: after.value?.success ?? after.error?.message, submits: count(before, 'submit') });
      }

      // ---- P1-3: the native Submit button path evicts reloaded (pile 0) copies too.
      {
        await read('club', { force: true });
        await hydrate([5003]);
        const club = repositories.Item.getClub().items;
        const hadBefore = club.has(5003);
        const hooked = Boolean(services.SBC.submitChallenge.__eaDataPurchaseCompletion);
        const setEntity = services.SBC.repository.sets._collection[21];
        const result = await observe(services.SBC.submitChallenge(challenge, setEntity, true, false, true, true));
        const after = ids(await read('club'));
        check('P1-3 a native manual submit evicts the submitted card from EA\'s club index and our snapshot',
          result.success && hadBefore && !club.has(5003) && !after.includes(5003),
          { success: result.success, hooked, hadBefore, stillIndexed: club.has(5003), inSnapshot: after.includes(5003) });
      }

      // ---- Points fixture.
      const pointsSet = {
        id: 31, timesCompleted: 0, challengesCompletedCount: 0, totalSubmittedScore: 0,
        repeatabilityMode: SBCRepeatabilityMode.NON_REPEATABLE, isRepeatable: false,
        challengesComplete: () => false, isComplete: () => false, getChallenges: () => [],
      };
      services.SBC.repository.sets._collection[31] = pointsSet;
      const makePointsChallenge = id => ({
        id, setId: 31, status: 'IN_PROGRESS', timesCompleted: 0, submittedScore: 0, scoreRequirement: 500,
        onDataChange: new EAObservable(), hasNotStarted: () => false, isInProgress: () => true,
      });
      const challengeDto = (id, submittedScore) => ({
        challengeId: id, setId: 31, status: 'IN_PROGRESS', timesCompleted: 0, submittedScore,
        scoreRequirement: 500, elgReq: [], name: 'points', priority: 1, type: 'POINTS',
      });

      // ---- P1-3: a points batch with a storage card leaves no ghost in the club index.
      {
        await read('club', { force: true });
        await read('storage', { force: true });
        // EA's One-Click search files storage results in the club index.
        knobs.clubExtra = [makePlayer(6003, ItemPile.STORAGE)];
        const criteria = new UTSearchCriteriaDTO();
        criteria.sbcChallengeId = 77;
        criteria.pileSearchType = PileSearchType.STORAGE;
        criteria.count = 61;
        await observe(services.Club.search(criteria));
        const club = repositories.Item.getClub().items;
        const ghosted = club.has(6003);
        const result = await api.submitPointsBatch(makePointsChallenge(77), pointsSet, [6003]);
        const after = ids(await read('club'));
        check('P1-3 a successful points batch evicts its storage card from the club index and our snapshot',
          result.ok && ghosted && !club.has(6003) && !after.includes(6003),
          { ok: result.ok, reason: result.reason ?? null, ghosted, stillIndexed: club.has(6003), inSnapshot: after.includes(6003) });
      }

      // ---- P1-3: a points storage search never puts its card into the ordinary club pool.
      {
        knobs.clubExtra = [makePlayer(6004, ItemPile.STORAGE)];
        const criteria = new UTSearchCriteriaDTO();
        criteria.sbcChallengeId = 80;
        criteria.pileSearchType = PileSearchType.STORAGE;
        criteria.count = 61;
        await observe(services.Club.search(criteria));
        const indexed = repositories.Item.getClub().items.has(6004);
        const pool = ids(await read('club', { ttlMs: 0 }));
        check('P1-3 after a points storage search, an ordinary club read excludes the storage card',
          indexed && !pool.includes(6004), { indexed, inPool: pool.includes(6004) });
      }

      // ---- P1-2: a points response lost after commit is never resubmitted (review finding 1).
      {
        const pointsChallenge = makePointsChallenge(78);
        knobs.holdOneClick = true;
        const before = requests.length;
        const first = await api.submitPointsBatch(pointsChallenge, pointsSet, [5004]);
        knobs.holdOneClick = false;
        knobs.challengeList[31] = [challengeDto(78, 50)]; // the server did commit it
        const second = await api.submitPointsBatch(pointsChallenge, pointsSet, [5004]);
        const third = await api.submitPointsBatch(pointsChallenge, pointsSet, [5004]);
        check('P1-2 a lost points response is unresolved; after the server shows it committed, the same plan is refused every time',
          !first.ok && first.unresolved === true && !second.ok && !third.ok && count(before, 'oneclick') === 1,
          { first: first.reason, second: second.reason, third: third.reason, oneClickSent: count(before, 'oneclick') });
        knobs.held.splice(0); // that request is never answered
      }

      // ---- P1-2: unchanged progress does not unlock; EA's late answer does.
      {
        const fresh = makePointsChallenge(79);
        knobs.holdOneClick = true;
        const before = requests.length;
        const lost = await api.submitPointsBatch(fresh, pointsSet, [5103]);
        knobs.holdOneClick = false;
        knobs.challengeList[31] = [challengeDto(79, 0)]; // not visible yet
        const blocked = await api.submitPointsBatch(fresh, pointsSet, [5104]);
        const sentWhileBlocked = count(before, 'oneclick');
        deliverHeld(); // EA answers the first request: it committed
        await waitUntil(() => !api.submissionPending(fresh));
        const repeat = await api.submitPointsBatch(fresh, pointsSet, [5103]);
        const next = await api.submitPointsBatch(fresh, pointsSet, [5104]);
        check('P1-2 unchanged progress keeps blocking; a late success unlocks new cards but never the submitted ones',
          !lost.ok && !blocked.ok && sentWhileBlocked === 1 && !repeat.ok && next.ok && count(before, 'oneclick') === 2,
          { lost: lost.reason, blocked: blocked.reason, sentWhileBlocked, repeat: repeat.reason,
            next: next.reason ?? 'ok', oneClickSent: count(before, 'oneclick') });
      }

      // ---- P1-2: a 5xx answer is unresolved, not a failure to retry (review finding 3).
      {
        const pointsChallenge = makePointsChallenge(81);
        knobs.oneClickStatus = 503;
        const before = requests.length;
        const first = await api.submitPointsBatch(pointsChallenge, pointsSet, [5108]);
        knobs.challengeList[31] = [challengeDto(81, 0)];
        const second = await api.submitPointsBatch(pointsChallenge, pointsSet, [5109]);
        check('P1-2 a 503 on a points submit is unresolved and the next submit is held after reconciling',
          !first.ok && first.unresolved === true && !second.ok && count(before, 'oneclick') === 1 && count(before, 'challenges') >= 1,
          { first: first.reason, second: second.reason, oneClickSent: count(before, 'oneclick'), reads: count(before, 'challenges') });
      }

      // ---- P1-2: progress that moved is not proof this request committed (reviews 2 and 3, finding 1).
      // An earlier batch is acknowledged on one object; a stale object for the same challenge then
      // submits a batch whose answer is lost. The server's progress came from the earlier batch.
      {
        const current = makePointsChallenge(82);
        const stale = makePointsChallenge(82);
        const before = requests.length;
        const acknowledged = await api.submitPointsBatch(current, pointsSet, [5110]);
        knobs.holdOneClick = true;
        const lost = await api.submitPointsBatch(stale, pointsSet, [5111]);
        knobs.holdOneClick = false;
        knobs.challengeList[31] = [challengeDto(82, 50)]; // moved by the acknowledged batch
        const retry = await api.submitPointsBatch(stale, pointsSet, [5112]);
        const nextClick = await api.submitPointsBatch(stale, pointsSet, [5113]);
        const sentWhileHeld = count(before, 'oneclick');
        deliverHeld(); // EA finally answers the lost request
        await waitUntil(() => !api.submissionPending(stale));
        const afterAnswer = await api.submitPointsBatch(current, pointsSet, [5114]);
        check('P1-2 moved progress never frees a lost request: retries stay refused until EA answers it',
          acknowledged.ok && !lost.ok && lost.unresolved === true && !retry.ok && !nextClick.ok
            && sentWhileHeld === 2 && afterAnswer.ok && count(before, 'oneclick') === 3,
          { acknowledged: acknowledged.reason ?? 'ok', retry: retry.reason, nextClick: nextClick.reason,
            sentWhileHeld, afterAnswer: afterAnswer.reason ?? 'ok', oneClickSent: count(before, 'oneclick') });
      }

      // ---- P1-2: moved progress does not spend the IDs; EA's late rejection frees them (review 4).
      {
        const pointsChallenge = makePointsChallenge(83);
        knobs.holdOneClick = true;
        const lost = await api.submitPointsBatch(pointsChallenge, pointsSet, [5115]);
        knobs.holdOneClick = false;
        knobs.challengeList[31] = [challengeDto(83, 50)];
        const retry = await api.submitPointsBatch(pointsChallenge, pointsSet, [5116]);
        for (const { response } of knobs.held.splice(0)) {
          response.notify({ success: false, status: 409, response: { itemViolations: [{ itemIds: [5115] }] } });
        }
        await waitUntil(() => !api.submissionPending(pointsChallenge));
        const before = requests.length;
        const again = await api.submitPointsBatch(pointsChallenge, pointsSet, [5115]);
        check('P1-2 after moved progress, a late rejection frees the cards for a new submit',
          !lost.ok && !retry.ok && again.ok && count(before, 'oneclick') === 1,
          { retry: retry.reason, again: again.reason ?? 'ok', oneClickSent: count(before, 'oneclick') });
      }

      // ---- P1-2: a points success with no server evidence stops the plan (review 5).
      {
        const pointsChallenge = makePointsChallenge(84);
        knobs.oneClickSparse = true;
        const before = requests.length;
        const first = await api.submitPointsBatch(pointsChallenge, pointsSet, [5117]);
        const next = await api.submitPointsBatch(pointsChallenge, pointsSet, [5118]);
        check('P1-2 a points "success" without server confirmation is unresolved and no follow-up batch is sent',
          !first.ok && first.unresolved === true && !next.ok && count(before, 'oneclick') === 1,
          { first: first.reason ?? 'ok', next: next.reason ?? 'ok', oneClickSent: count(before, 'oneclick') });
      }

      // ---- P1-2: another extension wraps the submit methods over ours (seen live: FC27 Enhancer).
      {
        await hydrate([5152]);
        const ourSubmit = services.SBC.submitChallenge;
        const ourOneClick = services.SBC.submitOneClickChallenge;
        // Enhancer's shape: capture the current instance method, call through,
        // observe the same response, return it; no flags of ours.
        const wrapLikeEnhancer = inner => function (...args) {
          const response = inner.call(this, ...args);
          response.observe(this, observer => { observer.unobserve(this); });
          return response;
        };
        services.SBC.submitChallenge = wrapLikeEnhancer(ourSubmit);
        services.SBC.submitOneClickChallenge = wrapLikeEnhancer(ourOneClick);
        const before = requests.length;
        let squad = null;
        let points = null;
        try {
          squad = await settle(api.submitSbcChallenge(challenge));
          points = await api.submitPointsBatch(makePointsChallenge(85), pointsSet, [5153]);
        } finally {
          services.SBC.submitChallenge = ourSubmit;
          services.SBC.submitOneClickChallenge = ourOneClick;
        }
        check('P1-2 a foreign wrapper over our submit hooks does not make the guard refuse its own submission',
          squad.value?.success === true && points?.ok === true
            && count(before, 'submit') === 1 && count(before, 'oneclick') === 1,
          { squad: squad.value?.success ?? squad.error?.message, squadError: squad.value?.error ?? null,
            points: points?.ok ? 'ok' : points?.reason, submits: count(before, 'submit'),
            oneClickSent: count(before, 'oneclick') });

        // The re-entry pass-through must not open the lock: with the wrapper on
        // top, an overlapping native Submit is still refused.
        await hydrate([5154]);
        services.SBC.submitChallenge = wrapLikeEnhancer(ourSubmit);
        knobs.latencyMs = 60;
        const beforeOverlap = requests.length;
        const setEntity = services.SBC.repository.sets._collection[21];
        let ours = null;
        let native = null;
        try {
          [ours, native] = await Promise.all([
            settle(api.submitSbcChallenge(challenge)),
            (async () => { await wait(5); return settle(observe(services.SBC.submitChallenge(challenge, setEntity, true, false, true, true))); })(),
          ]);
        } finally {
          knobs.latencyMs = 5;
          services.SBC.submitChallenge = ourSubmit;
        }
        check('P1-2 with a foreign wrapper over our hooks, an overlapping native Submit is still refused',
          count(beforeOverlap, 'submit') === 1 && ours.value?.success === true && native.value?.success !== true
            && String(native.value?.error?.code ?? native.value?.error ?? '') === 'EA_SUBMIT_IN_FLIGHT',
          { ours: ours.value?.success ?? ours.error?.message, native: native.value?.success ?? native.error?.message,
            nativeError: native.value?.error ?? null, submits: count(beforeOverlap, 'submit') });
      }

      // ---- P1-3: a partial move is counted as partial.
      {
        const originalMove = services.Item.move;
        services.Item.move = items => {
          const observable = new EAObservable();
          setTimeout(() => observable.notify({ success: true, status: 200,
            data: { itemIds: [items[0].id] } }), 5);
          return observable;
        };
        const moved = await settle(api.moveItemsToClub([
          { id: 6001, pile: ItemPile.STORAGE }, { id: 6002, pile: ItemPile.STORAGE },
        ]));
        services.Item.move = originalMove;
        check('P1-3 a move that EA confirms for one of two cards counts one', moved.value === 1,
          { moved: moved.value ?? null, error: moved.error?.message ?? null });
        services.Item.move = () => {
          const observable = new EAObservable();
          setTimeout(() => observable.notify({ success: true, status: 200, data: {} }), 5);
          return observable;
        };
        const unconfirmed = await settle(api.moveItemsToClub([{ id: 6001, pile: ItemPile.STORAGE }]));
        services.Item.move = originalMove;
        check('P1-3 a move success without confirmed item IDs is not counted as moved',
          unconfirmed.error?.code === 'EA_ITEM_MOVE_UNCONFIRMED', { value: unconfirmed.value ?? null, code: unconfirmed.error?.code ?? null });
      }

      // ---- P1-3: an unknown concept-buy outcome makes the club uncertain.
      {
        await read('club', { force: true });
        const originalBid = services.Item.bid;
        services.Item.bid = () => new EAObservable(); // never answers
        const item = { id: 9100, definitionId: 1234,
          _auction: { buyNowPrice: 1000, tradeId: 555, tradeState: 'active' } };
        const permit = { id: 'permit-1', maximum: 1000, amount: 1000, definitionId: 1234 };
        const bought = await settle(api.buyTransferMarketItem(item, {
          guard: () => true, context: api.getPriceActionContext(), permit, deadline: Date.now() + 300,
        }));
        services.Item.bid = originalBid;
        server.club.set(9100, makePlayer(9100, ItemPile.CLUB)); // it did go through
        const before = requests.length;
        const after = ids(await read('club'));
        check('P1-3 after an unknown concept-buy outcome the next club read is fresh',
          bought.value?.uncertain === true && after.includes(9100) && clubPages(before) >= 1,
          { uncertain: bought.value?.uncertain ?? null, error: bought.error?.message ?? null,
            has9100: after.includes(9100), pages: clubPages(before) });
      }

      // ---- P1-3: a set reward claim invalidates our unassigned snapshot.
      {
        await read('unassigned', { force: true });
        server.unassigned.set(7100, makePlayer(7100, ItemPile.PURCHASED));
        const completed = { status: 'COMPLETED', isCompleted: () => true };
        const rewardSet = {
          id: 21, timesCompleted: 1, challengesCompletedCount: 1, isRepeatable: false,
          repeatabilityMode: SBCRepeatabilityMode.NON_REPEATABLE,
          challengesComplete: () => true, isComplete: () => true, getChallenges: () => [completed],
        };
        const previous = services.SBC.repository.sets._collection[21];
        services.SBC.repository.sets._collection[21] = rewardSet;
        await settle(api.handleSetSolveCompletionState({ setId: 21, setEntity: rewardSet }));
        services.SBC.repository.sets._collection[21] = previous;
        const after = ids(await read('unassigned'));
        check('P1-3 after a set reward the next unassigned read includes the reward item',
          after.includes(7100), { after });
      }

      return { checks };
    };
    await page.addScriptTag({ content: `(${probe})().then(
      result => { window.inventoryP1Result = { result }; },
      error => { window.inventoryP1Result = { error: error.stack || String(error) }; }
    );` });
    const resultHandle = await page.waitForFunction(() => window.inventoryP1Result || false, null, { timeout: 180000 })
      .catch(error => { throw new Error(`${error.message}\n${pageErrors.join('\n')}`); });
    const { error, result } = await resultHandle.jsonValue();
    if (error) throw new Error(error);
    const { checks } = result;
    const failed = checks.filter(entry => !entry.ok);
    console.log(JSON.stringify({ bridgeRoot, checks, ...(failed.length && { pageErrors }) }, null, 2));
    console.log(`${checks.length - failed.length}/${checks.length} checks passed`);
    assert.equal(failed.length, 0, failed.map(entry => entry.name).join('\n'));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
