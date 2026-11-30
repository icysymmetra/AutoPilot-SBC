const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const source = readFileSync('page/ea-data-bridge.js', 'utf8');
function load(names, globals = {}) {
  const context = vm.createContext({ Map, Set, Date, AbortController, setTimeout, clearTimeout,
    crypto: { randomUUID }, ...globals });
  for (const name of names) {
    const start = source.indexOf(`  const ${name} =`);
    assert.ok(start >= 0, `Missing production function ${name}`);
    const next = /\n  const /g; next.lastIndex = start + 1;
    vm.runInContext(source.slice(start, next.exec(source)?.index ?? source.length) + `\nthis.${name}=${name};`, context);
  }
  return context;
}
const constants = { CONCEPT_DISCOVERY_MAX_SEARCHES: 6, CONCEPT_DISCOVERY_BUDGET_MS: 1000,
  CONCEPT_MARKET_MIN_GAP_MS: 0, CONCEPT_ACQUISITION_ATTEMPTS: 6, CONCEPT_ACQUISITION_BUDGET_MS: 1000, CONCEPT_BID_TIMEOUT_MS: 15 };
const observable = payload => ({ observe(owner, callback) { callback({ unobserve() {} }, payload); } });
const listing = (price, id = String(price), definitionId = 27) => ({
  id: 'item-' + id, definitionId, buyNowPrice: price, _auction: { tradeId: 'trade-' + id, secondsRemaining: 1800 },
});
async function buyer(overrides = {}) {
  const row = { id: 'occ-1', ownerId: 'squad:1:44', definitionId: 27, name: 'Test Player', enabled: true, status: 'Ready',
    maxBuyPrice: 500, priceLimitOrigin: 'manual', priceEditRevision: 0 };
  const state = { rows: [row], buying: false, checking: false, reconciling: false,
    cancelToken: { cancelled: false }, receipts: [], allowancePercent: 10, sourceType: 'challenge-squad' };
  const calls = { searches: [], bids: [], moves: [], toasts: [], remembered: [], writes: [] };
  let market = [listing(450), listing(500), listing(550)];
  const saved = new Map();
  const { createConceptPurchaseJournal } = await import(pathToFileURL(resolve('page/concept-purchase-journal.js')));
  const storage = { get: async key => saved.get(key),
    set: async (key, value) => { calls.writes.push(structuredClone(value)); saved.set(key, structuredClone(value)); } };
  const journal = createConceptPurchaseJournal({ storage });
  const persona = { id: 'console-a', isPC: false };
  const services = { User: { getUser: () => ({ id: 'account', getSelectedPersona: () => persona }) }, Item: {
    clearTransferMarketCache() {},
    searchTransferMarket(criteria) {
      calls.searches.push(criteria);
      return observable({ success: true, response: { items: market.filter(item => item.definitionId === criteria.defId[0] &&
        (!criteria.maxBuy || item.buyNowPrice <= criteria.maxBuy)) } });
    },
    bid(item, amount) {
      calls.bids.push({ item, amount });
      const record = [...saved.values()][0]?.receipts.find(r => r.status === 'pending' && r.definitionId === item.definitionId);
      assert.equal(record?.status, 'pending', 'Durable intent must precede the bid');
      assert.equal(record?.permit, true); assert.equal(record?.tradeId, null);
      assert.ok(amount <= record.maximum);
      market = market.filter(row => row !== item);
      return observable({ success: true });
    },
    move(item, pile) { calls.moves.push({ item, pile }); return observable({ success: true }); },
  } };
  const context = load([
    'readNumeric', 'formatCoins', 'getAuctionBuyNowPrice', 'floorConceptBuyPrice', 'normalizeConceptAllowance',
    'getConceptAuctionId', 'getConceptBuyerGroups', 'isConceptMarketFatalError',
    'getPricePlatform', 'readUtasSessionFingerprint', 'getPriceActionContext', 'isPriceActionContextCurrent',
    'isConceptBuyerTokenCurrent', 'stopConceptBuyerOperation', 'waitConceptMarketTurn', 'observeConceptMarketRequest',
    'isPlainObject', 'unwrapObservablePayload', 'resolveItemPileEnum', 'isConceptBuyerTerminalStatus',
    'createConceptDiscoveryPlan', 'discoverConceptGroupPrice', 'applyConceptDiscovery',
    'buildTransferMarketSearchCriteria', 'isConceptAuctionAvailable', 'getConceptAcquisitionCandidate', 'classifyConceptBidResult',
    'searchConceptTransferMarket', 'releaseConceptPurchasePermit', 'buyTransferMarketItem',
    'loadConceptPurchaseRecovery', 'checkConceptBuyerAvailability', 'buyConceptBuyerRows',
    'applyConceptAllowance', 'hydrateConceptBuyerPrices',
  ], {
    ...constants, services, conceptBuyerState: state, priceActionPersona: null, priceActionKey: null, priceActionEpoch: 0,
    priceActionSession: null, markInventoryUncertain() {},
    window: { ItemPile: { CLUB: 7 }, UTSearchCriteriaDTO: class {} },
    callPurchaseReceiptBridge: request => journal.request(request),
    updateConceptBuyerSummary() {}, renderConceptBuyerRows() {}, clearPlayersSnapshotCache() {},
    refreshCurrentChallengeAfterConceptBuy: async () => {}, currentChallenge: {},
    toPlainPlayer: (item, options) => ({ ...item, ...options }),
    rememberRecentConceptPurchaseDefinition: (...args) => calls.remembered.push(args),
    requestPlayerPricesForIds: async () => ({}), readCachedPlayerPrice: () => ({ price: 1000,
      availability: 'available', eligibleUntil: Date.now() + 60000, snapshotGeneration: 'g1' }),
    showToast: toast => calls.toasts.push(toast), ...overrides,
  });
  return { context, row, state, calls, services, persona, saved, storage, journal,
    market(items) { market = items; } };
}

test('buy accepts a cheaper exact-player listing without a prior check', async () => {
  const { context, row, calls } = await buyer();
  await context.buyConceptBuyerRows();
  assert.equal(calls.searches[0].minBuy, 0);
  assert.equal(calls.searches[0].minBid, 0);
  assert.equal(calls.searches[0].maxBuy, 500);
  assert.equal(calls.bids[0].amount, 450);
  assert.equal(calls.moves[0].pile, 7);
  assert.equal(row.status, 'Bought');
});

test('10 percent default, zero allowance and manual caps have separate ownership', async () => {
  const { context, row, state } = await buyer();
  row.priceLimitOrigin = 'unset'; row.maxBuyPrice = null;
  await context.hydrateConceptBuyerPrices();
  assert.equal(row.referencePrice, 1000); assert.equal(row.maxBuyPrice, 1100);
  state.allowancePercent = 0; context.applyConceptAllowance(); assert.equal(row.maxBuyPrice, 1000);
  row.priceLimitOrigin = 'manual'; row.maxBuyPrice = 750;
  state.allowancePercent = 25; context.applyConceptAllowance(); assert.equal(row.maxBuyPrice, 750);
});

test('typed maxima floor to valid ticks and never increase a below-minimum value', () => {
  const c = load(['readNumeric', 'floorConceptBuyPrice']);
  assert.equal(c.floorConceptBuyPrice(525), 500);
  assert.equal(c.floorConceptBuyPrice(1001), 1000);
  assert.equal(c.floorConceptBuyPrice(199), null);
});

test('an empty anchor falls back to unrestricted discovery without buying or increasing the cap', async () => {
  const f = await buyer(); f.market([listing(1300)]);
  f.row.referencePrice = 1000; f.row.maxBuyPrice = 1100;
  await f.context.checkConceptBuyerAvailability();
  assert.deepEqual(f.calls.searches.map(s => s.maxBuy), [1000, 0]);
  assert.equal(f.row.discovery.lowestSeen, 1300); assert.equal(f.row.maxBuyPrice, 1100);
  assert.equal(f.calls.bids.length, 0);
  await f.context.buyConceptBuyerRows();
  assert.equal(f.row.status, 'Needs approval'); assert.equal(f.calls.bids.length, 0);
});

test('Buy with no reference discovers an actual proposal but needs explicit approval', async () => {
  const f = await buyer(); f.row.maxBuyPrice = null; f.row.priceLimitOrigin = 'unset';
  await f.context.buyConceptBuyerRows();
  assert.ok(f.row.suggestedMax > 0); assert.equal(f.row.status, 'Needs approval');
  assert.equal(f.calls.bids.length, 0);
  f.row.maxBuyPrice = f.row.suggestedMax; f.row.priceLimitOrigin = 'approved'; f.row.priceEditRevision++;
  await f.context.buyConceptBuyerRows(); assert.equal(f.row.status, 'Bought');
});

test('quantity discovery uses distinct auctions in one observation, not cheapest times quantity', async () => {
  const f = await buyer(); f.market([listing(1000), listing(1100), listing(1300)]);
  f.state.rows.push({ ...f.row, id: 'occ-2' }, { ...f.row, id: 'occ-3' });
  await f.context.checkConceptBuyerAvailability();
  assert.equal(f.row.discovery.requested, 3); assert.equal(f.row.discovery.unitPrice, 1300);
  assert.equal(f.row.discovery.basketEstimate, 3400);
  for (const row of f.state.rows) row.maxBuyPrice = 1300;
  await f.context.buyConceptBuyerRows();
  assert.deepEqual(f.calls.bids.map(b => b.amount), [1000, 1100, 1300]);
  assert.equal(new Set(f.calls.bids.map(b => b.item._auction.tradeId)).size, 3);
});

test('saturated discovery refines by returned prices and reports only lowest seen', async () => {
  const c = load(['readNumeric', 'floorConceptBuyPrice', 'getAuctionBuyNowPrice', 'createConceptDiscoveryPlan'], constants);
  const plan = c.createConceptDiscoveryPlan({ anchor: 2000, quantity: 1 });
  assert.equal(plan.next(), 2000);
  plan.accept({ items: [listing(1200), listing(1300)], rawCount: 21, observedAt: 1 });
  assert.equal(plan.next(), 1200);
  plan.accept({ items: [listing(1100)], rawCount: 21, observedAt: 2 });
  assert.equal(plan.next(), 1100);
  plan.accept({ items: [listing(1100)], rawCount: 1, observedAt: 3 });
  assert.equal(plan.next(), null); assert.equal(plan.result().lowestSeen, 1100);
  assert.equal(plan.result().status, 'observed');
});

test('Stop detaches an outstanding read and a late response cannot trigger a bid', async () => {
  const f = await buyer(); let complete;
  f.services.Item.searchTransferMarket = () => ({ observe(owner, callback) {
    complete = () => callback({ unobserve() {} }, { success: true, response: { items: [listing(450)] } });
  } });
  const run = f.context.buyConceptBuyerRows(); await new Promise(setImmediate);
  f.context.stopConceptBuyerOperation(); await run; complete();
  assert.equal(f.calls.bids.length, 0); assert.equal(f.state.buying, false);
});

test('same-market persona changes invalidate pending acquisition', async () => {
  const f = await buyer(); let complete;
  f.services.Item.searchTransferMarket = () => ({ observe(owner, callback) {
    complete = () => callback({ unobserve() {} }, { success: true, response: { items: [listing(450)] } });
  } });
  const run = f.context.buyConceptBuyerRows(); await new Promise(setImmediate);
  const replacement = { id: 'console-b', isPC: false };
  f.services.User.getUser = () => ({ id: 'account', getSelectedPersona: () => replacement });
  complete(); await run; assert.equal(f.calls.bids.length, 0);
});

test('wrong-player auctions never become prices or purchase targets', async () => {
  const f = await buyer();
  f.services.Item.searchTransferMarket = () => observable({ success: true, response: { items: [listing(450, 'other', 99)] } });
  await f.context.buyConceptBuyerRows(); assert.equal(f.calls.bids.length, 0);
  assert.match(f.row.message, /Unexpected exact-player/);
});

test('a failed club move remains a completed, budget-consuming purchase', async () => {
  const f = await buyer(); f.services.Item.move = () => observable({ success: false, error: { code: 409 } });
  await f.context.buyConceptBuyerRows();
  assert.equal(f.row.status, 'Bought'); assert.match(f.row.message, /club move pending/);
  assert.equal(f.calls.bids.length, 1); assert.equal(f.state.cancelToken.authorization.spent, 450);
  assert.equal(f.calls.remembered[0][1].source, 'transfer');
});

test('lost bids continue through a bounded window and report its end explicitly', async () => {
  const f = await buyer(); f.services.Item.bid = (item, amount) => {
    f.calls.bids.push({ item, amount }); return observable({ success: false, error: { code: 461 } });
  };
  f.market(Array.from({length:10},(_,i)=>listing(450,'lost-'+i)));
  await f.context.buyConceptBuyerRows();
  assert.equal(f.calls.bids.length,6); assert.equal(f.row.status,'Search limit reached');
  assert.equal(new Set(f.calls.bids.map(b=>b.item._auction.tradeId)).size,6);
  assert.deepEqual(f.calls.searches.map(c=>c.minBid),[0,150,0,150,0,150]);
  assert.equal(f.calls.moves.length, 0); assert.equal(f.calls.remembered.length, 0);
});

test('authentication and throttling stop the run rather than exploring more cards', async () => {
  const f = await buyer(); f.state.rows.push({ ...f.row, id: 'other', definitionId: 99 });
  f.services.Item.searchTransferMarket = criteria => {
    f.calls.searches.push(criteria); return observable({ success: false, error: { code: 429 } });
  };
  await f.context.buyConceptBuyerRows();
  assert.equal(f.calls.searches.length, 1); assert.equal(f.calls.bids.length, 0);
});

test('two lost 2400 auctions can advance to an observed 2500 listing within a frozen 2600 maximum', async () => {
  const f=await buyer();f.row.maxBuyPrice=2600;f.row.referencePrice=2400;
  f.market([...Array.from({length:8},(_,i)=>listing(2400,'contested-'+i)),listing(2500),listing(2700)]);
  const original=f.services.Item.bid;
  f.services.Item.bid=(item,amount)=>{
    if(amount===2400){f.calls.bids.push({item,amount});return observable({success:false,error:{code:461}})}
    return original(item,amount);
  };
  await f.context.buyConceptBuyerRows();
  assert.deepEqual(f.calls.bids.map(b=>b.amount),[2400,2400,2500]);
  assert.equal(f.row.status,'Bought');assert.equal(f.row.maxBuyPrice,2600);assert.equal(f.row.referencePrice,2400);
  assert.equal(f.row.acquisition.lostBids,2);
  assert.ok(f.calls.searches.every(c=>c.maxBuy===2600 && c.minBuy===0 && c.start===0));
});

test('when every observed tier is contested, the next attempt prefers fewer losses before lower price', async () => {
  const f=await buyer();f.row.maxBuyPrice=2600;
  f.market([2400,2500].flatMap(price=>Array.from({length:8},(_,i)=>listing(price,price+'-'+i))));
  f.services.Item.bid=(item,amount)=>{f.calls.bids.push({item,amount});return observable({success:false,error:{code:461}})};
  await f.context.buyConceptBuyerRows();
  assert.deepEqual(f.calls.bids.map(b=>b.amount),[2400,2400,2500,2500,2400,2500]);
  assert.equal(f.row.status,'Search limit reached');
});

test('a deadline-limited search timeout releases permission and reports the time limit', async () => {
  const f=await buyer({CONCEPT_ACQUISITION_BUDGET_MS:80});let reads=0;
  f.services.Item.searchTransferMarket=()=>{reads++;return {observe(){}}};
  await f.context.buyConceptBuyerRows();
  assert.equal(reads,1,f.row.message);assert.equal(f.row.status,'Time limit reached');assert.equal(f.calls.bids.length,0);
  assert.equal([...f.saved.values()][0].receipts[0].status,'rejected');
});

test('a purchase permit is durable before search and no storage operation separates its response from bidding', async () => {
  const f=await buyer(),events=[];
  f.context.callPurchaseReceiptBridge=request=>{events.push('storage:'+request.action);return f.journal.request(request)};
  const search=f.services.Item.searchTransferMarket,bid=f.services.Item.bid;
  f.services.Item.searchTransferMarket=criteria=>{
    assert.equal([...f.saved.values()][0].receipts[0].status,'pending');
    assert.equal([...f.saved.values()][0].receipts[0].tradeId,null);
    const response=search(criteria);
    return {observe(owner,callback){return response.observe(owner,(observer,raw)=>{events.push('response');callback(observer,raw)})}};
  };
  f.services.Item.bid=(item,amount)=>{events.push('bid');return bid(item,amount)};
  await f.context.buyConceptBuyerRows();
  assert.deepEqual(events.slice(events.indexOf('response'),events.indexOf('bid')+1),['response','bid']);
  const record=[...f.saved.values()][0].receipts[0];assert.equal(record.amount,450);assert.equal(record.maximum,500);
});

test('failed cache invalidation prevents search and releases its unused permission', async () => {
  const f=await buyer();f.services.Item.clearTransferMarketCache=()=>{throw Error('cache failure')};
  await f.context.buyConceptBuyerRows();
  assert.equal(f.calls.searches.length,0);assert.equal(f.calls.bids.length,0);
  assert.match(f.row.message,/Cannot refresh/);
  assert.equal([...f.saved.values()][0].receipts[0].status,'rejected');
});

test('sold, closed and inactive auctions cannot become purchase targets', async () => {
  const f=await buyer();const sold=listing(200,'sold'),closed=listing(250,'closed'),inactive=listing(300,'inactive');
  sold._auction.isSold=()=>true;closed._auction.tradeState='closed';inactive._auction.isActiveTrade=()=>false;
  f.market([sold,closed,inactive,listing(450,'active')]);await f.context.buyConceptBuyerRows();
  assert.deepEqual(f.calls.bids.map(b=>b.amount),[450]);
});

test('a server failure carrying a lost-bid code remains uncertain rather than authorizing a replacement', async () => {
  const f=await buyer();f.services.Item.bid=()=>observable({success:false,error:{code:461},httpStatus:503});
  await f.context.buyConceptBuyerRows();assert.equal(f.row.status,'Unconfirmed');
  assert.equal(f.calls.searches.length,1);assert.equal([...f.saved.values()][0].receipts[0].status,'pending');
});

test('hard throttling overrides a candidate loss and stops the run', async () => {
  const f=await buyer();f.services.Item.bid=()=>observable({success:false,error:{code:461},httpStatus:429});
  await f.context.buyConceptBuyerRows();assert.equal(f.calls.searches.length,1);assert.equal(f.row.status,'Failed');
});

test('the acquisition deadline includes permit storage time and prevents late dispatch', async () => {
  let clock=1000;class Clock extends Date{static now(){return clock}}
  const f=await buyer({Date:Clock});f.market([]);
  f.context.callPurchaseReceiptBridge=request=>{
    if(request.action==='prepare')clock+=600;return f.journal.request(request);
  };
  await f.context.buyConceptBuyerRows();
  assert.equal(f.row.status,'Time limit reached');assert.equal(f.calls.searches.length,1);assert.equal(f.calls.bids.length,0);
  assert.ok([...f.saved.values()][0].receipts.every(r=>r.status==='rejected'));
});

test('a failed durable release blocks replacement buying even though no bid was sent', async () => {
  const f=await buyer();f.market([]);
  f.context.callPurchaseReceiptBridge=request=>request.action==='settle'?Promise.reject(Error('storage failed')):f.journal.request(request);
  await f.context.buyConceptBuyerRows();assert.equal(f.row.status,'Unconfirmed');
  assert.equal(f.calls.bids.length,0);assert.equal(f.state.cancelToken.authorization.reserved,500);
});

test('unresponsive bids reserve quantity and money and survive reopen through durable receipts', async () => {
  const f = await buyer();
  f.services.Item.bid = (item, amount) => { f.calls.bids.push({ item, amount }); return { observe() {} }; };
  await f.context.buyConceptBuyerRows();
  assert.equal(f.row.status, 'Unconfirmed'); assert.equal(f.state.cancelToken.authorization.reserved, 500);
  f.state.rows = [{ ...f.row, id: 'new-occ', receiptId: null, status: 'Ready', enabled: true }];
  await f.context.buyConceptBuyerRows();
  assert.equal(f.calls.bids.length, 1);
});

test('late definitive bid responses settle the original receipt after Stop', async () => {
  const f = await buyer(); let complete;
  f.services.Item.bid = (item, amount) => {
    f.calls.bids.push({ item, amount });
    return { observe(owner, callback) { complete = () => callback({ unobserve() {} }, { success: true }); } };
  };
  await f.context.buyConceptBuyerRows(); assert.equal(f.row.status, 'Unconfirmed');
  complete(); await new Promise(setImmediate);
  const records = await f.journal.request({ action: 'list', contextKey: f.context.getPriceActionContext().key });
  assert.equal(records[0].status, 'confirmed');
  assert.equal(f.calls.moves.length, 0, 'A late callback does not act in an obsolete plan');
});

test('a late definitive rejection clears its matching blocked row without reopening', async () => {
  const f=await buyer();let reject;
  f.services.Item.bid=()=>({observe(owner,callback){reject=()=>callback({unobserve(){}},{success:false,error:{code:461}})}});
  await f.context.buyConceptBuyerRows();assert.equal(f.row.status,'Unconfirmed');
  reject();await new Promise(setImmediate);await f.context.loadConceptPurchaseRecovery();
  assert.equal(f.row.status,'Ready');assert.equal(f.row.receiptId,null);assert.equal(f.row.enabled,true);
  assert.ok(f.state.receipts.every(receipt=>receipt.status==='rejected'));
});

test('an older rejected receipt cannot clear a newer unresolved permission for the same occurrence', async () => {
  const f=await buyer();f.services.Item.bid=()=>observable({success:false,error:{code:461}});
  f.market([listing(450,'old')]);await f.context.buyConceptBuyerRows();
  f.market([listing(450,'new')]);f.services.Item.bid=()=>({observe(){}});
  await f.context.buyConceptBuyerRows();const latest=f.row.receiptId;
  assert.equal(f.row.status,'Unconfirmed');await f.context.loadConceptPurchaseRecovery();
  assert.equal(f.row.status,'Unconfirmed');assert.equal(f.row.receiptId,latest);
});

test('purchase intent persistence failure prevents dispatching any bid', async () => {
  const f = await buyer({ callPurchaseReceiptBridge: async request => {
    if (request.action === 'list') return [];
    throw Error('Storage quota');
  } });
  await f.context.buyConceptBuyerRows(); assert.equal(f.calls.bids.length, 0);
});

test('rejected receipts do not block another required copy after a successful retry', async () => {
  const f = await buyer(); f.state.rows.push({ ...f.row, id: 'occ-2' });
  f.market([listing(400), listing(450), listing(500)]);
  const original = f.services.Item.bid; let rejected = false;
  f.services.Item.bid = (item, amount) => {
    if (!rejected) { rejected = true; return observable({ success: false, error: { code: 461 } }); }
    return original(item, amount);
  };
  await f.context.buyConceptBuyerRows();
  assert.equal(f.state.rows.filter(row => row.status === 'Bought').length, 2);
  assert.equal(f.state.receipts.filter(receipt => receipt.status === 'pending').length, 0);
});

test('an idle buyer cannot reuse the previous account plan after switching personas', async () => {
  const f = await buyer(); f.state.context = f.context.getPriceActionContext(); f.persona.id = 'another-account';
  await f.context.buyConceptBuyerRows();
  assert.equal(f.calls.searches.length, 0); assert.equal(f.calls.bids.length, 0);
  assert.equal(f.calls.toasts[0].title, 'Account changed');
});

test('object-shaped throttle errors stop checks without unrestricted fallback', async () => {
  const f = await buyer();
  f.services.Item.searchTransferMarket = criteria => {
    f.calls.searches.push(criteria); return observable({ success: false, error: { status: 429 } });
  };
  await f.context.checkConceptBuyerAvailability();
  assert.equal(f.calls.searches.length, 1); assert.equal(f.calls.bids.length, 0);
});

test('a late confirmation before reopening retains the exact occurrence allocation', async () => {
  const f = await buyer(); let confirm;
  f.services.Item.bid = (item, amount) => {
    f.calls.bids.push({item,amount}); return { observe(owner, callback) {
      confirm = () => callback({unobserve(){}}, {success:true});
    } };
  };
  await f.context.buyConceptBuyerRows(); assert.equal(f.row.status,'Unconfirmed');
  confirm(); await new Promise(setImmediate);
  const replacement = {...f.row,status:'Ready',receiptId:null,enabled:true}; f.state.rows=[replacement];
  f.market([listing(400,'another-auction')]);
  await f.context.loadConceptPurchaseRecovery(); assert.equal(replacement.status,'Bought');
  await f.context.buyConceptBuyerRows(); assert.equal(f.calls.bids.length,1);
});

test('all eligible first attempts precede uncapped and over-limit discovery', async () => {
  for (const firstCap of [null,500]) {
    const f = await buyer(); const events=[];
    f.row.maxBuyPrice=firstCap;
    f.state.rows.push({...f.row,id:'occ-99',definitionId:99,maxBuyPrice:500});
    f.market([listing(1300,'high',27),listing(400,'available',99)]);
    const search=f.services.Item.searchTransferMarket,bid=f.services.Item.bid;
    f.services.Item.searchTransferMarket=criteria=>{events.push('search:'+criteria.defId[0]);return search(criteria)};
    f.services.Item.bid=(item,amount)=>{events.push('bid:'+item.definitionId);return bid(item,amount)};
    await f.context.buyConceptBuyerRows();
    assert.equal(f.state.rows[1].status,'Bought'); assert.equal(f.row.status,'Needs approval');
    const firstExploration=f.calls.searches.findIndex(criteria=>criteria.defId[0]===27 && criteria.maxBuy===0);
    assert.ok(firstExploration>=0);
    assert.ok(events.indexOf('bid:99') < events.lastIndexOf('search:27'));
    assert.equal(f.calls.bids.length,1);
  }
});

test('logical plan occurrences retain identity through sorting and serialization', () => {
  const c=load(['readNumeric','sanitizeDisplayText','getPlayerFromLookup','getSolverPlanConceptDefinitionId',
    'getSolverPlanConceptName','getSolverPlanConceptPosition','getConceptPurchaseOwnerId',
    'collectConceptEntriesFromSolverPlans','makeConceptBuyerRows'],{
    isPreviewConceptPlayer:player=>player?.concept===true,
    getConceptItemName:()=>'',getConceptItemPosition:()=>'',
  });
  const players=new Map([['concept:27',{id:'concept:27',definitionId:27,concept:true,name:'Test',position:'CM'}]]);
  const a={challengeId:44,solutionIds:['concept:27']},b={challengeId:44,solutionIds:['concept:27']};
  const rows=entries=>c.makeConceptBuyerRows(c.collectConceptEntriesFromSolverPlans({entries,playerById:players}));
  const initial=rows([a,b]); const reordered=rows(JSON.parse(JSON.stringify([b,a])));
  assert.equal(initial[0].id,reordered[1].id); assert.equal(initial[1].id,reordered[0].id);
  assert.notEqual(initial[0].id,initial[1].id);
});

test('native submission observation preserves the EA observable and completes only on success', async () => {
  const completed=[];let callback,invocations=0;
  const response={observe(owner,cb){callback=cb}};
  const service={submitChallenge(challenge){assert.equal(this,service);invocations++;return response}};
  const c=load(['getConceptPurchaseOwnerId','readSbcOutcomeMessage','readSbcOutcomeViolations','classifySbcOutcome',
    'submissionStates','consumedSubmissionIds','getSubmissionKey','readChallengeProgress','SUBMISSION_GUARD_MESSAGES',
    'refusedSubmissionObservable','normalizeNativeSubmitResult','recordCommittedSubmission','settleSubmissionRecord',
    'readNativeSubmissionIds','pendingSquadSaves','hookedSbcServices','saveFence','isSparsePointsAcknowledgement','pendingSubmissionContextChecks','gateSubmissionSave','enterNativeSubmission','hookConceptPurchaseSubmission'],{
    readNumeric:value=>(value==null||!Number.isFinite(Number(value))?null:Number(value)),
    parseStatusNumber:value=>(Number.isFinite(Number(value))?Number(value):null),
    markInventoryUncertain(){},evictConfirmedEaItems(){},INVENTORY_SOURCES:[],MUTATION_UNRESOLVED_AFTER_MS:30000,
    readSubmittedFieldItems:()=>[],window:{},
    services:{SBC:service},getPriceActionContext:()=>({key:'original-persona'}),isPriceActionContextCurrent:()=>true,
    callPurchaseReceiptBridge:async request=>completed.push(request),log(){},
  });
  assert.equal(c.hookConceptPurchaseSubmission(),true);
  const wrapped=service.submitChallenge;c.hookConceptPurchaseSubmission();assert.equal(service.submitChallenge,wrapped);
  assert.equal(service.submitChallenge({id:44,setId:1}),response);
  callback({unobserve(){}},{success:false,error:403});await new Promise(setImmediate);
  assert.equal(completed.length,0);
  assert.equal(service.submitChallenge({id:44,setId:1}),response);
  callback({unobserve(){}},{success:true});await new Promise(setImmediate);
  assert.equal(invocations,2);assert.equal(completed.length,1);
  assert.equal(completed[0].contextKey,'original-persona');
  assert.deepEqual(Array.from(completed[0].ownerIds),['squad:1:44']);
  assert.ok(completed[0].before<=Date.now());
});

test('removing a different concept preserves the original field slot identity', () => {
  const c=load(['readNumeric','isConceptSquadItem','getConceptItemDefinitionId','extractCurrentChallengeConceptItems']);
  const entries=c.extractCurrentChallengeConceptItems({squad:{getFieldPlayers:()=>[
    {item:{definitionId:20,concept:false}},{item:{definitionId:27,concept:true}},
  ]}});
  assert.equal(entries[0].slotIndex,1);
});

test('production concept detection blocks flags, metadata and concept ids', () => {
  const context = load(['readNumeric', 'isPreviewConceptPlayer', 'getSolutionConceptCount',
    'hasConceptBackedSolution']);
  assert.equal(context.hasConceptBackedSolution({ solutionIds: ['concept:27'] }), true);
  assert.equal(context.hasConceptBackedSolution({ solutionIds: [1], stats: { conceptCount: 1 } }), true);
  assert.equal(context.hasConceptBackedSolution({ solutionIds: [1] },
    new Map([['1', { id: 1, concept: true }]])), true);
  assert.equal(context.hasConceptBackedSolution({ solutionIds: [1] },
    new Map([['1', { id: 1, concept: false }]])), false);
});

test('production submission guard prevents calling EA with a concept squad', async () => {
  let submissions = 0;
  const context = load(['readSquadItemsForSubmit', 'submitSbcChallenge'], {
    resolveSlotItem: slot => slot.item,
    isConceptPlayerRecord: item => item.concept === true,
    ensureSbcSetById() { throw new Error('Must not load a set for concept submission'); },
    services: { SBC: { submitChallenge() { submissions++; } } },
  });
  await assert.rejects(context.submitSbcChallenge({
    squad: { getPlayers: () => [{ item: { id: 'concept:27', concept: true } }] },
  }), error => error.code === 'EA_SUBMIT_CONCEPT_PLAYERS');
  assert.equal(submissions, 0);
});

const SUBMIT_GATE = ['readSquadItemsForSubmit', 'readSubmittedFieldItems', 'readSbcOutcomeMessage',
  'readSbcOutcomeViolations', 'classifySbcOutcome', 'SUBMISSION_GUARD_CODES', 'SUBMISSION_GUARD_MESSAGES',
  'runGuardedSubmission',
  'toIdentityItem', 'compareAppliedIdentity',
  'verifiedApplyByChallenge', 'verifySubmittableChallenge', 'submitSbcChallenge'];
function submitGateGlobals(overrides = {}) {
  return {
    resolveSlotItem: slot => slot.item, isConceptPlayerRecord: item => item?.concept === true,
    ensureSbcSetById: async () => ({ id: 1 }),
    experimentToArray: value => (Array.isArray(value) ? value : []),
    sbcApiCall: async (_, call) => call(), observableToPromise: async value => value,
    observableMutationToPromise: async value => value, observableReadToPromise: async value => value,
    readNumeric: value => (value == null || !Number.isFinite(Number(value)) ? null : Number(value)),
    parseStatusNumber: value => (value == null || !Number.isFinite(Number(value)) ? null : Number(value)),
    isRetryableSbcStatus: status => [429, 500, 502, 503, 504].includes(status),
    evictConfirmedEaItems() {}, markInventoryUncertain() {}, INVENTORY_SOURCES: [],
    hookConceptPurchaseSubmission() {},
    SBC_AUTOMATION_MIN_GAP_MS: 0, SBC_AUTOMATION_SUBMIT_MIN_GAP_MS: 0, log() {},
    getPriceActionContext: () => ({ key: 'account:persona:console' }),
    isPriceActionContextCurrent: () => true,
    readWriteContextRefusal: () => null, pendingSubmissionContextChecks: new WeakMap(),
    callPurchaseReceiptBridge: async () => {}, getConceptPurchaseOwnerId: () => null,
    forgetRecentConceptPurchaseItems() {},
    markPendingCompletionAutoFetch() {}, clearPlayersSnapshotCache() {},
    window: {},
    ...overrides,
  };
}
const ownedSquad = ids => ({ getPlayers: () => ids.map(id => ({ item: { id, definitionId: id } })) });

test('submission is blocked when EA reports the saved squad invalid', async () => {
  let submissions = 0;
  const context = load(SUBMIT_GATE, submitGateGlobals({
    services: { SBC: { submitChallenge() { submissions++; return { success: true }; } } },
  }));
  const result = await context.submitSbcChallenge({ id: 1, setId: 1, canSubmit: () => false, squad: ownedSquad([1, 2]) });
  assert.equal(result.success, false);
  assert.equal(result.error, 'EA_SUBMIT_INVALID_SQUAD');
  assert.equal(submissions, 0);
});

test('submission fails closed without a native validator', async () => {
  let submissions = 0;
  const context = load(SUBMIT_GATE, submitGateGlobals({
    services: { SBC: { submitChallenge() { submissions++; return { success: true }; } } },
  }));
  const result = await context.submitSbcChallenge({ id: 1, setId: 1, squad: ownedSquad([1]) });
  assert.equal(result.error, 'EA_SUBMIT_UNVERIFIABLE');
  assert.equal(submissions, 0);
});

test('submission is blocked when the account context changed during queueing', async () => {
  let submissions = 0;
  const context = load(SUBMIT_GATE, submitGateGlobals({
    isPriceActionContextCurrent: () => false,
    services: { SBC: { submitChallenge() { submissions++; return { success: true }; } } },
  }));
  const result = await context.submitSbcChallenge({ id: 1, setId: 1, canSubmit: () => true, squad: ownedSquad([1]) });
  assert.equal(result.error, 'EA_SUBMIT_CONTEXT_CHANGED');
  assert.equal(submissions, 0);
});

test('submission is blocked when the squad no longer matches the verified apply', async () => {
  let submissions = 0;
  const context = load(SUBMIT_GATE, submitGateGlobals({
    services: { SBC: { submitChallenge() { submissions++; return { success: true }; } } },
  }));
  const challenge = { id: 1, setId: 1, canSubmit: () => true, squad: ownedSquad([1, 2]) };
  context.verifiedApplyByChallenge.set(challenge, [{ id: '1', definitionId: 1 }, { id: '3', definitionId: 3 }]);
  const result = await context.submitSbcChallenge(challenge);
  assert.equal(result.error, 'EA_SUBMIT_SQUAD_MISMATCH');
  assert.equal(submissions, 0);
});

test('applied identity accepts a same-definition substitute but not a different card', () => {
  const context = load(['toIdentityItem', 'compareAppliedIdentity'], {
    resolveSlotItem: slot => slot?.item ?? null, isConceptPlayerRecord: () => false,
    experimentToArray: value => (Array.isArray(value) ? value : []),
  });
  const wanted = [{ id: 1, definitionId: 50 }, { id: 2, definitionId: 60 }];
  assert.equal(context.compareAppliedIdentity(wanted, [{ id: 1, definitionId: 50 }, { id: 9, definitionId: 60 }]).ok, true);
  const mismatch = context.compareAppliedIdentity(wanted, [{ id: 7, definitionId: 70 }, { id: 8, definitionId: 80 }]);
  assert.equal(mismatch.ok, false);
  assert.deepEqual(Array.from(mismatch.missing), ['1', '2']);
});

function reconcile(players, entries, verdict = { valid: true, submitReady: true }) {
  const lookup = new Map();
  const rows = entries.map(entry => ({ definitionId: 27, enabled: true,
    status: 'Bought', source: { entry, solutionIndex: 0, solverId: entry.solutionIds[0], playerById: lookup },
  }));
  const state = { rows, sourceContext: { type: 'solver-plans', entries, playerById: lookup } };
  const validations = [];
  const context = load(['readNumeric', 'isPreviewConceptPlayer', 'getSolutionConceptCount',
    'getPlayerFromLookup', 'getSolverPlanConceptDefinitionId', 'getOwnedPlayerDefinitionId',
    'buildOwnedPlayerBucketsByDefinition', 'rewriteSlotSolutionId', 'replaceConceptOccurrenceInEntry',
    'isConceptBuyerRowResolvedInEntry', 'recomputeConceptStateForEntries',
    'getEntryValidationContext', 'revalidateReconciledEntries',
    'setConceptBuyerRowStatus', 'reconcileConceptBuyerSolverPlanRows'], {
    conceptBuyerState: state, window: { eaData: { getSolverPayload: async () => ({ players }) } },
    recentApplyLookupCache: null, showToast() {}, log() {},
    callSolverBridge: async (type, payload) => {
      validations.push({ type, payload });
      return typeof verdict === 'function' ? verdict(payload) : verdict;
    },
  });
  return { context, rows, lookup, validations };
}

const validationContext = { requirementsNormalized: [{ type: 'players_in_squad', key: -1, op: 'exact', count: 1 }],
  requiredPlayers: 1, squadSlots: null, filters: {}, eligibilityOperation: 'AND' };

test('recovery cannot reuse one owned item for two concept occurrences', async () => {
  const entries = [0, 1].map(() => ({ solutionIds: ['concept:27'], requiresConcepts: true,
    stats: { validationContext } }));
  const { context, rows, validations } = reconcile([{ id: 1001, definitionId: 27, rating: 75 }], entries);
  const result = await context.reconcileConceptBuyerSolverPlanRows({ rows });
  assert.equal(result.resolved, 1);
  assert.equal(result.unresolved, 1);
  assert.equal(entries[0].solutionIds[0], 1001);
  assert.equal(entries[0].submitReady, true);
  assert.equal(validations.length, 1);
  assert.equal(validations[0].type, 'VALIDATE');
  assert.deepEqual(validations[0].payload.players.map(player => player.id), [1001]);
  assert.equal(entries[1].solutionIds[0], 'concept:27');
  assert.equal(entries[1].submitReady, false);
});

test('a reconciled plan whose bought cards fail revalidation stays blocked', async () => {
  const entry = { solutionIds: ['concept:27'], requiresConcepts: true, stats: { validationContext } };
  const { context, rows } = reconcile([{ id: 1001, definitionId: 27, rating: 75 }], [entry],
    { valid: false, submitReady: false, failingRequirements: [{ type: 'player_tradability' }] });
  await context.reconcileConceptBuyerSolverPlanRows({ rows });
  assert.equal(entry.solutionIds[0], 1001);
  assert.equal(entry.requiresConcepts, false);
  assert.equal(entry.submitReady, false);
  assert.equal(entry.stats.failingRequirements[0].type, 'player_tradability');
});

test('a reconciled plan without a validation context is never marked ready', async () => {
  const entry = { solutionIds: ['concept:27'], requiresConcepts: true, stats: {} };
  const { context, rows, validations } = reconcile([{ id: 1001, definitionId: 27, rating: 75 }], [entry]);
  await context.reconcileConceptBuyerSolverPlanRows({ rows });
  assert.equal(entry.solutionIds[0], 1001);
  assert.equal(entry.submitReady, false);
  assert.equal(validations.length, 0);
});

test('recovery matches the exact card definition and converges on repeat', async () => {
  const entry = { solutionIds: ['concept:27'], stats: {} };
  const { context, rows } = reconcile([
    { id: 1001, definitionId: 28, assetId: 27, rating: 75 },
    { id: 1002, definitionId: 27, rating: 75 },
  ], [entry]);
  assert.equal((await context.reconcileConceptBuyerSolverPlanRows({ rows })).resolved, 1);
  assert.equal(entry.solutionIds[0], 1002);
  assert.equal((await context.reconcileConceptBuyerSolverPlanRows({ rows })).alreadyResolved, 1);
  assert.equal(entry.stats.conceptCount, 0);
});

test('failed inventory recovery leaves unresolved concept plans blocked', async () => {
  const entry = { solutionIds: ['concept:27'], stats: {} };
  const { context, rows } = reconcile([], [entry]);
  context.window.eaData.getSolverPayload = async () => { throw new Error('Inventory unavailable'); };
  const result = await context.reconcileConceptBuyerSolverPlanRows({ rows });
  assert.equal(result.unresolved, 1);
  assert.equal(entry.submitReady, false);
  assert.equal(entry.requiresConcepts, true);
});

test('successful SBC submission removes spent purchases from subsequent recovery', async () => {
  const purchases = new Map();
  const completed = [];
  const context = load(['readNumeric', 'mergeRecentConceptPurchasePlayers',
    'rememberRecentConceptPurchaseDefinition', 'getRecentConceptPurchasePlayersSnapshot',
    'forgetRecentConceptPurchaseItems', 'getConceptPurchaseOwnerId', ...SUBMIT_GATE], {
    ...submitGateGlobals(),
    recentConceptPurchasesByDefinition: purchases,
    services: { SBC: { submitChallenge: () => ({ success: true }) } },
    callPurchaseReceiptBridge: async request => completed.push(request),
  });
  for (const id of [1001, 1002]) context.rememberRecentConceptPurchaseDefinition(27, { id, definitionId: 27 });
  await context.submitSbcChallenge({ id: 1, setId: 1, canSubmit: () => true,
    squad: {
      getPlayers: () => [{ item: { id: 1001, definitionId: 27 } }],
      getFieldPlayers() { return this.getPlayers(); },
    },
  });
  assert.deepEqual(Array.from(context.getRecentConceptPurchasePlayersSnapshot([27]), player => player.id), [1002]);
  assert.equal(completed[0].action, 'complete');
  assert.deepEqual(Array.from(completed[0].ownerIds), ['squad:1:1']);
});

test('disabled concepts and storage-only solving cannot trigger external candidate searches', async () => {
  const context = load(['fetchConceptCandidatesForSolve']);
  for (const filters of [{ allowConceptPlayers: false }, { allowConceptPlayers: true, onlyStorage: true }]) {
    const result = await context.fetchConceptCandidatesForSolve({
      ownedResult: { stats: { scopeAnalysis: { conceptSearchEligible: true } } },
      ownedPlayers: [], filters,
    });
    assert.equal(result.candidates.length, 0);
    assert.ok(['disabled', 'only_storage_enabled'].includes(result.diagnostics.skippedReason));
  }
});

test('failed EA pile moves stop squad apply instead of reporting moved items', async () => {
  const context = load(['moveItemsToClub'], {
    resolveItemPileEnum: () => ({ CLUB: 7, STORAGE: 10 }),
    services: { Item: { move: () => ({ success: false, error: 461 }) } },
    observableToPromise: async value => value, delay: async () => {}, readWriteContextRefusal: () => null,
    markInventoryUncertain() {}, classifySbcOutcome: () => 'rejected', readSbcOutcomeMessage: () => '',
  });
  await assert.rejects(context.moveItemsToClub([{ id: 1001, pile: 10 }]), /461/);
});

test('successful pile moves leave club items untouched and move eligible piles once', async () => {
  const calls = [];
  const context = load(['moveItemsToClub'], {
    resolveItemPileEnum: () => ({ CLUB: 7, STORAGE: 10, UNASSIGNED: 8 }),
    services: { Item: { move: (items, pile) => { calls.push({ items, pile });
      return { success: true, data: { itemIds: items.map(item => item.id) } }; } } },
    observableToPromise: async value => value, delay: async () => {}, readWriteContextRefusal: () => null,
  });
  assert.equal(await context.moveItemsToClub([{ id: 1, pile: 7 }]), 0);
  assert.equal(await context.moveItemsToClub([{ id: 2, pile: 10 }, { id: 3, pile: 8 },
    { id: 4, isTransferTarget: true }, { id: 1, pile: 7 }]), 3);
  assert.equal(calls.length, 1);
  assert.deepEqual(Array.from(calls[0].items, item => item.id), [2, 3, 4]);
  assert.equal(calls[0].pile, 7);
});

test('concept fallback searches TOTW concepts for a Team of the Week rarity rule', () => {
  const c = load(['getConceptSpecialKindsForFailingRule', 'hasUnsatisfiedConceptSpecialNeed',
    'getConceptSpecialRequirementKinds']);
  // As captured live on "10x 82+ Upgrade": EA sends TOTW as PLAYER_RARITY [3],
  // and the solver's failing-rule summary carries the rule's ids.
  const scope = (entry) => ({ inputs: { failingTypes: [entry.type], failingRequirements: [entry] } });
  const totw = { type: 'player_rarity', label: 'Team of the Week: Min. 1 Players', ruleValues: [3] };
  assert.equal(c.hasUnsatisfiedConceptSpecialNeed(scope(totw)), true);
  assert.deepEqual(Array.from(c.getConceptSpecialRequirementKinds(scope(totw))), ['totw']);
  const localized = { ...totw, label: 'Equipo de la semana: mín. 1 jugadores' };
  assert.deepEqual(Array.from(c.getConceptSpecialRequirementKinds(scope(localized))), ['totw']);
  const tots = { type: 'player_rarity', label: 'Team of the Season: Min. 1', ruleValues: [11] };
  assert.deepEqual(Array.from(c.getConceptSpecialRequirementKinds(scope(tots))), ['tots']);
  const rare = { type: 'player_rarity', label: 'Rare: Min. 1 Players', ruleValues: [1] };
  assert.equal(c.hasUnsatisfiedConceptSpecialNeed(scope(rare)), false);
  assert.deepEqual(Array.from(c.getConceptSpecialRequirementKinds(scope(rare))), []);
});
