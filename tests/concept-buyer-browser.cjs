// Real extension bridge/storage with synthetic EA auctions. No signed-in account.
// Production buyer functions and CSS are used unchanged except pacing/deadline
// constants and the unrelated post-purchase challenge refresh.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
(async () => {
  const version = JSON.parse(fs.readFileSync('manifest.json')).version;
  const bundle = path.resolve(`artifacts/autopilotsbc-fc27-${version}`);
  const artifacts = path.resolve(`artifacts/concept-buyer-browser-${version}`);
  fs.mkdirSync(artifacts, { recursive: true });
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(artifacts, 'profile-')), {
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${bundle}`, `--load-extension=${bundle}`],
  });
  const report = { version, checks: [], pageErrors: [], fixture: 'Synthetic exact-card auctions; real content/worker receipt bridge. No live EA trades.' };
  let page;
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(async () => { await chrome.storage.local.remove('eaData.conceptPurchaseReceipts.v1'); });
    page = await context.newPage();
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await context.route('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/**', route => route.fulfill({
      contentType:'text/html', body:`<!doctype html><meta charset="utf-8"><title>Concept buyer acceptance</title>
      <style>body{background:#181e24;color:#eee;font-family:Arial}button,input,select{font:inherit}</style>
      <button id="launcher">Open buyer</button><script>
      window.acceptancePersona={id:'buyer-console-a',isPC:false};
      window.services={User:{getUser:()=>({id:'buyer-acceptance',getSelectedPersona:()=>window.acceptancePersona})}};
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
    const helpers=['readNumeric','formatCoins','getAuctionBuyNowPrice','getPricePlatform','getPriceActionContext',
      'isPriceActionContextCurrent','sanitizeDisplayText','escapeHtml','isPlainObject','unwrapObservablePayload',
      'resolveItemPileEnum','callPurchaseReceiptBridge'].map(extract).join('\n');
    await page.evaluate(`(() => {
      let priceActionPersona=null,priceActionKey=null,priceActionEpoch=0,currentChallenge=null;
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
      const requestPlayerPricesForIds=async()=>({});
      const readCachedPlayerPrice=id=>api.quotes[id] || null;
      const showToast=toast=>api.toasts.push(toast),log=()=>{};
      const clearPlayersSnapshotCache=()=>{},rememberRecentConceptPurchaseDefinition=()=>{};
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
          price,availability:'available',eligibleUntil:Date.now()+60000,snapshotGeneration:'fixture-generation'}]));
        api.bids=[];api.searches=[];api.clears=0;api.bidMode='success';api.searchMode='success';
        currentChallenge={id:scope,setId:'fixture-set',squad:{getFieldPlayers:()=>players.map((player,index)=>({index,item:{
          ...player,concept:true,position:'CM',id:'concept-'+player.definitionId}}))}};
        await openConceptBuyerOverlay(currentChallenge);
      };
      window.buyerAcceptance=api;
    })()`);
    const open = config => page.evaluate(config => window.buyerAcceptance.open(config),config);
    const row = id => page.locator(`tr[data-definition-id="${id}"]`);
    const idle = () => page.waitForFunction(() => !window.buyerAcceptance.state.buying && !window.buyerAcceptance.state.checking);
    const buy = () => page.locator('[data-action="start-buying"]').click();
    const alice={definitionId:27,name:'Alice Test'}, bob={definitionId:28,name:'Bob Test'};
    const auction=(definitionId,buyNowPrice,tradeId)=>({definitionId,buyNowPrice,tradeId});

    await open({players:[alice,bob],quotes:{27:1000,28:1000},market:[auction(27,900,'cheap-a'),auction(28,1300,'higher-b')]});
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1100');
    await page.getByRole('combobox',{name:'Session price allowance'}).selectOption('0');
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1000');
    await row(27).getByRole('spinbutton').fill('750'); await row(27).getByRole('spinbutton').press('Tab');
    await page.getByRole('combobox',{name:'Session price allowance'}).selectOption('custom');
    await page.getByRole('spinbutton',{name:'Custom price allowance percent'}).fill('20');
    await page.getByRole('spinbutton',{name:'Custom price allowance percent'}).press('Tab');
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'750');
    assert.equal(await row(28).getByRole('spinbutton').inputValue(),'1200');
    report.checks.push('Session 0%, custom allowance and manual maxima preserve ownership');

    // Reopen with default 10%, then Buy directly, without Check.
    await open({players:[alice,bob],quotes:{27:1000,28:1000},market:[auction(27,900,'cheap-a2'),auction(28,1300,'higher-b2')]});
    await buy(); await idle();
    assert.match(await row(27).innerText(),/Bought/);
    assert.match(await row(28).innerText(),/Needs approval/);
    assert.equal(await row(28).getByRole('spinbutton').inputValue(),'1100');
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900]);
    await page.screenshot({path:path.join(artifacts,'mixed-selection.png')});
    report.checks.push('Buy without prior Check buys cheaper cards and leaves higher exceptions for review');
    await row(28).getByRole('button',{name:'Buy up to 1,300 each',exact:true}).click(); await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[900,1300]);
    report.checks.push('Concrete higher-limit approval authorizes only its displayed maximum');

    await open({players:[alice],quotes:{27:2400},market:[auction(27,2400,'race-a'),auction(27,2400,'race-b'),
      auction(27,2400,'race-c'),auction(27,2500,'race-next'),auction(27,2700,'race-over-cap')]});
    await page.evaluate(()=>{window.buyerAcceptance.bidMode='competing'});
    await buy();await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[2400,2400,2500]);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.clears),3);
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.state.rows[0].maxBuyPrice),2600);
    assert.match(await row(27).innerText(),/3 searches.*2 lost bids/s);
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
    assert.match(await row(27).innerText(),/Search limit reached/);
    assert.match(await row(27).innerText(),/6 searches.*6 lost bids/s);
    report.checks.push('Fully contested tiers balance losses and finish with an explicit search-limit message');

    await open({players:[alice,alice,alice],quotes:{27:1000},market:[
      auction(27,1000,'qty-a'),auction(27,1100,'qty-b'),auction(27,1300,'qty-c')]});
    assert.equal(await page.locator('.ea-data-concept-buyer-table tbody tr').count(),1);
    await row(27).getByRole('button',{name:'Check price',exact:true}).click(); await idle();
    assert.match(await row(27).innerText(),/3\/3 seen/);
    assert.match(await row(27).innerText(),/Observed basket 3,400/);
    assert.equal(await row(27).getByRole('spinbutton').inputValue(),'1100');
    assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    await row(27).locator('summary').click();
    for(const size of [{width:1440,height:900},{width:1280,height:720},{width:1024,height:768}]){
      await page.setViewportSize(size);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      const box=await page.locator('.ea-data-concept-buyer-modal').boundingBox();
      assert.ok(box.x>=0 && box.x+box.width<=size.width+1);
      await page.screenshot({path:path.join(artifacts,`quantity-${size.width}.png`)});
    }
    await row(27).getByRole('spinbutton').fill('1300'); await row(27).getByRole('spinbutton').press('Tab');
    assert.equal(await row(27).locator('details').evaluate(e=>e.open),true);
    await buy(); await idle();
    assert.deepEqual(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.amount)),[1000,1100,1300]);
    assert.equal(new Set(await page.evaluate(()=>window.buyerAcceptance.bids.map(b=>b.tradeId))).size,3);
    report.checks.push('Grouped quantities show one-page basket estimates and buy distinct auctions');
    report.checks.push('1440, 1280 and 1024 widths retain controls; expanded occurrences survive rerenders');

    await open({players:[alice],quotes:{},market:[auction(27,1500,'no-reference')]});
    assert.equal(await page.locator('[data-action="start-buying"]').isEnabled(),true);
    await buy(); await idle(); assert.equal(await page.evaluate(()=>window.buyerAcceptance.bids.length),0);
    assert.match(await row(27).innerText(),/Needs approval/);
    report.checks.push('Missing reference permits Buy discovery while requiring an explicit maximum');

    await open({players:[alice],quotes:{27:1000},market:[auction(27,900,'stop-read')]});
    await page.evaluate(()=>{window.buyerAcceptance.searchMode='delayed'});
    await buy();
    await page.waitForFunction(()=>window.buyerAcceptance.lateSearch);
    await page.getByRole('button',{name:'Stop',exact:true}).click(); await idle();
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
