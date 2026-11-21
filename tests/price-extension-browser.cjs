// Real unpacked extension acceptance. No signed-in EA session is used or changed.
// PLAYWRIGHT_MODULE_PATH and PLAYWRIGHT_CHROMIUM_EXECUTABLE may select local tools.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const version = JSON.parse(fs.readFileSync('manifest.json')).version;
  const bundle = path.resolve(`artifacts/autopilotsbc-fc27-${version}`);
  const artifacts = path.resolve(`artifacts/price-production-browser-${version}`);
  fs.mkdirSync(artifacts, { recursive: true });
  const context = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(artifacts, 'profile-')), {
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: [`--disable-extensions-except=${bundle}`, `--load-extension=${bundle}`],
  });
  const report = { version, checks: [], providerRequests: [], pageErrors: [] };
  try {
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    report.workerUrl = worker.url();
    context.on('request', request => {
      if (request.url().startsWith('https://r2.fut.gg/')) report.providerRequests.push(request.url());
    });
    const page = await context.newPage();
    page.on('pageerror', error => report.pageErrors.push(error.message));
    await context.route('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/**', route => route.fulfill({
      contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><title>Price bridge acceptance</title>
      <div id="price-output"></div><script>
      window.acceptancePersona = {id:'console-a', isPC:false};
      window.services = {User:{getUser:()=>({id:'acceptance',getSelectedPersona:()=>window.acceptancePersona})}};
      </script>`,
    }));
    await page.goto('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/');
    await page.waitForFunction(() => typeof window.eaData?.getPlayerPriceReferences === 'function', { timeout: 15000 });
    report.checks.push('Packaged content script and page runtime bootstrapped');
    const consoleResult = await page.evaluate(() => window.eaData.getPlayerPriceReferences(['231747', '239085']));
    report.console = consoleResult;
    assert.equal(consoleResult.errorCount, 0, 'Actual extension-origin provider requests must succeed');
    assert.ok(consoleResult.prices['239085'].price > 0);
    report.checks.push('Live console quotes crossed the actual page/content/worker bridge');
    const beforeWarm = report.providerRequests.length;
    await page.evaluate(() => window.eaData.getPlayerPriceReferences(['239085']));
    assert.equal(report.providerRequests.length, beforeWarm);
    report.checks.push('Warm page demand made no provider request');
    await page.evaluate(() => { window.acceptancePersona = {id:'pc-a',isPC:true}; });
    const pcResult = await page.evaluate(() => window.eaData.getPlayerPriceReferences(['239085']));
    report.pc = pcResult;
    assert.equal(pcResult.prices['239085'].platform, 'pc');
    assert.ok(pcResult.prices['239085'].price > 0);
    report.checks.push('PC persona used a distinct live market snapshot');
    const recordKeys = await worker.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('eaData.prices.v1.')));
    assert.equal(recordKeys.length, 2);
    report.checks.push('Both validated market snapshots persisted in real extension storage');
    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable');
    await cdp.send('ServiceWorker.stopAllWorkers');
    const beforeRestart = report.providerRequests.length;
    // Bypass the page projection, exercising worker wakeup and storage hydration.
    const restored = await page.evaluate(() => new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { window.removeEventListener('message', listener); reject(Error('Worker restart response timed out')); }, 25000);
      const listener = event => {
        if (event.data?.type !== 'EA_DATA_PRICE_RESPONSE' || event.data.requestId !== requestId) return;
        clearTimeout(timer); window.removeEventListener('message', listener); resolve(event.data);
      };
      window.addEventListener('message', listener);
      window.postMessage({type:'EA_DATA_PRICE_REQUEST',requestId,ids:['239085'],platform:'pc',operation:'read',source:'ea-data-bridge'}, '*');
    }));
    assert.equal(restored.ok, true);
    assert.equal(restored.data.prices['239085'].price, pcResult.prices['239085'].price);
    assert.equal(report.providerRequests.length, beforeRestart);
    report.checks.push('Worker restart served the persisted quote without another blob download');
    const source = fs.readFileSync(path.join(bundle, 'page/ea-data-bridge.js'), 'utf8');
    const functions = ['readNumeric', 'formatCoinAmount', 'getPlayerPriceLabel', 'getPlayerPriceHeatClass', 'appendPricePill'];
    let renderer = '';
    for (const name of functions) {
      const start = source.indexOf(`  const ${name} =`), next = /\n  const /g; next.lastIndex = start + 1;
      assert.ok(start >= 0);
      renderer += source.slice(start, next.exec(source)?.index ?? source.length) + '\n';
    }
    await page.evaluate(`(() => { ${renderer}; window.renderAcceptancePrice = quote => {
      const root = document.getElementById('price-output'); root.replaceChildren(); appendPricePill(root, quote);
    }; })()`);
    await page.evaluate(quote => window.renderAcceptancePrice(quote), pcResult.prices['239085']);
    await page.locator('#price-output').screenshot({ path: path.join(artifacts, 'price-reference.png') });
    assert.match(await page.locator('#price-output').innerText(), /coins · (just now|\d+ (min|hr) ago)/);
    report.checks.push('Packaged price renderer displayed live reference amount and feed age in a browser fixture');
    assert.deepEqual(report.pageErrors, []);
    report.status = 'passed';
  } catch (error) { report.status = 'failed'; report.error = error.stack; throw error; }
  finally {
    fs.writeFileSync(path.join(artifacts, 'acceptance.json'), JSON.stringify(report, null, 2));
    await context.close();
    console.log(JSON.stringify({ status: report.status, checks: report.checks, error: report.error }));
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
