// Isolated unpacked-extension acceptance. The EA page is a local fixture at
// its normal origin; CDN reads are real. No account, purchase or submit calls.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const bundle = path.resolve(process.argv[2] || '');
  assert.ok(process.argv[2] && fs.existsSync(path.join(bundle, 'manifest.json')), 'Provide a staged extension directory');
  const directory = fs.mkdtempSync(path.resolve('artifacts/r2-browser-'));
  const context = await chromium.launchPersistentContext(path.join(directory, 'profile'), {
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: [`--disable-extensions-except=${bundle}`, `--load-extension=${bundle}`],
  });
  const report = { bundle, directory, checks: [], providerRequests: [], errors: [] };
  try {
    context.on('request', request => { if (request.url().startsWith('https://r2.fut.gg/')) report.providerRequests.push(request.url()); });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 15000 });
    report.worker = worker.url();
    await context.route('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/**', route => route.fulfill({
      contentType: 'text/html', body: `<!doctype html><title>R2 acceptance fixture</title><script>
      window.acceptancePersona={id:'console-fixture',isPC:false};
      window.services={User:{getUser:()=>({id:'fixture',getSelectedPersona:()=>window.acceptancePersona})}};
      </script>`,
    }));
    const page = await context.newPage();
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto('https://www.ea.com/ea-sports-fc/ultimate-team/web-app/');
    await page.waitForFunction(() => typeof window.eaData?.getPlayerPriceReferences === 'function');
    const query = (platform, cachedDefinitionIds = []) => page.evaluate(({ platform, cachedDefinitionIds }) => new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { window.removeEventListener('message', listener); reject(Error('Catalogue message timed out')); }, 25000);
      const listener = event => {
        if (event.data?.type !== 'EA_DATA_FUTGG_PLAYERS_RESPONSE' || event.data.requestId !== requestId) return;
        clearTimeout(timer); window.removeEventListener('message', listener); resolve(event.data);
      };
      window.addEventListener('message', listener);
      window.postMessage({ type: 'EA_DATA_FUTGG_PLAYERS_REQUEST', requestId, source: 'ea-data-bridge', payload: {
        operation: 'catalogue', platform, cachedDefinitionIds, limit: 240, requirementsNormalized: [
          { type: 'players_in_squad', count: 11, op: 'exact' }, { type: 'team_rating', count: 85, op: 'min' }],
      } }, '*');
    }), { platform, cachedDefinitionIds });
    const consoleResult = await query('console');
    assert.equal(consoleResult.ok, true); assert.ok(consoleResult.data.rows.length > 0, JSON.stringify(consoleResult.data.diagnostics));
    assert.ok(consoleResult.data.rows.length <= 240);
    assert.ok(consoleResult.data.rows.every(p => p.priceMeta.platform === 'console' && p.solverMarketCost > 0 && p.needsNativeMetadata && p.rarityId == null));
    assert.ok(consoleResult.data.rows.filter(p => p.rating === 85).length >= 11);
    assert.equal(consoleResult.data.solverFamily.family, 'rating_quota');
    assert.ok(consoleResult.data.solverFamily.fingerprint.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(consoleResult.data)) <= 2 * 1024 * 1024);
    report.console = consoleResult.data.diagnostics;
    report.checks.push('Packaged page/content/worker path returned coherent live R2 catalogue and console quotes');
    const beforeWarm = report.providerRequests.length;
    const warm = await query('console'); assert.equal(report.providerRequests.length, beforeWarm);
    assert.equal(warm.data.solverFamily.fingerprint, consoleResult.data.solverFamily.fingerprint);
    const ids = consoleResult.data.rows.map(p => p.definitionId);
    const withCache = await query('console', [...ids, ...Array.from({ length: 1500 - ids.length }, (_, i) => i + 1)]);
    assert.deepEqual(withCache.data.rows.map(p => p.definitionId), ids);
    assert.equal(report.providerRequests.length, beforeWarm);
    assert.ok(Buffer.byteLength(JSON.stringify(withCache.data)) <= 2 * 1024 * 1024);
    report.checks.push('Warm catalogue request used local data without provider calls');
    report.checks.push('Authoritative solver family and bounded cached-extra response survived the packaged message path');
    await page.evaluate(() => { window.acceptancePersona = { id: 'pc-fixture', isPC: true }; });
    const pc = await query('pc'); assert.equal(pc.ok, true); assert.ok(pc.data.rows.length > 0);
    assert.ok(pc.data.rows.every(p => p.priceMeta.platform === 'pc'));
    report.pc = pc.data.diagnostics;
    report.checks.push('PC persona received separate platform quotes with shared catalogue metadata');
    await worker.evaluate(async () => {
      for (let i = 0; i < 50; i++) {
        const saved = await chrome.storage.local.get('eaData.catalogue.v1.27');
        if (saved['eaData.catalogue.v1.27']) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('Catalogue did not persist');
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('ServiceWorker.enable'); await cdp.send('ServiceWorker.stopAllWorkers');
    const beforeRestart = report.providerRequests.length;
    const restored = await query('pc'); assert.equal(restored.ok, true); assert.ok(restored.data.rows.length > 0);
    assert.equal(restored.data.diagnostics.catalogueGeneration, pc.data.diagnostics.catalogueGeneration);
    assert.equal(report.providerRequests.length, beforeRestart);
    report.checks.push('Service-worker restart restored catalogue and quotes from durable extension storage');
    assert.equal(report.errors.length, 0, report.errors.join('\n'));
    report.success = true;
  } catch (error) { report.success = false; report.error = error.stack; process.exitCode = 1; }
  finally {
    fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
    await context.close();
    console.log(JSON.stringify({ success: report.success, checks: report.checks, report: path.join(directory, 'report.json'), error: report.error }, null, 2));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
