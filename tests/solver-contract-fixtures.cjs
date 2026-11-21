// One-time fixture promotion from a saved audit. Tests never call this script.
// Supply a different audit path explicitly rather than refreshing live data.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const repo = path.resolve(__dirname, '..');
const audit = path.resolve(process.argv[2] || path.join(repo, 'artifacts/r2-solver-evaluation-20261109'));
const dest = path.join(__dirname, 'fixtures/solver-contract');
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const read = p => JSON.parse(fs.readFileSync(path.join(audit, p), 'utf8'));
const capture = read('capture.json');
const files = [];
function save(name, value, origin) {
  const filename = path.join(dest, name);
  if (fs.existsSync(filename)) throw Error(`Fixture already exists; preserve it and choose an explicit replacement: ${name}`);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const body = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value) + '\n');
  fs.writeFileSync(filename, body);
  files.push({ file: name, bytes: body.length, sha256: sha(body), origin });
}
for (const key of ['manifest', 'player-prices-index', 'player-prices-ps5-dyn', 'player-prices-pc-dyn', 'streamlined-pool']) {
  const record = capture.records.find(r => r.name === key);
  const body = fs.readFileSync(path.join(audit, 'inputs', key + '.json'));
  assert.equal(sha(body), record.sha256, `Frozen source changed: ${key}`);
  save('r2/' + key + '.json', body, { url: record.url, capturedAt: capture.capturedAt, sourceSha256: record.sha256 });
}
save('r2/rarity-labels.json', read('inputs/fc-core-data.json').rarities.map(({ eaId, name }) => ({ eaId, name })),
  { file: 'inputs/fc-core-data.json', sourceSha256: capture.records.find(r => r.name === 'fc-core-data').sha256 });
for (const [name, source] of [
  ['minimal-diversity', 'minimal-feasible-failure.input.json'],
  ['chemistry-order', 'runs/chem-league13-generation-structured.input.json'],
  ['chemistry-witness', 'cheap-chemistry-witness.json'],
  ['partial-cost', 'followup-runs/varied-oracle-completion-8.input.json'],
  ['alternate-primary', 'followup-runs/alternate-position-r2-only.input.json'],
  ['alternate-enriched', 'followup-runs/alternate-position-enriched.input.json'],
]) {
  const body = fs.readFileSync(path.join(audit, source));
  save('cases/' + name + '.json', body, { file: source, sourceSha256: sha(body) });
}
const oracles = [];
for (let seed = 1; seed <= 12; seed++) for (const mode of ['generation', 'completion']) {
  const source = `followup-runs/varied-oracle-${mode}-${seed}.input.json`;
  const data = read(source);
  // Preserve exact production input fields, not a hand-rewritten approximation.
  oracles.push({ id: `real-${mode}-${seed}`, mode, seed, players: data.players, rules: data.rules,
    recordedOracle: data.oracle, origin: { file: source, sourceSha256: sha(fs.readFileSync(path.join(audit, source))) } });
}
save('cases/real-oracles.json', oracles, { description: '24 real-price constructed cases; independently enumerate again in tests.' });
const nativeRoot = path.join(repo, 'artifacts/solver-audit-1.12.6/native-contract');
const contract = JSON.parse(fs.readFileSync(path.join(nativeRoot, 'points-contract.json'), 'utf8')).UTSBCChallengeEntity.methods;
save('native-rarity-counter.json', { scope: 'Public EA build 11414 captured 2026-11-06; synthetic slots, no signed-in acceptance.',
  sourceSha256: sha(fs.readFileSync(path.join(nativeRoot, 'compiled_2.js'))),
  methods: { getNumberOfPlayersByRarity: contract.getNumberOfPlayersByRarity, playerCountHelper: contract.playerCountHelper } },
  { file: 'EA compiled_2.js', build: 11414 });
const manifest = { version: 1, gameYear: 27, capturedAt: capture.capturedAt,
  scope: 'Frozen public R2 data. Owned inventories and SBCs are constructed. No network is needed to run tests.',
  baselineSourceHashes: capture.sourceHashes, files };
const manifestPath = path.join(dest, 'provenance.json');
if (fs.existsSync(manifestPath)) throw Error('Refusing to overwrite fixture provenance');
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Promoted ${files.length} fixtures (${files.reduce((n, f) => n + f.bytes, 0)} bytes).`);
