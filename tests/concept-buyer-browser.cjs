// Real extension bridge/storage with synthetic EA auctions. No signed-in account.
// Production buyer functions and CSS are used unchanged except pacing/deadline
// constants and the unrelated post-purchase challenge refresh.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const version = JSON.parse(fs.readFileSync('manifest.json')).version;
  const bundle = path.resolve(process.env.CONCEPT_BUYER_BUNDLE || `artifacts/autopilotsbc-fc27-${version}`);
  const artifacts = path.resolve(process.env.CONCEPT_BUYER_ARTIFACTS || `artifacts/concept-buyer-browser-${version}`);
  fs.mkdirSync(artifacts, { recursive: true });
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'concept-buyer-profile-')), {
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${bundle}`, `--load-extension=${bundle}`],
  });
  const report = { version, checks: [], pageErrors: [], fixture: 'Synthetic exact-card auctions; real content/worker receipt bridge. No live EA trades.' };
  let page;
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    for (let attempt = 0; attempt < 50 && !(await worker.evaluate(() => Boolean(globalThis.chrome?.storage?.local))); attempt++)
      await new Promise(resolve => setTimeout(resolve, 100));
    await worker.evaluate(async () => { await chrome.storage.local.remove('eaData.conceptPurchaseReceipts.v1'); });
    page = await context.newPage();
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await context.route('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/**', route => route.fulfill({
      contentType:'text/html', body:`<!doctype html><meta charset="utf-8"><title>Concept buyer acceptance</title>
      <style>body{background:#181e24;color:#eee;font-family:Arial}button,input,select{font:inherit}</style>
      <button id="launcher">Open buyer</button><script>
      window.acceptancePersona={id:'buyer-console-a',isPC:false};
      window.GameCurrency=window.GameCurrency||{COINS:1};window.services={User:{getUser:()=>({id:'buyer-acceptance',getSelectedPersona:()=>window.acceptancePersona,getCurrency:type=>type===window.GameCurrency.COINS?{amount:window.acceptanceCoins}:null})}};window.acceptanceCoins=48250;
      </script>`,
    }));
    await page.goto('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/');
    await page.waitForFunction(() => typeof window.eaData?.getGlobalSolverSettings === 'function');
    await page.evaluate(() => window.eaData.setGlobalSolverSettings({conceptPriceAllowancePercent:10}));
    assert.equal(await page.evaluate(async () => (await window.eaData.getGlobalSolverSettings()).conceptPriceAllowancePercent),10);
    report.checks.push('Global allowance saves and resolves through production preference APIs');

    const source = fs.readFileSync(path.join(bundle,'page/ea-data-bridge.js'),'utf8');
    const extract = name => {
      const start=source.indexOf(`  const ${name} =`), next=/\n  const /g; next.lastIndex=start+1;
      assert.ok(start>=0,name); return source.slice(start,next.exec(source)?.index ?? source.length);
    };
    let region=source.slice(source.indexOf('  const CONCEPT_DISCOVERY_MAX_SEARCHES ='),
      source.indexOf('  const openConceptBuyerForSolverPlans ='));
    region=region.replace('const CONCEPT_MARKET_MIN_GAP_MS = 3000','const CONCEPT_MARKET_MIN_GAP_MS = 0')
      .replace('const CONCEPT_BID_TIMEOUT_MS = 12000','const CONCEPT_BID_TIMEOUT_MS = 60')
      .replace(extract('refreshCurrentChallengeAfterConceptBuy'),'const refreshCurrentChallengeAfterConceptBuy = async () => {};');
    const helpers=['readNumeric','formatCoins','getAuctionBuyNowPrice','getPricePlatform','readUtasSessionFingerprint','getPriceActionContext',
      'isPriceActionContextCurrent','sanitizeDisplayText','escapeHtml','isPlainObject','unwrapObservablePayload',
      'resolveItemPileEnum','callPurchaseReceiptBridge',
      // The native submit guard that hookConceptPurchaseSubmission installs.
      'parseStatusNumber','readSbcOutcomeMessage','readSbcOutcomeViolations','classifySbcOutcome','MUTATION_UNRESOLVED_AFTER_MS',
      'submissionStates','consumedSubmissionIds','getSubmissionKey','readChallengeProgress','SUBMISSION_GUARD_MESSAGES',
      'refusedSubmissionObservable','normalizeNativeSubmitResult','recordCommittedSubmission','settleSubmissionRecord',
      'reconcileSubmissionRecord','readNativeSubmissionIds','pendingSquadSaves','hookedSbcServices','saveFence','isSparsePointsAcknowledgement','pendingSubmissionContextChecks','gateSubmissionSave','enterNativeSubmission'].map(extract).join('\n');
    await page.evaluate(`(() => {
      let priceActionPersona=null,priceActionKey=null,priceActionEpoch=0,priceActionSession=null,currentChallenge=null;
      const PURCHASE_BRIDGE_REQUEST='EA_DATA_PURCHASE_RECEIPT_REQUEST', SOLVER_BRIDGE_SOURCE='ea-data-bridge';
      const purchaseBridgeRequests=new Map();
      window.addEventListener('message',event=>{
        if(event.source!==window || event.data?.type!=='EA_DATA_PURCHASE_RECEIPT_RESPONSE') return;
        const pending=purchaseBridgeRequests.get(event.data.requestId); if(!pending)return;
        purchaseBridgeRequests.delete(event.data.requestId);
        if(event.data.ok)pending.resolve(event.data.data);else pending.reject(event.data.error);
      });
      const api={market:[],quotes:{},bids:[],searches:[],moves:[],toasts:[],clears:0,bidMode:'success',searchMode:'success',lateBid:null,lateSearch:null,scope:0};
      window.UTSearchCriteriaDTO=class {};
      const observable=payload=>({observe(owner,callback){callback({unobserve(){}},payload)}});
      window.services.SBC={submitChallenge:()=>observable({success:true})};
      window.services.Item={
        clearTransferMarketCache(){api.clears++},
        searchTransferMarket(criteria){
          api.searches.push({...criteria});
          if(api.searchMode==='delayed')return {observe(owner,callback){api.lateSearch=()=>callback({unobserve(){}},
            {success:true,response:{items:api.market}})}};
          return observable({success:true,response:{items:api.market.filter(item=>item.definitionId===criteria.defId[0] &&
            (!criteria.maxBuy || item.buyNowPrice<=criteria.maxBuy))}});
        },
        bid(item,amount){
          api.bids.push({tradeId:item._auction.tradeId,definitionId:item.definitionId,amount});
          if(api.bidMode==='competing-all')return observable({success:false,error:{code:461}});
          if(api.bidMode==='competing' && amount===2400)return observable({success:false,error:{code:461}});
          if(api.bidMode==='delayed')return {observe(owner,callback){api.lateBid=(success=true)=>callback({unobserve(){}},
            success?{success:true}:{success:false,error:{code:461}})}};
          api.market=api.market.filter(row=>row!==item);
          return observable({success:true});
        },
        move(item,pile){api.moves.push({item:item.id,pile});return observable({success:true})}
      };
      const getSolverSettingsForChallenge=()=>window.eaData.getGlobalSolverSettings();
      const ensureSolveButtonStyles=()=>{};
      // Mirrors the production cache contract: a quote is only refetched once its projection asks for it
      // (refreshNeeded or nextRevalidateAt passed, and not inside retryAt). eligibleUntil is
      // min(nextRevalidateAt, published + 30 min), so an old feed confirms but is not eligible.
      const requestPlayerPricesForIds=async ids=>{
        api.refreshes=(api.refreshes||0)+1;
        if(api.gate)await api.gate;
        const now=Date.now();
        for(const id of ids){
          const q=api.quotes[id]; if(!q)continue;
          if(!(now>=(q.retryAt||0) && (q.refreshNeeded || now>=q.nextRevalidateAt)))continue;
          api.fetches=(api.fetches||0)+1;
          if(api.refreshMode==='fail'){Object.assign(q,{refreshStatus:'failed',refreshNeeded:true,eligibleUntil:0,nextRevalidateAt:0,retryAt:now+5000});continue;}
          if(api.nextQuotes?.[id])q.price=api.nextQuotes[id];
          const until=Math.min(now+60000,(api.feedPublishedAt??now)+30*60000);
          Object.assign(q,{refreshStatus:'ok',refreshNeeded:false,nextRevalidateAt:now+60000,retryAt:0,eligibleUntil:until>now?until:0});
        }
        return {};
      };
      const readCachedPlayerPrice=id=>api.quotes[id] || null;
      const showToast=toast=>api.toasts.push(toast),log=()=>{};
      const clearPlayersSnapshotCache=()=>{},rememberRecentConceptPurchaseDefinition=()=>{};
      const markInventoryUncertain=()=>{},evictConfirmedEaItems=()=>{},INVENTORY_SOURCES=[],readSubmittedFieldItems=()=>[];
      const toPlainPlayer=(item,options)=>({...item,...options});
      const resolvePositionNameForSolver=()=>null;
      ${helpers}
      ${region}
      api.state=conceptBuyerState;
      api.receipts=()=>callPurchaseReceiptBridge({action:'list',contextKey:getPriceActionContext().key});
      api.complete=scope=>window.services.SBC.submitChallenge({id:scope,setId:'fixture-set'});
      api.open=async({players,market,quotes={},scope=++api.scope})=>{
        api.market=market.map((row,index)=>({...row,id:'item-'+row.tradeId,
          _auction:{tradeId:row.tradeId,secondsRemaining:1800}}));
        api.quotes=Object.fromEntries(Object.entries(quotes).map(([id,price])=>[id,{
          price,availability:'available',eligibleUntil:Date.now()+60000,nextRevalidateAt:Date.now()+60000,refreshNeeded:false,retryAt:0,
          snapshotGeneration:'fixture-generation'}]));
        api.bids=[];api.searches=[];api.clears=0;api.bidMode='success';api.searchMode='success';
        api.nextQuotes=null;api.refreshMode='ok';api.gate=null;api.feedPublishedAt=null;api.fetches=0;
        window.acceptanceCoins=48250;
        currentChallenge={id:scope,setId:'fixture-set',squad:{getFieldPlayers:()=>players.map((player,index)=>({index,item:{
          ...player,concept:true,position:'CM',id:'concept-'+player.definitionId}}))}};
        await openConceptBuyerOverlay(currentChallenge);
      };
      // Time passes beyond the feed's eligibility and revalidation windows.
      api.expire=({revalidate=true}={})=>{for(const row of api.state.rows)row.referenceEligibleUntil=0;
        for(const q of Object.values(api.quotes)){q.eligibleUntil=0;if(revalidate)q.nextRevalidateAt=0;}};
      api.hold=()=>{api.gate=new Promise(resolve=>{api.release=()=>{api.gate=null;resolve();};});};
      window.buyerAcceptance=api;
    })()`);
    const open = config => page.evaluate(config => window.buyerAcceptance.open(config),config);
    const row = id => page.locator(`.eacb-row[data-definition-id="${id}"]`);
    const idle = () => page.waitForFunction(() => !window.buyerAcceptance.state.buying && !window.buyerAcceptance.state.checking);
    const buy = () => page.locator('[data-action="start-buying"]').click();
    // Stop ignores clicks in the first moments of a run (double-click protection); wait that out.
    const stopBuying = async () => {
      await page.waitForFunction(() => Date.now() - (window.buyerAcceptance.state.runStartedAt || 0) >= 450);
      await page.getByRole('button',{name:'Stop buying',exact:true}).click();
    };
    // Poll instead of fixed sleeps: commits and renders can lag under parallel load.
    const eventually = async (check, timeout = 3000) => {
      const end = Date.now() + timeout;
      for (;;) { try { return await check(); } catch (error) { if (Date.now() > end) throw error; await page.waitForTimeout(25); } }
    };
    const maxValue = (id, value) => eventually(async () => assert.equal(await row(id).getByRole('spinbutton').inputValue(), value));
    const overlaps = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
    const alice={definitionId:27,name:'Alice Test'}, bob={definitionId:28,name:'Bob Test'};
    const auction=(definitionId,buyNowPrice,tradeId)=>({definitionId,buyNowPrice,tradeId});

    await open({players:[alice,bob],quotes:{27:1000,28:1000},market:[auction(27,900,'cheap-a'),auction(28,1300,'higher-b')]});
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,100');
    await page.getByRole('radio',{name:'+0%'}).click();
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,000');
    await row(27).getByRole('spinbutton').fill('750'); await row(27).getByRole('spinbutton').press('Tab');
    await page.getByRole('radio',{name:'+15%'}).click();
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'750');
    assert.equal(await row(28).getByRole('spinbutton').inputValue(),'1,100');
    assert.match(await row(27).innerText(),/Custom/);
    await row(27).getByRole('button',{name:/max is custom. Reset to 1,100/}).click();
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,100');
    await row(27).getByRole('spinbutton').fill('1.2k'); await row(27).getByRole('spinbutton').press('Enter');
    await maxValue(27,'1,200');
    await row(27).getByRole('spinbutton').press('ArrowUp');
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,300');
    await row(27).getByRole('spinbutton').press('Escape');
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,100');
    await row(27).getByRole('spinbutton').fill('abc'); await row(27).getByRole('spinbutton').press('Tab');
    await eventually(async () => assert.match(await row(27).innerText(),/Not a price/));
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),false);
    await row(27).getByRole('spinbutton').focus(); await row(27).getByRole('spinbutton').press('Escape');
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    await page.screenshot({path:path.join(artifacts,'allowance.png')});
    report.checks.push('Allowance radios, custom maxima, reset, typed/arrow edits, invalid input and Esc undo preserve ownership');

    // The expected price stops being current after about a minute. Changing the allowance or resetting
    // a custom max must still use it (Buy re-confirms), never blank every max.
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'expired-allowance')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.nextQuotes={27:1000};api.expire();});
    await page.getByRole('radio',{name:'+0%'}).click();
    await maxValue(27,'1,000');
    assert.doesNotMatch(await row(27).innerText(),/No expected price/);
    assert.match(await page.locator('[data-stat="max"]').innerText(),/1,000/);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].priceLimitOrigin),'reference');
    await row(27).getByRole('spinbutton').fill('750'); await row(27).getByRole('spinbutton').press('Tab');
    await maxValue(27,'750');
    await row(27).getByRole('button',{name:/max is custom. Reset to 1,000/}).click();
    await maxValue(27,'1,000');
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].priceLimitOrigin),'reference');
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.fetches),1);
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900]);
    report.checks.push('After the expected price expires, allowance changes and Reset keep an automatic max that Buy re-confirms');

    // A double-click on Buy must not land on the Stop button that replaces it.
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'double-click')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.expire();api.hold();});
    await page.locator('[data-action="start-buying"]').dblclick();
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.stopping),false);
    await page.evaluate(()=>window.buyerAcceptance.release()); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.doesNotMatch(await page.locator('.eacb-msg').innerText(),/Stopped/);
    report.checks.push('Double-clicking Buy starts one run and does not stop it');

    // Buy pressed after the price feed's eligibility window: re-confirm instead of treating every max as unset.
    await open({players:[alice,bob],quotes:{27:1000,28:1000},market:[auction(27,900,'stale-a'),auction(28,900,'stale-b')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.nextQuotes={27:1000,28:800};api.expire();});
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.equal(await row(28).getByRole('spinbutton').inputValue(),'850');
    assert.match(await row(28).innerText(),/Raise max to 900/);
    assert.match(await row(28).innerText(),/cheapest listing is 900, 50 over your max/);
    assert.match(await row(28).innerText(),/Lowered from 1,100/);
    assert.match(await row(28).locator('.eacb-maxbox').getAttribute('title'),/Lowered from 1,100 when you pressed Buy/);
    assert.match(await page.locator('.eacb-msg').innerText(),/A newer expected price lowered 1 max/);
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900]);
    await open({players:[bob,bob,bob],quotes:{28:1000},market:[]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.nextQuotes={28:800};api.expire();});
    await buy(); await idle();
    assert.match(await page.locator('.eacb-msg').innerText(),/A newer expected price lowered 1 max\./);
    report.checks.push('Stale expected prices are re-confirmed at Buy; a newer lower price lowers the max and says so, once per player');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,1200,'higher-ref')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.nextQuotes={27:1500};api.expire();});
    await buy(); await idle();
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,100');
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[]);
    assert.match(await row(27).innerText(),/Kept from earlier price/);
    assert.match(await row(27).innerText(),/Raise max to 1,200/);
    assert.match(await row(27).locator('.eacb-maxbox').getAttribute('title'),/Kept at 1,100 from the earlier expected price 1,000\. The newer expected price is 1,500/);
    assert.doesNotMatch(await row(27).locator('.eacb-maxbox').getAttribute('title'),/rounded down/);
    report.checks.push('A newer higher expected price leaves the shown max untouched and explains why');

    for (const mode of ['fail','old-feed','not-revalidated']) {
      await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'unconfirmed-'+mode)]});
      await page.evaluate(mode=>{const api=window.buyerAcceptance;
        if(mode==='fail')api.refreshMode='fail';
        if(mode==='old-feed')api.feedPublishedAt=Date.now()-31*60000;
        api.expire({revalidate:mode!=='not-revalidated'});},mode);
      await buy(); await idle();
      const text=await row(27).innerText();
      assert.equal(text.match(/Price not confirmed/g)?.length,1,mode);
      assert.match(text,/Max on hold until the expected price is rechecked: press Try Alice Test again, or type a max\./,mode);
      assert.doesNotMatch(text,/Ready to buy/,mode);
      assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0,mode);
      assert.equal(await page.evaluate(()=>window.buyerAcceptance.searches.length),0,mode);
      assert.equal(await page.evaluate(()=>window.buyerAcceptance.fetches),mode==='not-revalidated'?0:1,mode);
      assert.match(await page.locator('[data-action="start-buying"]').innerText(),/Try Alice Test again/,mode);
      assert.match(await page.locator('.eacb-counts').innerText(),/1 price not confirmed/,mode);
      if(mode==='fail'){
        // Pressing again inside the service's retry window still answers visibly.
        await buy(); await idle();
        assert.match(await page.locator('.eacb-msg').innerText(),/The price service asked us to wait\. Try again in \d+ s\./);
        assert.equal(await page.evaluate(()=>window.buyerAcceptance.fetches),1);
        // 3. Nothing in the row overlaps, at the widest and narrowest supported widths.
        await row(27).getByRole('spinbutton').fill('1,5k'); await row(27).getByRole('spinbutton').press('Tab');
        await eventually(async()=>assert.match(await row(27).innerText(),/Ambiguous/));
        for(const size of [{width:1440,height:900},{width:1024,height:768}]){
          await page.setViewportSize(size);
          const note=await row(27).locator('.eacb-maxnote').boundingBox(), why=await row(27).locator('.eacb-why').boundingBox();
          const cells=await row(27).locator('[role="cell"]').evaluateAll(nodes=>nodes.map(node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};}));
          assert.ok(note && why && !overlaps(note,why),'max note overlaps the reason line at '+size.width);
          assert.ok(cells.every(cell=>!overlaps(cell,why)),'a cell overlaps the reason line at '+size.width);
          await page.screenshot({path:path.join(artifacts,`confirm-row-${size.width}.png`)});
        }
        await page.setViewportSize({width:1440,height:900});
        await row(27).getByRole('spinbutton').focus(); await row(27).getByRole('spinbutton').press('Escape');
      }
    }
    // Once the feed can be confirmed again, Buy recovers without reopening.
    await page.evaluate(()=>{const api=window.buyerAcceptance;for(const q of Object.values(api.quotes)){q.retryAt=0;q.nextRevalidateAt=0;}});
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900]);
    report.checks.push('Failed, too-old and not-yet-revalidated expected prices show "Price not confirmed", never buy or search, and recover on a later Buy');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'stop-confirm')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.expire();api.hold();});
    await buy();
    await page.waitForFunction(()=>/Confirming expected prices/.test(document.querySelector('.eacb-msg')?.textContent||''));
    await stopBuying(); await idle();
    assert.match(await page.locator('.eacb-msg').innerText(),/Stopped\. Nothing was bought\./);
    await page.evaluate(()=>window.buyerAcceptance.release()); await page.waitForTimeout(50);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.buying),false);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length + window.buyerAcceptance.searches.length),0);
    report.checks.push('Stop during expected-price confirmation ends the run at once, before the price feed answers');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'persona-confirm')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.expire();api.hold();});
    await buy();
    await page.waitForFunction(()=>/Confirming expected prices/.test(document.querySelector('.eacb-msg')?.textContent||''));
    await page.evaluate(()=>{window.acceptancePersona={id:'buyer-console-b',isPC:false};});
    await page.waitForFunction(()=>!window.buyerAcceptance.state.buying,null,{timeout:2000});
    assert.match(await page.locator('.eacb-msg').innerText(),/The account changed, so buying stopped/);
    await page.evaluate(()=>window.buyerAcceptance.release()); await page.waitForTimeout(50);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length + window.buyerAcceptance.searches.length),0);
    await page.evaluate(()=>{window.acceptancePersona={id:'buyer-console-a',isPC:false};});
    report.checks.push('Switching account during confirmation ends the run without waiting for the price feed');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'close-confirm')]});
    await page.evaluate(()=>{const api=window.buyerAcceptance;api.expire();api.hold();});
    await buy();
    await page.waitForFunction(()=>/Confirming expected prices/.test(document.querySelector('.eacb-msg')?.textContent||''));
    await page.locator('.eacb-icon-btn[data-action="close"]').click();
    await page.waitForFunction(()=>!document.querySelector('#ea-data-concept-buyer-overlay'));
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.closeAfterStop),false);
    await page.evaluate(()=>window.buyerAcceptance.release()); await page.waitForTimeout(50);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length + window.buyerAcceptance.searches.length),0);
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'after-close')]});
    await row(27).getByRole('button',{name:"Check Alice Test's price",exact:true}).click(); await idle();
    assert.equal(await page.locator('#ea-data-concept-buyer-overlay').count(),1);
    report.checks.push('Close during confirmation closes at once and a later check does not close the dialog by itself');

    await open({players:[alice],quotes:{27:60000},market:[]});
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),false);
    assert.match(await page.locator('[data-stat="coins"]').innerText(),/48,250[\s\S]*11,750 short of likely cost/);
    assert.match(await page.locator('.eacb-msg').innerText(),/You need 11,750 more coins for the likely cost/);
    await page.evaluate(()=>{window.acceptanceCoins=70000;});
    await row(27).getByRole('checkbox').uncheck(); await row(27).getByRole('checkbox').check();
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    report.checks.push('Buy is blocked while your coins are below the likely cost');

    await open({players:[alice],quotes:{27:1000},market:[]});
    const maxInput=row(27).getByRole('spinbutton');
    for (const [typed,shown] of [['1.2k','1,200'],['1200','1,200'],['1,500','1,500'],['2.5K','2,500'],['1.5k','1,500'],['15m','15,000,000']]) {
      await maxInput.fill(typed); await maxInput.press('Tab');
      await maxValue(27,shown);
    }
    for (const [typed,shown,message] of [['0','200',/lowest possible max is 200/],['999m','15,000,000',/highest possible max is 15,000,000/]]) {
      await maxInput.fill(typed); await maxInput.press('Tab');
      await maxValue(27,shown);
      assert.match(await page.locator('.eacb-msg').innerText(),message,typed);
    }
    for (const [typed,label] of [['1,5k','Ambiguous'],['1.500','Ambiguous'],['1.500k','Ambiguous'],['1,500k','Ambiguous'],['12.500','Ambiguous'],['1,5','Ambiguous'],['1.5','Whole coins only']]) {
      await maxInput.fill(typed); await maxInput.press('Tab');
      await eventually(async()=>assert.match(await row(27).innerText(),new RegExp(label),typed));
      assert.equal(await maxInput.inputValue(),typed,typed);
      assert.match(await page.locator('.eacb-msg').innerText(),/write 1500, 1,500 or 1\.5k \(dot only before k or m\)/,typed);
      assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),false,typed);
      assert.match(await maxInput.getAttribute('aria-describedby'),/eacb-maxnote-27/,typed);
      await maxInput.focus(); await maxInput.press('Escape');
      assert.equal(await maxInput.inputValue(),'15,000,000',typed);
    }
    await maxInput.fill('abc'); await maxInput.press('Tab');
    await eventually(async()=>assert.match(await row(27).innerText(),/Not a price/));
    report.checks.push('Max input accepts 1.2k, 1200 and 1,500, clamps 0 and 999m with a message, and refuses 1,5k / 1.500 / 1.500k / 1.5 with a linked explanation');

    // Reopen with default 10%, then Buy directly, without Check.
    await open({players:[alice,bob],quotes:{27:1000,28:1000},market:[auction(27,900,'cheap-a2'),auction(28,1300,'higher-b2')]});
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.match(await row(28).innerText(),/Raise max to 1,300/);
    assert.match(await row(28).innerText(),/cheapest listing is 1,300, 200 over your max/);
    assert.equal(await row(28).getByRole('spinbutton').inputValue(),'1,100');
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900]);
    await page.screenshot({path:path.join(artifacts,'mixed-selection.png')});
    report.checks.push('Buy without prior Check buys cheaper cards and leaves higher exceptions for review');
    await row(28).getByRole('button',{name:'Raise max to 1,300',exact:true}).click();
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),1);
    assert.match(await row(28).innerText(),/Ready to buy/);
    await buy(); await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900,1300]);
    report.checks.push('Concrete higher-limit approval authorizes only its displayed maximum');

    await open({players:[alice],quotes:{27:2400},market:[auction(27,2400,'race-a'),auction(27,2400,'race-b'),
      auction(27,2400,'race-c'),auction(27,2500,'race-next'),auction(27,2700,'race-over-cap')]});
    await page.evaluate(()=>{window.buyerAcceptance.bidMode='competing'});
    await buy();await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[2400,2400,2500]);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.clears),3);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].maxBuyPrice),2600);
    assert.match(await row(27).innerText(),/Paid\s+2,500/);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].acquisition.lostBids),2);
    const criteria=await page.evaluate(()=>window.buyerAcceptance.searches);
    assert.ok(criteria.every(c=>c.start===0 && c.minBuy===0 && c.maxBuy===2600));
    assert.notEqual(criteria[0].minBid,criteria[1].minBid);
    await page.screenshot({path:path.join(artifacts,'lost-bid-tier-recovery.png')});
    report.checks.push('Repeated 2400 losses advance to an observed 2500 listing under the frozen 2600 maximum');

    await open({players:[alice],quotes:{27:2400},market:[2400,2500].flatMap(price=>
      Array.from({length:8},(_,i)=>auction(27,price,'contested-'+price+'-'+i)))});
    await page.evaluate(()=>{window.buyerAcceptance.bidMode='competing-all'});
    await buy();await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[2400,2400,2500,2500,2400,2500]);
    assert.match(await row(27).innerText(),/Not bought/);
    assert.match(await row(27).innerText(),/Someone beat you to 6 listings in a row/);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].status),'Search limit reached');
    await page.screenshot({path:path.join(artifacts,'contested.png')});
    report.checks.push('Fully contested tiers balance losses and finish with an explicit search-limit message');

    await open({players:[alice,alice,alice],quotes:{27:1000},market:[auction(27,1000,'qty-only')]});
    await row(27).getByRole('button',{name:"Check Alice Test's price",exact:true}).click(); await idle();
    const partialCell=await row(27).locator('.eacb-price').innerText();
    assert.match(partialCell,/1,000[\s\S]*1 of 3 listed/);
    assert.doesNotMatch(partialCell,/for 3|under expected|over expected/);
    assert.match(await page.locator('[data-stat="expected"]').innerText(),/1,000[\s\S]*2 cards not listed, not counted/);
    assert.match(await row(27).innerText(),/Only 1 of the 3 you need is listed right now/);
    report.checks.push('A partly listed quantity shows only listed cards, never a price "for 3" from one listing');

    await open({players:[alice,alice,alice],quotes:{27:1000},market:[
      auction(27,1000,'qty-a'),auction(27,1100,'qty-b'),auction(27,1300,'qty-c')]});
    assert.equal(await page.locator('.eacb-row').count(),1);
    await row(27).getByRole('button',{name:"Check Alice Test's price",exact:true}).click(); await idle();
    assert.match(await row(27).innerText(),/3,400/);
    assert.match(await row(27).innerText(),/3,000\s*for 3[\s\S]*3,400[\s\S]*highest 1,300/);
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1,100');
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    for(const size of [{width:1440,height:900},{width:1280,height:720},{width:1024,height:768}]){
      await page.setViewportSize(size);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      const box=await page.locator('.eacb-modal').boundingBox();
      assert.ok(box.x>=0 && box.x+box.width<=size.width+1);
      await page.screenshot({path:path.join(artifacts,`quantity-${size.width}.png`)});
    }
    await row(27).getByRole('spinbutton').fill('1300'); await row(27).getByRole('spinbutton').press('Tab');
    await maxValue(27,'1,300');
    await buy(); await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[1000,1100,1300]);
    assert.equal(new Set(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.tradeId))).size,3);
    report.checks.push('Grouped quantities show one-page basket estimates and buy distinct auctions');
    report.checks.push('1440, 1280 and 1024 widths retain controls');

    await open({players:[alice],quotes:{},market:[auction(27,1500,'no-reference')]});
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    await buy(); await idle(); assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    assert.match(await row(27).innerText(),/no expected price for Alice Test/);
    assert.match(await row(27).innerText(),/Raise max to 1,500/);
    report.checks.push('Missing reference permits Buy discovery while requiring an explicit maximum');
    assert.equal(await page.locator('.eacb-rows [role="row"] > :not([role="cell"]):not([aria-hidden="true"])').count(),0);
    assert.match(await row(27).locator('.eacb-status .eacb-sr').innerText(),/no expected price for Alice Test/);
    report.checks.push('Rows own only cells; the reason line is read from the Status cell');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'stop-read')]});
    await page.evaluate(()=>{window.buyerAcceptance.searchMode='delayed'});
    await buy();
    await page.waitForFunction(()=>window.buyerAcceptance.lateSearch);
    await stopBuying(); await idle();
    await page.evaluate(()=>window.buyerAcceptance.lateSearch());
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    report.checks.push('Stop detaches an outstanding search and prevents late bidding');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'uncertain-bid')],scope:'uncertain-case'});
    await page.evaluate(()=>{window.buyerAcceptance.bidMode='delayed'});
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Purchase outcome unknown/);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),1);
    const pending=await worker.evaluate(async()=> (await chrome.storage.local.get('eaData.conceptPurchaseReceipts.v1'))['eaData.conceptPurchaseReceipts.v1'].receipts.filter(r=>r.status==='pending'));
    assert.equal(pending.length,1);
    await page.screenshot({path:path.join(artifacts,'unknown-purchase.png')});
    await page.locator('[data-action="close"]').last().click();
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'replacement')],scope:'uncertain-case'});
    assert.match(await row(27).innerText(),/Purchase outcome unknown/);
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),false);
    await page.evaluate(()=>window.buyerAcceptance.lateBid());
    await page.waitForFunction(async()=> (await window.buyerAcceptance.receipts()).every(receipt=>receipt.status!=='pending'));
    await page.getByRole('button',{name:'Check purchase status',exact:true}).click();
    await page.waitForFunction(()=>window.buyerAcceptance.state.rows[0].status==='Bought');
    report.checks.push('Real extension receipts survive reopening, block duplicates and accept late definitive results');

    await page.locator('[data-action="close"]').last().click();
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'after-confirmation')],scope:'uncertain-case'});
    assert.match(await row(27).innerText(),/Bought/);
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),false);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    report.checks.push('Confirmation before reopening keeps the original occurrence non-buyable');
    await page.evaluate(()=>{window.buyerAcceptance.complete('uncertain-case')});
    await page.waitForFunction(async()=> (await window.buyerAcceptance.receipts()).find(receipt=>receipt.tradeId==='uncertain-bid')?.status==='consumed');
    await page.locator('[data-action="close"]').last().click();
    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'next-cycle')],scope:'uncertain-case'});
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    report.checks.push('Definitive native SBC submission closes the old allocation and permits the next repeat cycle');

    await open({players:[bob],quotes:{28:1000},market:[auction(28,900,'late-rejection')]});
    await page.evaluate(()=>{window.buyerAcceptance.bidMode='delayed'});
    await buy();await idle();assert.match(await row(28).innerText(),/Purchase outcome unknown/);
    await page.evaluate(()=>window.buyerAcceptance.lateBid(false));
    await page.waitForFunction(async()=> (await window.buyerAcceptance.receipts()).find(receipt=>receipt.tradeId==='late-rejection')?.status==='rejected');
    await page.getByRole('button',{name:'Check purchase status',exact:true}).click();
    await page.waitForFunction(()=>window.buyerAcceptance.state.rows[0].status==='Ready');
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    report.checks.push('A late definitive rejection restores buying through Check purchase status without reopening');

    await page.locator('[data-action="close"]').last().click();
    await page.locator('#launcher').focus();
    await open({players:[bob],quotes:{28:1000},market:[]});
    await page.locator('[data-action="start-buying"]').focus(); await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('aria-label')),'Close');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'launcher');
    report.checks.push('Keyboard focus wraps within the dialog and returns on Escape');
    assert.deepEqual(report.pageErrors,[]);
    report.status='passed';
  } catch(error){
    report.status='failed';report.error=error.stack;
    if(page)report.recovery=await page.evaluate(async()=>({
      rows:window.buyerAcceptance?.state.rows.map(({id,ownerId,receiptId,status})=>({id,ownerId,receiptId,status})),
      receipts:await window.buyerAcceptance?.receipts(),
    })).catch(()=>null);
    throw error;
  }
  finally{
    fs.writeFileSync(path.join(artifacts,'acceptance.json'),JSON.stringify(report,null,2));
    await context.close(); console.log(JSON.stringify(report,null,2));
  }
})().catch(error=>{console.error(error.message);process.exitCode=1});
