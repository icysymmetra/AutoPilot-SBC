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
  'classifySbcOutcome', 'loadChallenge', 'searchPointsCandidates',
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
        // False on builds without the run write guard.
        setWriteContext(context) {
          try { sbcWriteContext = context; return true; } catch { return false; }
        },
        // Null on builds without the save gate.
        gateSubmissionSave(response, record) {
          try { return gateSubmissionSave(response, record); } catch { return null; }
        },
        refreshAfterConceptBuy(challenge) {
          return refreshCurrentChallengeAfterConceptBuy(challenge);
        },
        // Null on builds without run identity pinning.
        holdRunIdentity(key) {
          try { return holdRunIdentity(key); } catch { return null; }
        },
        // False on builds without the stale-Remove guard.
        installRemoveGuard() {
          try { return hookSlotActionRemoveGuard(); } catch { return false; }
        },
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
        // Points eligibility searches (POST /club with sbcChallengeId):
        // { club: [ids], storage: [ids], clamp: max items per reply, ignoreStart }
        eligible: null,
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
        if (knobs.eligible && requestPath.endsWith('/club') && body?.sbcChallengeId != null) {
          const { clamp = null, ignoreStart = false } = knobs.eligible;
          const list = knobs.eligible[body.pileSearchType] ?? [];
          const start = ignoreStart ? 0 : Number(body.start ?? 0);
          const take = Math.min(Number(body.count ?? 0), clamp ?? Infinity);
          const itemData = list.slice(start, start + take).map(id => ({
            ...makePlayer(id, body.pileSearchType === 'storage' ? ItemPile.STORAGE : ItemPile.CLUB),
            sbsScore: 10,
          }));
          knobs.eligible.log.push({ pile: body.pileSearchType, start: Number(body.start ?? 0), count: body.count, returned: itemData.length });
          setTimeout(() => response.notify({ success: true, status: 200, response: { itemData }, maxAge: 0 }), knobs.latencyMs);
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

      // ======== Phase 2 (speed). ========

      // ---- Review round 3, finding 1: EA's native submit saves, then submits from
      // the save's callback. A session change while that save is in flight must
      // stop the follow-up submit.
      {
        await hydrate([5171]);
        const before = requests.length;
        knobs.holdSave = true;
        const ours = settle(api.submitSbcChallenge(challenge));
        await waitUntil(() => knobs.heldSave.length > 0);
        knobs.holdSave = false;
        const savesBeforeSwitch = count(before, 'save');
        sessionId = 'session-during-native-save';
        for (const release of knobs.heldSave.splice(0)) release();
        const result = await ours;
        await wait(50);
        check('P2 a session change during EA\'s own save stops its follow-up submit',
          savesBeforeSwitch === 1 && count(before, 'submit') === 0 && result.value?.success !== true,
          { savesBeforeSwitch, submits: count(before, 'submit'), ours: result.value?.success ?? result.error?.message,
            error: result.value?.error ?? null });
      }

      // ---- Review round 4, finding 1: EA's save answers after our deadline
      // (the bridge has already returned "unresolved"); its follow-up submit
      // must still be refused once the session changed.
      {
        await hydrate([5172]);
        const before = requests.length;
        knobs.holdSave = true;
        const ours = settle(api.submitSbcChallenge(challenge));
        await waitUntil(() => knobs.heldSave.length > 0);
        knobs.holdSave = false;
        sessionId = 'session-after-deadline';
        const result = await ours; // resolves at the shortened 1.5 s deadline
        const releasedLate = knobs.heldSave.length > 0;
        for (const release of knobs.heldSave.splice(0)) release();
        await wait(100);
        check('P2 a native save answered after the deadline cannot trigger a submit under a changed session',
          releasedLate && result.value?.unresolved === true && count(before, 'submit') === 0,
          { releasedLate, unresolved: result.value?.unresolved ?? null, submits: count(before, 'submit') });
      }

      // ---- Review round 5, finding 1: an unresolved submission keeps its
      // context check while other attempts come and go.
      {
        const submitsFor = (from, id) => requests.slice(from)
          .filter(entry => entry.kind === 'submit' && entry.requestPath.endsWith(`/challenge/${id}`)).length;
        const holdUnresolved = async (ids) => {
          await hydrate(ids);
          knobs.holdSave = true;
          const pending = settle(api.submitSbcChallenge(challenge));
          await waitUntil(() => knobs.heldSave.length > 0);
          knobs.holdSave = false;
          const result = await pending; // our 1.5 s deadline passes; EA's save is still held
          return result.value?.unresolved === true;
        };

        // (a) A different challenge is submitted under the new session while
        // challenge 42 is unresolved, then 42's save answers.
        {
          const before = requests.length;
          const unresolved = await holdUnresolved([5173]);
          sessionId = 'session-round5-a';
          const other = {
            id: 43, setId: 21, timesCompleted: 0, status: 'IN_PROGRESS', onSave: new EAObservable(),
            onDataChange: new EAObservable(), canSubmit: () => true,
            isInProgress: () => true, hasNotStarted: () => false,
          };
          other.squad = (await observe(dao.loadChallenge(other.id, true))).data.squad;
          const second = await settle(api.submitSbcChallenge(other));
          const releasedLate = knobs.heldSave.length > 0;
          for (const release of knobs.heldSave.splice(0)) release();
          await wait(150);
          check('P2 an unresolved submission stays fenced after another challenge is submitted',
            unresolved && releasedLate && submitsFor(before, 42) === 0 && submitsFor(before, 43) === 1,
            { unresolved, releasedLate, submits42: submitsFor(before, 42), submits43: submitsFor(before, 43),
              second: second.value?.success ?? second.value?.validation?.code ?? second.error?.message ?? null });
        }

        // (b) A retry of the same challenge is refused while 42 is unresolved;
        // the refusal must not lift 42's own check.
        {
          const before = requests.length;
          const unresolved = await holdUnresolved([5174]);
          sessionId = 'session-round5-b';
          const retry = await settle(api.submitSbcChallenge(challenge));
          const releasedLate = knobs.heldSave.length > 0;
          for (const release of knobs.heldSave.splice(0)) release();
          await wait(150);
          check('P2 a refused retry leaves the unresolved submission fenced',
            unresolved && releasedLate && retry.value?.success !== true && submitsFor(before, 42) === 0,
            { unresolved, releasedLate, retry: retry.value?.validation?.code ?? retry.value?.error ?? retry.error?.message ?? null,
              submits42: submitsFor(before, 42) });
        }
      }

      // ---- Review round 6, finding 1: persona A's unresolved submit stays
      // fenced, but persona B's fresh save and submit of the same challenge go
      // through.
      {
        const submits42 = from => requests.slice(from)
          .filter(entry => entry.kind === 'submit' && entry.requestPath.endsWith('/challenge/42')).length;
        const originalGetUser = services.User.getUser;
        const personaA = { id: 7001 };
        const personaB = { id: 7002 };
        let persona = personaA;
        services.User.getUser = () => ({ id: 9001, getSelectedPersona: () => persona });
        try {
          await hydrate([5175]);
          const before = requests.length;
          knobs.holdSave = true;
          const first = settle(api.submitSbcChallenge(challenge));
          await waitUntil(() => knobs.heldSave.length > 0);
          knobs.holdSave = false;
          const unresolved = (await first).value?.unresolved === true;
          persona = personaB;
          sessionId = 'session-round6-persona-b';
          const savesBefore = count(before, 'save');
          const save = await settle(observe(services.SBC.saveChallenge(challenge)));
          const freshSaves = count(before, 'save') - savesBefore;
          const fresh = await settle(api.submitSbcChallenge(challenge));
          const submitsByB = submits42(before);
          const releasedLate = knobs.heldSave.length > 0;
          for (const release of knobs.heldSave.splice(0)) release();
          await wait(150);
          check('P2 another persona can save and submit a challenge while an older persona\'s submit is unresolved',
            unresolved && releasedLate && save.value?.success === true && freshSaves === 1
              && fresh.value?.success === true && submitsByB === 1 && submits42(before) === 1,
            { unresolved, releasedLate, save: save.value?.success ?? save.value?.error ?? save.error?.message ?? null, freshSaves,
              fresh: fresh.value?.success ?? fresh.value?.validation?.code ?? fresh.value?.error ?? fresh.error?.message ?? null,
              submitsByB, submitsTotal: submits42(before) });
        } finally {
          services.User.getUser = originalGetUser;
        }
      }

      // ---- Review round 6, finding 2: a slot panel left on a card that a
      // reload replaced must not save on Remove; a current card still removes.
      {
        const guardInstalled = api.installRemoveGuard();
        await hydrate([5108]);
        const panelSquad = challenge.squad;
        const staleItem = panelSquad.getPlayers()[0].item;
        saved = [{ index: 0, itemData: { id: 5109 } }];
        const copied = await settle(api.loadChallenge(challenge, true, { force: true }));
        const sameObject = challenge.squad === panelSquad;
        const nowId = Number(challenge.squad.getPlayers()[0].item?.id);
        const makePanel = (item, slot = 0) => Object.assign(Object.create(UTSlotActionPanelViewController.prototype),
          { challenge, squad: panelSquad, item, slot });
        let before = requests.length;
        let threw = null;
        try { makePanel(staleItem).removeItemFromSquad(); } catch (error) { threw = error.message; }
        await wait(150);
        const staleSaves = count(before, 'save');
        check('P2 a slot panel Remove for a card no longer in the squad sends no save',
          copied.value?.success === true && sameObject && nowId === 5109 && staleSaves === 0,
          { guardInstalled, adopted: copied.value?.success ?? null, sameObject, nowId, staleSaves, threw });
        before = requests.length;
        threw = null;
        try { makePanel(challenge.squad.getPlayers()[0].item).removeItemFromSquad(); } catch (error) { threw = error.message; }
        await wait(150);
        const left = Number(challenge.squad.getPlayers()[0].item?.id);
        check('P2 a slot panel Remove for a card in the squad still removes and saves',
          count(before, 'save') === 1 && !(left > 0),
          { saves: count(before, 'save'), left, threw });

        // EA's own handlers can empty the slot before the panel's Remove runs
        // (a discard or move notification). That Remove is left to EA.
        await hydrate([5110]);
        const emptiedSquad = challenge.squad;
        const emptiedItem = emptiedSquad.getPlayers()[0].item;
        emptiedSquad.removeItemFromSlot(0);
        before = requests.length;
        threw = null;
        try {
          Object.assign(Object.create(UTSlotActionPanelViewController.prototype),
            { challenge, squad: emptiedSquad, item: emptiedItem, slot: 0 }).removeItemFromSquad();
        } catch (error) { threw = error.message; }
        await wait(150);
        check('P2 a slot panel Remove whose slot was already emptied is left to EA',
          count(before, 'save') === 1, { saves: count(before, 'save'), threw });

        // EA's own reload swapped the challenge's squad object under the panel.
        await hydrate([5113]);
        const panelOld = challenge.squad;
        const oldItem = panelOld.getPlayers()[0].item;
        await hydrate([5114]); // challenge.squad is now another object
        before = requests.length;
        threw = null;
        try {
          Object.assign(Object.create(UTSlotActionPanelViewController.prototype),
            { challenge, squad: panelOld, item: oldItem, slot: 0 }).removeItemFromSquad();
        } catch (error) { threw = error.message; }
        await wait(150);
        const liveSlot0 = Number(challenge.squad.getPlayers()[0].item?.id);
        check('P2 a slot panel left on a squad EA replaced removes and saves nothing',
          count(before, 'save') === 0 && liveSlot0 === 5114, { saves: count(before, 'save'), liveSlot0, threw });

        // A concept card (no item id) replaced the panel's card in its slot.
        await hydrate([5115]);
        const conceptSquad = challenge.squad;
        const replacedItem = conceptSquad.getPlayers()[0].item;
        const concept = Object.create(Object.getPrototypeOf(replacedItem));
        Object.assign(concept, replacedItem, { id: 0, definitionId: 777001, concept: true });
        const slot0 = conceptSquad.getSlot(0);
        const originalItem = slot0.item;
        try { slot0.item = concept; } catch {}
        before = requests.length;
        threw = null;
        try {
          Object.assign(Object.create(UTSlotActionPanelViewController.prototype),
            { challenge, squad: conceptSquad, item: replacedItem, slot: 0 }).removeItemFromSquad();
        } catch (error) { threw = error.message; }
        await wait(150);
        const placed = slot0.item === concept;
        try { slot0.item = originalItem; } catch {}
        check('P2 a slot panel whose card a concept replaced saves nothing',
          placed && count(before, 'save') === 0, { placed, saves: count(before, 'save'), threw });
      }

      // ---- Neon review, finding 1: the context check runs in the same
      // callback that would dispatch EA's submit, with no task in between.
      {
        const source = new EAObservable();
        let current = true;
        const flips = [];
        // Observers run in registration order; this one queues a context
        // change on the next task, which is where a relay would deliver.
        source.observe({}, () => { setTimeout(() => { current = false; flips.push('flipped'); }, 0); });
        const gated = api.gateSubmissionSave(source, { isCurrent: () => current });
        const calls = [];
        gated?.observe?.({}, (observer, result) => calls.push({ currentAtCall: current, success: result?.success === true }));
        source.notify({ success: true, status: 200 });
        await wait(30);
        check('P2 the submission save gate checks the context in the callback that submits',
          Boolean(gated) && calls.length === 1 && calls.every(call => !call.success || call.currentAtCall),
          { gate: Boolean(gated), calls, flips });
      }

      // ---- Sol round 7, finding 1: the refresh after a concept purchase never
      // swaps the squad object when the reload refuses a layout change.
      {
        await hydrate([5116]);
        const held = challenge.squad;
        const original = held.getFormation;
        held.getFormation = () => 'f-other-after-buy';
        saved = [{ index: 0, itemData: { id: 5117 } }];
        let threw = null;
        try { await api.refreshAfterConceptBuy(challenge); } catch (error) { threw = error.message; }
        held.getFormation = original;
        const keptId = Number(held.getPlayers()[0].item?.id);
        check('P2 the post-purchase refresh keeps the open squad when the layout changed',
          challenge.squad === held && keptId === 5116, { kept: challenge.squad === held, keptId, threw });
        // Same layout: the cards are copied into the same object.
        saved = [{ index: 0, itemData: { id: 5118 } }];
        await api.refreshAfterConceptBuy(challenge);
        check('P2 the post-purchase refresh copies a same-layout reload into the open squad',
          challenge.squad === held && Number(held.getPlayers()[0].item?.id) === 5118,
          { kept: challenge.squad === held, nowId: Number(held.getPlayers()[0].item?.id) });
      }

      // ---- Neon re-check: the gate keeps EAObservable's contract.
      {
        const source = new EAObservable();
        let current = false;
        const gated = api.gateSubmissionSave(source, { isCurrent: () => current });
        const seen = [];
        const owner = {};
        const callback = (observer, result) => seen.push(['first', result?.success === true]);
        const chained = gated?.observe?.(owner, callback);
        chained?.observe?.({}, (observer, result) => seen.push(['chained', result?.success === true]));
        gated?.observe?.(owner, callback); // the same (owner, callback) again
        source.notify({ success: true });
        await wait(20);
        const firstCalls = seen.filter(([name]) => name === 'first').length;
        const chainedSuccess = seen.some(([name, ok]) => name === 'chained' && ok);
        const cleared = new EAObservable();
        const clearedGate = api.gateSubmissionSave(cleared, { isCurrent: () => true });
        let afterClear = 0;
        clearedGate?.observe?.({}, () => { afterClear += 1; });
        clearedGate?.clearObservers?.();
        cleared.notify({ success: true });
        await wait(20);
        check('P2 the save gate gates chained observers, keeps de-duplication and clears through to EA',
          Boolean(gated) && chained === gated && firstCalls === 1 && !chainedSuccess && afterClear === 0,
          { chainedIsGate: chained === gated, firstCalls, chainedSuccess, afterClear, seen });
      }

      // ---- Neon re-check: a submit the user starts in EA is not continued
      // under another persona, but survives a same-persona session change.
      {
        const submits42 = from => requests.slice(from)
          .filter(entry => entry.kind === 'submit' && entry.requestPath.endsWith('/challenge/42')).length;
        const originalGetUser = services.User.getUser;
        let persona = { id: 7101 };
        services.User.getUser = () => ({ id: 9001, getSelectedPersona: () => persona });
        try {
          const nativeSubmit = async (cardId, change) => {
            await hydrate([cardId]);
            const before = requests.length;
            knobs.holdSave = true;
            const native = observe(services.SBC.submitChallenge(challenge, services.SBC.repository.sets._collection[21], true, false, true, true));
            await waitUntil(() => knobs.heldSave.length > 0);
            knobs.holdSave = false;
            change();
            for (const release of knobs.heldSave.splice(0)) release();
            const result = await native;
            await wait(100);
            return { submits: submits42(before), success: result?.success ?? null };
          };
          const otherPersona = await nativeSubmit(5177, () => { persona = { id: 7102 }; sessionId = 'session-native-persona'; });
          const sameIdentity = await nativeSubmit(5179, () => { sessionId = 'session-native-rotated'; });
          check('P2 a native submit is not continued under another persona',
            otherPersona.submits === 0, otherPersona);
          check('P2 a native submit survives a same-persona session change',
            sameIdentity.submits === 1, sameIdentity);
        } finally {
          services.User.getUser = originalGetUser;
        }
      }

      // ---- Neon re-check: a wrapper that defers the native call keeps our check.
      {
        const submits42 = from => requests.slice(from)
          .filter(entry => entry.kind === 'submit' && entry.requestPath.endsWith('/challenge/42')).length;
        const service = services.SBC;
        const inner = service.submitChallenge;
        service.submitChallenge = function (...args) {
          const relay = new EAObservable();
          Promise.resolve().then(() => {
            inner.apply(this, args).observe(relay, (observer, result) => {
              observer.unobserve(relay);
              relay.notify(result);
            });
          });
          return relay;
        };
        try {
          await hydrate([5178]);
          const before = requests.length;
          knobs.holdSave = true;
          const ours = settle(api.submitSbcChallenge(challenge));
          await waitUntil(() => knobs.heldSave.length > 0);
          knobs.holdSave = false;
          sessionId = 'session-deferred-wrapper';
          for (const release of knobs.heldSave.splice(0)) release();
          const result = await ours;
          await wait(100);
          check('P2 a wrapper that defers the native submit keeps our session check',
            submits42(before) === 0 && result.value?.success !== true,
            { submits: submits42(before), result: result.value?.validation?.code ?? result.value?.error ?? result.error?.message ?? null });
        } finally {
          service.submitChallenge = inner;
        }
      }

      // ---- Neon re-check: a set-solve or sequence run pinned to persona A
      // writes nothing once persona B is selected (squad apply, submit, Points).
      {
        const originalGetUser = services.User.getUser;
        let persona = { id: 7201 };
        services.User.getUser = () => ({ id: 9001, getSelectedPersona: () => persona });
        let release = null;
        try {
          await hydrate([5004]);
          release = api.holdRunIdentity(api.getPriceActionContext().key);
          persona = { id: 7202 };
          const before = requests.length;
          const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
            playerById: lookupFor([5003]), preserveExistingValid: false, preHydratedChallenge: true, exactIds: true,
          }));
          const submitted = await settle(api.submitSbcChallenge(challenge));
          const points = await settle(api.submitPointsBatch(makePointsChallenge(78), pointsSet, [6004]));
          const writes = requests.slice(before).filter(entry => ['save', 'submit', 'oneclick'].includes(entry.kind)
            || /\/item$/.test(entry.requestPath)).length;
          check('P2 a run pinned to one persona writes nothing after a persona switch',
            Boolean(release) && writes === 0 && Boolean(applied.error) && submitted.value?.success !== true && points.value?.ok !== true,
            { pinned: Boolean(release), writes, apply: applied.error?.message ?? null,
              submit: submitted.value?.validation?.code ?? submitted.value?.error ?? null, points: points.value?.reason ?? points.error?.message ?? null });
        } finally {
          try { release?.(); } catch {}
          services.User.getUser = originalGetUser;
        }
      }

      // ---- Neon review, finding 2: a context refusal is reported as a refusal
      // with its message, not as a raw EA failure.
      {
        await hydrate([5176]);
        knobs.holdSave = true;
        const ours = settle(api.submitSbcChallenge(challenge));
        await waitUntil(() => knobs.heldSave.length > 0);
        knobs.holdSave = false;
        sessionId = 'session-neon-refusal';
        for (const release of knobs.heldSave.splice(0)) release();
        const result = await ours;
        await wait(50);
        check('P2 a submit stopped by a context change is reported as a refusal with a message',
          result.value?.success !== true && result.value?.refused === true
            && result.value?.validation?.code === 'EA_SUBMIT_CONTEXT_CHANGED' && Boolean(result.value?.validation?.message),
          { refused: result.value?.refused ?? null, code: result.value?.validation?.code ?? result.value?.error ?? null,
            message: result.value?.validation?.message ?? null, kind: result.value?.outcome?.kind ?? null });
      }

      // ---- Neon review, finding 3: a copy that fails puts the open squad back.
      {
        await hydrate([5111]);
        const held = challenge.squad;
        const originalSetPlayers = held.setPlayers;
        let calls = 0;
        held.setPlayers = function (...args) {
          calls += 1;
          if (calls === 1) throw new Error('copy failed');
          return originalSetPlayers.apply(this, args);
        };
        saved = [{ index: 0, itemData: { id: 5112 } }];
        const reloaded = await settle(api.loadChallenge(challenge, true, { force: true }));
        held.setPlayers = originalSetPlayers;
        const nowId = Number(held.getPlayers()[0].item?.id);
        check('P2 a failed squad copy restores the open squad',
          reloaded.value?.success === false && reloaded.value?.error?.code === 'EA_CHALLENGE_ADOPT_FAILED'
            && challenge.squad === held && nowId === 5111,
          { success: reloaded.value?.success ?? null, code: reloaded.value?.error?.code ?? null, nowId, calls });
      }

      // ---- Neon review, finding 4: hybrid without a fresh hydrate re-reads
      // even when it replaces every card.
      {
        await hydrate([5004]);
        api.setApplyMode('experimental-hybrid');
        knobs.reloadFail = true;
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: false,
        }));
        knobs.reloadFail = false;
        const writes = count(before, 'save') + requests.slice(before).filter(entry => /\/item$/.test(entry.requestPath)).length;
        check('P2 a hybrid apply without a fresh hydrate writes nothing when its reload fails',
          applied.error?.code === 'EA_CHALLENGE_RELOAD_FAILED' && writes === 0,
          { code: applied.error?.code ?? null, writes, reloads: count(before, 'reload') });
        api.setApplyMode('default');
      }

      // ---- Review round 4, finding 3: hybrid single solve re-reads before it
      // preserves existing cards, and writes nothing if that fails.
      {
        await hydrate([5004]);
        api.setApplyMode('experimental-hybrid');
        knobs.reloadFail = true;
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: true,
        }));
        knobs.reloadFail = false;
        const writes = count(before, 'save') + requests.slice(before).filter(entry => /\/item$/.test(entry.requestPath)).length;
        check('P2 a hybrid single-solve apply whose reload fails writes nothing',
          applied.error?.code === 'EA_CHALLENGE_RELOAD_FAILED' && writes === 0,
          { code: applied.error?.code ?? null, message: applied.error?.message ?? null, writes, reloads: count(before, 'reload') });
        api.setApplyMode('default');
      }

      // ---- Review round 3, finding 3: a single-solve default apply whose own
      // reload fails stops before any move or save.
      {
        await hydrate([5004]);
        api.setApplyMode('default');
        knobs.reloadFail = true;
        const before = requests.length;
        const applied = await settle(api.applySolutionWithSelectedMode(challenge, [5003], {
          playerById: lookupFor([5003]), preserveExistingValid: true,
        }));
        knobs.reloadFail = false;
        const writes = count(before, 'save') + requests.slice(before).filter(entry => /\/item$/.test(entry.requestPath)).length;
        check('P2 a single-solve apply whose reload fails writes nothing',
          applied.error?.code === 'EA_CHALLENGE_RELOAD_FAILED' && writes === 0,
          { code: applied.error?.code ?? null, message: applied.error?.message ?? null, writes,
            reloads: count(before, 'reload') });
      }

      // ---- P2-S1: a challenge reload is one request and installs the squad as EA's service does.
      {
        saved = [{ index: 0, itemData: { id: 5004 } }];
        const oldSquad = challenge.squad;
        const fresh = {
          id: 42, setId: 21, status: 'NOT_STARTED', squad: oldSquad, onDataChange: new EAObservable(),
          isInProgress: () => false, hasNotStarted() { return this.status === 'NOT_STARTED'; },
        };
        const notified = [];
        fresh.onDataChange.observe(fresh, (_, payload) => notified.push(payload?.squad ?? null));
        const before = requests.length;
        const loaded = await settle(api.loadChallenge(fresh, true, { force: true, inProgress: true }));
        await waitUntil(() => notified.length > 0, 500); // EA may notify on a later tick
        const sbcCalls = requests.slice(before).filter(entry => /\/sbs\//.test(entry.requestPath)).length;
        const placed = fresh.squad?.getPlayers?.().map(slot => slot.item?.id).filter(id => id > 0) ?? [];
        // The open overview controller keeps its own reference to the squad
        // and saves challenge.squad, so the object must stay the same one
        // (EA's UTSBCChallengeEntity.update keeps it too).
        check('P2-S1 a challenge reload sends one request, updates the bound squad in place, starts the challenge and notifies',
          loaded.value?.success === true && sbcCalls === 1 && Boolean(oldSquad) && fresh.squad === oldSquad && placed.includes(5004)
            && fresh.status === SBCChallengeStatus.IN_PROGRESS && notified.length === 1 && notified[0] === fresh.squad,
          { sbcCalls, sameObject: fresh.squad === oldSquad, placed, status: fresh.status, notified: notified.length,
            error: loaded.error?.message ?? null });
        {
          const bare = {
            id: 42, setId: 21, status: 'IN_PROGRESS', squad: null, onDataChange: new EAObservable(),
            isInProgress: () => true, hasNotStarted: () => false,
          };
          const got = await settle(api.loadChallenge(bare, true, { force: true }));
          const ids = bare.squad?.getPlayers?.().map(slot => slot.item?.id).filter(id => id > 0) ?? [];
          check('P2-S1 a reload with no squad on the entity installs the loaded squad',
            got.value?.success === true && bare.squad === got.value?.data?.squad && ids.includes(5004),
            { installed: bare.squad === got.value?.data?.squad, ids });

          // Same cards, but EA's answer has another formation: the copy can't carry
          // the layout over, so EA's object is installed instead.
          const other = {
            id: 42, setId: 21, status: 'IN_PROGRESS', squad: got.value?.data?.squad ?? null, onDataChange: new EAObservable(),
            isInProgress: () => true, hasNotStarted: () => false,
          };
          const held = other.squad;
          const originalFormation = held?.getFormation;
          if (held) held.getFormation = () => 'f-other';
          const relaid = await settle(api.loadChallenge(other, true, { force: true }));
          if (held) held.getFormation = originalFormation;
          // Open native panels hold the squad object, so it is never swapped
          // under them: the reload reports the change and returns EA's squad.
          check('P2-S1 a reload whose layout differs keeps the held squad and reports the change',
            relaid.value?.success === false && Boolean(held) && other.squad === held
              && relaid.value?.error?.code === 'EA_CHALLENGE_LAYOUT_CHANGED' && Boolean(relaid.value?.data?.squad?.getPlayers),
            { kept: other.squad === held, success: relaid.value?.success ?? null, code: relaid.value?.error?.code ?? null });

          // EA's formation is a DTO: a different formation must not look equal
          // just because both stringify to "[object Object]".
          const dtoChallenge = {
            id: 42, setId: 21, status: 'IN_PROGRESS', squad: got.value?.data?.squad ?? null, onDataChange: new EAObservable(),
            isInProgress: () => true, hasNotStarted: () => false,
          };
          // Both squads answer with a formation DTO (f442 held, f433 loaded);
          // both stringify to "[object Object]".
          const dtoHeld = dtoChallenge.squad;
          const formationDto = (id, name) => Object.assign(Object.create(UTSquadFormationDTO.prototype), { id, name });
          const squadProto = Object.getPrototypeOf(dtoHeld ?? {});
          const ownFormation = Object.prototype.hasOwnProperty.call(squadProto, 'getFormation');
          const protoFormation = squadProto.getFormation;
          squadProto.getFormation = function () { return this === dtoHeld ? formationDto(1, 'f442') : formationDto(4, 'f433'); };
          const dtoRelaid = await settle(api.loadChallenge(dtoChallenge, true, { force: true }));
          if (ownFormation) squadProto.getFormation = protoFormation; else delete squadProto.getFormation;
          check('P2-S1 a formation DTO with another id counts as a different layout',
            dtoRelaid.value?.success === false && dtoRelaid.value?.error?.code === 'EA_CHALLENGE_LAYOUT_CHANGED'
              && Boolean(dtoHeld) && dtoChallenge.squad === dtoHeld
              && String(formationDto(1, 'a')) === String(formationDto(4, 'b')),
            { kept: dtoChallenge.squad === dtoHeld, code: dtoRelaid.value?.error?.code ?? null });
        }

        // A failed reload leaves the entity alone and sends no second request.
        knobs.reloadFail = true;
        const kept = fresh.squad;
        const failBefore = requests.length;
        const failed = await settle(api.loadChallenge(fresh, true, { force: true }));
        knobs.reloadFail = false;
        const failCalls = requests.slice(failBefore).filter(entry => /\/sbs\//.test(entry.requestPath)).length;
        check('P2-S1 a failed reload reports failure, keeps the squad and sends one request',
          failed.value?.success !== true && fresh.squad === kept && failCalls === 1,
          { success: failed.value?.success ?? null, kept: fresh.squad === kept, failCalls });

        // With SBC disabled, EA's service answers without a request; so do we.
        const key = UTServerSettingsRepository.KEY.SBC_ENABLED;
        services.Configuration.setFeatureEnabled(key, false);
        const offBefore = requests.length;
        const off = await settle(api.loadChallenge(fresh, true, { force: true }));
        services.Configuration.setFeatureEnabled(key, true);
        check('P2-S1 with SBC disabled a reload sends nothing and reports SERVICE_IS_DISABLED',
          off.value?.success === false && requests.length === offBefore
            && String(off.value?.error?.code ?? '') === String(UtasErrorCode.SERVICE_IS_DISABLED),
          { result: off.value ?? off.error?.message, sent: requests.length - offBefore });
      }

      // ---- P2-S3a: multi-solve applies exact planned IDs, in both apply modes.
      {
        // Two club copies of one player: 5301 is planned for a later squad, 5302 for this one.
        const twin = id => ({ ...makePlayer(id, ItemPile.CLUB), assetId: 209999, resourceId: 209999 });
        server.club.set(5301, twin(5301));
        server.club.set(5302, twin(5302));
        await read('club', { force: true });
        const planLookup = new Map([5301, 5302, 5399].map(id => [String(id), { id, definitionId: 209999, isActiveSquadDef: true }]));
        for (const mode of ['default', 'experimental-hybrid']) {
          api.setApplyMode(mode);
          await hydrate([5004]);
          // 5399 was planned but is gone; its only same-player copies are 5301/5302.
          let before = requests.length;
          const gone = await settle(api.applySolutionWithSelectedMode(challenge, [5399], {
            playerById: planLookup, preserveExistingValid: false, preHydratedChallenge: true, exactIds: true,
          }));
          const writes = count(before, 'save') + requests.slice(before).filter(entry => /\/item$/.test(entry.requestPath)).length;
          check(`P2-S3a (${mode}) a missing planned ID is refused before any move or save, never swapped for a reserved copy`,
            gone.error?.code === 'EA_APPLY_IDS_MISSING' && writes === 0,
            { code: gone.error?.code ?? null, value: gone.value ? ids(gone.value) : null, writes });

          // 5302 is present: it is applied as itself, not as the other copy.
          await hydrate([5004]);
          before = requests.length;
          const present = await settle(api.applySolutionWithSelectedMode(challenge, [5302], {
            playerById: planLookup, preserveExistingValid: false, preHydratedChallenge: true, exactIds: true,
          }));
          const savedIds = saved.map(slot => slot.itemData.id);
          check(`P2-S3a (${mode}) a present planned ID is saved as itself, not as another copy of the player`,
            !present.error && savedIds.includes(5302) && !savedIds.includes(5301) && count(before, 'save') === 1,
            { error: present.error?.message ?? null, savedIds, saves: count(before, 'save') });
        }
        api.setApplyMode('default');
        server.club.delete(5301);
        server.club.delete(5302);
      }

      // ---- P2-S3b: the warm pre-submit refresh keeps the raw club but re-checks the active squad.
      {
        let activeDefIds = [];
        const proto = UTBucketedItemSearchViewModel.prototype;
        const original = proto.requestActiveSquadDefIds;
        proto.requestActiveSquadDefIds = function () {
          const observable = new EAObservable();
          setTimeout(() => observable.notify({ success: true, status: 200, data: { defIds: activeDefIds.slice() } }), 1);
          return observable;
        };
        try {
          await read('club', { force: true });
          const options = { ignoreLoaned: true, preferWarmSnapshot: true, forcePlayersFetch: false };
          const first = await settle(window.eaData.getSolverPayload(options));
          const hadIt = (first.value?.players ?? []).some(player => player.id === 5004);
          // The user puts 5004 into their active squad after generation.
          activeDefIds = [205004];
          api.clearPlayersSnapshotCache({ clearWarmLookup: true, bumpRevision: true, preserveRaw: true });
          const before = requests.length;
          const second = await settle(window.eaData.getSolverPayload(options));
          const stillHasIt = (second.value?.players ?? []).some(player => player.id === 5004);
          check('P2-S3b a warm refresh drops a card moved into the active squad, without re-reading the club',
            hadIt && second.value && !stillHasIt && clubPages(before) === 0,
            { hadIt, stillHasIt, clubPages: clubPages(before), error: second.error?.message ?? first.error?.message ?? null });
        } finally {
          proto.requestActiveSquadDefIds = original;
          api.clearPlayersSnapshotCache({ clearWarmLookup: true, bumpRevision: true });
        }
      }

      // ---- Review round 2, finding 1: a Points batch is refused at dispatch
      // once the plan's context is no longer current.
      {
        const stale = { key: 'another-account', epoch: -1 };
        const guarded = api.setWriteContext(stale);
        const before = requests.length;
        const result = await settle(api.submitPointsBatch(makePointsChallenge(78), pointsSet, [5004]));
        api.setWriteContext(null);
        const sent = count(before, 'oneclick');
        check('P2 a Points batch under a changed account or session is refused before dispatch',
          guarded && sent === 0 && result.value?.ok === false && /changed/i.test(result.value?.reason ?? ''),
          { guarded, sent, ok: result.value?.ok ?? null, reason: result.value?.reason ?? result.error?.message ?? null });
      }

      // ---- P2-S5: Points eligibility paging through EA's DAO. A short page is
      // not the end: EA's DAO marks any reply shorter than requested as complete.
      {
        const range = (from, n) => Array.from({ length: n }, (_, index) => from + index);
        const challenge = { id: 77, hasNotStarted: () => false };
        const proto = UTBucketedItemSearchViewModel.prototype;
        const search = async (eligible, settings, onIncomplete = null) => {
          knobs.eligible = { ...eligible, log: [] };
          const original = proto.requestActiveSquadDefIds;
          proto.requestActiveSquadDefIds = function () {
            const observable = new EAObservable();
            setTimeout(() => observable.notify({ success: true, status: 200, data: { defIds: [] } }), 1);
            return observable;
          };
          try {
            const result = await settle(api.searchPointsCandidates({ challenge, selectionLimit: 30, settings, onIncomplete }));
            return { result, log: knobs.eligible.log };
          } finally {
            knobs.eligible = null;
            proto.requestActiveSquadDefIds = original;
          }
        };
        {
          // The server clamps every reply to 31 of the 61 requested.
          const { result, log } = await search({ storage: range(9100, 100), clamp: 31 }, { onlyStorage: true });
          check('P2-S5 clamped pages still collect every eligible card, then stop on an empty page',
            result.value?.candidates?.size === 100 && result.value.truncated === false &&
              log.map(entry => entry.start).join() === '0,31,62,93,100' && log.every(entry => entry.count === 61),
            { found: result.value?.candidates?.size ?? null, log, error: result.error?.message ?? null });
        }
        {
          const { result, log } = await search({ storage: range(9200, 10), club: range(9300, 70) }, {});
          const byPile = pile => log.filter(entry => entry.pile === pile).map(entry => `${entry.start}:${entry.returned}`).join();
          check('P2-S5 both sources page to an empty reply and keep their own offsets',
            result.value?.candidates?.size === 80 && byPile('storage') === '0:10,10:0' && byPile('club') === '0:61,61:9,70:0',
            { found: result.value?.candidates?.size ?? null, storage: byPile('storage'), club: byPile('club'), error: result.error?.message ?? null });
        }
        {
          // A server that ignores the offset repeats the same page forever.
          const incomplete = [];
          const { result, log } = await search({ storage: range(9400, 12), ignoreStart: true }, { onlyStorage: true },
            reason => incomplete.push(reason));
          check('P2-S5 a repeated page ends the search, reported as incomplete, instead of looping to the scan cap',
            result.value?.candidates?.size === 12 && log.length === 2 &&
              result.value.truncated === true && result.value.truncatedReason === 'stalled' && incomplete.length === 1,
            { found: result.value?.candidates?.size ?? null, requests: log.length, truncated: result.value?.truncated ?? null,
              reason: result.value?.truncatedReason ?? null, error: result.error?.message ?? null });
        }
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
