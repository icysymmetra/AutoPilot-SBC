import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeFutggPrices, createFutggPriceClient, PRICE_POLICY } from '../page/futgg-prices.js';
import { fixture, verifyFixtures, rawSnapshot, snapshotCandidates } from './solver-contract-support.mjs';

test('R2 fixtures | all frozen files match their independent provenance hashes', () => {
  const data = verifyFixtures(); assert.equal(data.gameYear, 27); assert.ok(data.files.length >= 10);
});
test('R2 identities | metadata columns and both markets share the decoded definition-ID universe', () => {
  const consoleData = rawSnapshot(), pcData = rawSnapshot('pc');
  assert.equal(consoleData.ids.length, 21268);
  assert.equal(new Set(consoleData.ids).size, consoleData.ids.length);
  assert.deepEqual(consoleData.ids, pcData.ids);
  for (const id of consoleData.ids) {
    assert.equal(consoleData.quotes.get(String(id)).definitionId, String(id));
    assert.equal(pcData.quotes.get(String(id)).platform, 'pc');
  }
});
test('R2 markets | console and PC can differ for the same exact definition', () => {
  const consoleData = rawSnapshot(), pcData = rawSnapshot('pc');
  const differing = consoleData.ids.filter(id => consoleData.quotes.get(String(id)).price !== pcData.quotes.get(String(id)).price);
  assert.ok(differing.length > 0);
  for (const id of differing.slice(0, 20)) assert.notEqual(consoleData.quotes.get(String(id)).price, pcData.quotes.get(String(id)).price);
});
test('R2 eligibility | reward-only, missing and unknown quotes do not become purchasable candidates', () => {
  for (const platform of ['console', 'pc']) for (const p of snapshotCandidates(platform)) {
    assert.equal(p._availability, 'available'); assert.ok(p.solverMarketCost > 0);
    assert.equal(p.priceMeta.rewardKind, null); assert.equal(p.isExtinct, false);
  }
});
test('R2 boundaries | mismatched lengths, malformed deltas and unknown versions fail closed', () => {
  const index = fixture('r2/player-prices-index.json'), blob = fixture('r2/player-prices-ps5-dyn.json');
  assert.throws(() => decodeFutggPrices(index, { ...blob, p: blob.p.slice(1) }), /length/);
  assert.throws(() => decodeFutggPrices({ ...index, d: [0, ...index.d.slice(1)] }, blob), /delta/);
  assert.throws(() => decodeFutggPrices({ ...index, v: 99 }, blob), /version/);
  assert.throws(() => decodeFutggPrices(index, blob, 'guess-platform'), /market/);
});
function frozenClient() {
  const manifest = fixture('r2/manifest.json'), calls = [];
  let clock = Math.max(...Object.values(manifest._published_at)) * 1000 + 30_000;
  const data = new Map([['https://r2.fut.gg/27/manifest.json', manifest]]);
  for (const key of ['player-prices-index', 'player-prices-ps5-dyn', 'player-prices-pc-dyn'])
    data.set(`https://r2.fut.gg/27/${key}.v${manifest._version}.${manifest[key]}.json`, fixture('r2/' + key + '.json'));
  const client = createFutggPriceClient({ now: () => clock, fetcher: async url => {
    calls.push(url); assert.ok(data.has(url), `Unexpected network dependency: ${url}`);
    return { ok: true, json: async () => structuredClone(data.get(url)) };
  } });
  return { client, calls, advance: ms => { clock += ms; } };
}
test('R2 client | worker-style demand reuses blobs and keeps platform quotes separate', async () => {
  const f = frozenClient(), { ids } = rawSnapshot(), id = String(ids.find(id => rawQuote(id, 'console') > 0 && rawQuote(id, 'pc') > 0));
  const consoleQuote = (await f.client.readPrices([id], 'console')).prices[id];
  const pcQuote = (await f.client.readPrices([id], 'pc')).prices[id];
  assert.equal(consoleQuote.platform, 'console'); assert.equal(pcQuote.platform, 'pc');
  assert.equal(consoleQuote.solverMarketCost, rawQuote(id, 'console'));
  const downloads = f.calls.length;
  await f.client.readPrices([id], 'console'); await f.client.readPrices([id], 'pc');
  assert.equal(f.calls.length, downloads, 'Individual player lookups should stay local');
  assert.equal(consoleQuote.priceUpdatedAt, null, 'File publication is not an individual quote timestamp');
});
const rawCache = new Map();
function rawQuote(id, platform) { if (!rawCache.has(platform)) rawCache.set(platform, rawSnapshot(platform).quotes); return rawCache.get(platform).get(String(id)).price; }
test('R2 freshness | revalidating an unchanged old publication does not create eligible new prices', async () => {
  const f = frozenClient(), id = String(rawSnapshot().ids.find(id => rawQuote(id, 'console') > 0));
  const first = (await f.client.readPrices([id], 'console')).prices[id];
  assert.ok(first.solverMarketCost > 0);
  f.advance(PRICE_POLICY.maxReferenceAgeMs + 1);
  const stale = (await f.client.readPrices([id], 'console')).prices[id];
  assert.equal(stale.price, first.price); assert.equal(stale.solverMarketCost, null);
  assert.equal(stale.snapshotPublishedAt, first.snapshotPublishedAt);
});
