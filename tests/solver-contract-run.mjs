import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const groups = [
  { id: 'reference', description: 'Self-check the independent oracle before trusting other results.', file: 'solver-contract-reference.test.mjs' },
  { id: 'feasibility', description: 'Generation, completion, multiple squad sizes, distinct and same-group bounds, locks.', file: 'solver-contract-feasibility.test.mjs' },
  { id: 'eligibility', description: 'Ownership, tradability, rarity, AND/OR, positions and post-acquisition validation.', file: 'solver-contract-eligibility.test.mjs' },
  { id: 'cost', description: '24 real-price exhaustive oracles and equivalent-input transformations.', file: 'solver-contract-cost.test.mjs' },
  { id: 'properties', description: 'Seeded mixed constraints; reordered inputs and extra legal choices.', file: 'solver-contract-properties.test.mjs' },
  { id: 'selection', description: 'Identity intersections, rating coverage and complete chemistry structures.', file: 'solver-contract-selection.test.mjs' },
  { id: 'prices', description: 'Frozen full R2 inputs, both markets, malformed data, cache reuse and freshness.', file: 'solver-contract-r2.test.mjs' },
  { id: 'pipeline', description: 'Actual page fallback, actual solver, controlled discovery and price transports.', file: 'solver-contract-pipeline.test.mjs' },
  { id: 'catalogue', description: 'Slower full-catalogue solving and real chemistry cost/order regressions.', file: 'solver-contract-full.test.mjs', slow: true },
  { id: 'baseline', description: 'Existing runtime gate, including current cache and failure-path suites.', command: '.github/test-runtime.cjs', slow: true },
];
const args = process.argv.slice(2), chosen = [];
let full = false, list = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--full') full = true;
  else if (args[i] === '--list') list = true;
  else if (args[i] === '--group' || args[i].startsWith('--group=')) {
    const value = args[i].startsWith('--group=') ? args[i].slice(8) : args[++i];
    if (!value) throw Error('--group requires a name');
    chosen.push(...value.split(','));
  } else throw Error(`Unknown argument ${args[i]}`);
}
if (list) {
  for (const g of groups) console.log(`${g.id}${g.slow ? ' [full]' : ''}: ${g.description}`);
  process.exit(0);
}
for (const id of chosen) if (!groups.some(g => g.id === id)) throw Error(`Unknown group ${id}; run --list`);
const selected = groups.filter(g => chosen.length ? chosen.includes(g.id) || g.id === 'reference' : full || !g.slow);
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex');
const directory = path.join(root, 'artifacts/solver-contract-runs', runId);
fs.mkdirSync(directory, { recursive: true });
const hash = filename => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, filename))).digest('hex');
const sourceFiles = ['solver/solver.js', 'solver/chemistry.js', 'solver/constraint-compiler.js', 'solver/exact-planner.js', 'solver/cost-policy.js', 'solver/concept-players.js', 'page/ea-data-bridge.js', 'page/futgg-prices.js', 'page/futgg-catalogue.js', 'background.js'];
const testFiles = ['tests/solver-contract-run.mjs', 'tests/solver-contract-reference.mjs', 'tests/solver-contract-support.mjs', 'tests/solver-contract-offline.cjs', 'tests/experimental/person-group-planner.mjs',
  '.github/test-runtime.cjs', 'tests/solver-next-build.test.mjs', 'tests/solver-exact-planner.test.mjs', 'tests/r2-catalogue.cjs',
  'tests/solver-readiness.test.mjs', 'tests/solver-cold-generation.test.mjs',
  'tests/solver-native-discovery.test.mjs',
  ...selected.filter(g => g.file).map(g => 'tests/' + g.file)];
const report = { version: 1, runId, createdAt: new Date().toISOString(), mode: full ? 'full' : 'quick',
  network: 'HTTP and fetch denied in contract groups; baseline retains its existing gate behavior.', sourceHashes: Object.fromEntries(sourceFiles.map(f => [f, hash(f)])),
  testCodeHashes: Object.fromEntries(testFiles.map(f => [f, hash(f)])), fixtureProvenanceHash: hash('tests/fixtures/solver-contract/provenance.json'), results: [] };
function save() { fs.writeFileSync(path.join(directory, 'results.json'), JSON.stringify(report, null, 2) + '\n'); }
function number(log, label) { return Number([...log.matchAll(new RegExp(`^# ${label} (\\d+)$`, 'gm'))].at(-1)?.[1] ?? 0); }

try {
  const { verifyFixtures } = await import('./solver-contract-support.mjs'); verifyFixtures();
} catch (error) {
  report.infrastructureError = 'Fixture/source preflight failed: ' + error.message; save();
  console.error(report.infrastructureError); console.error(path.join(directory, 'results.json')); process.exit(2);
}
console.log('Solver contracts: frozen inputs, no network, failures remain failures.');
for (const group of selected) {
  const parameters = group.command ? [path.join(root, group.command)] : ['--max-old-space-size=768',
    '--require', path.join(root, 'tests/solver-contract-offline.cjs'), '--test', '--test-isolation=none',
    '--test-reporter=tap', path.join(root, 'tests', group.file)];
  const began = Date.now();
  const result = spawnSync(process.execPath, parameters, { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 12 * 1024 * 1024,
    env: { ...process.env, FORCE_COLOR: '0' } });
  const log = (result.stdout ?? '') + (result.stderr ?? '');
  fs.writeFileSync(path.join(directory, group.id + '.log'), log);
  const failedNames = [...log.matchAll(/^not ok \d+ - (.+)$/gm)].map(m => m[1]);
  // The existing gate uses spec output. Support its summary without requiring
  // edits to that release-owned gate or changing its test isolation behavior.
  const specCount = label => Number(log.match(new RegExp(`(?:ℹ|i) ${label} (\\d+)`))?.[1] ?? 0);
  const entry = { group: group.id, exitCode: result.status, milliseconds: Date.now() - began,
    passed: number(log, 'pass') || specCount('pass'), failed: number(log, 'fail') || specCount('fail'),
    skipped: number(log, 'skipped') || specCount('skipped'), todo: number(log, 'todo') || specCount('todo'),
    failedNames, infrastructureError: result.error?.message ?? (/OFFLINE VIOLATION/.test(log) ? 'Unexpected network dependency' : null) };
  if (!entry.passed && !entry.failed) entry.infrastructureError ??= 'Suite did not produce test verdicts; inspect its log';
  if (entry.skipped || entry.todo) entry.coverageFailure = 'Skipped or TODO tests cannot satisfy this acceptance suite';
  report.results.push(entry); save();
  console.log(`${result.status === 0 && !entry.failed && !entry.infrastructureError && !entry.coverageFailure ? 'PASS' : 'FAIL'} ${group.id}: ${entry.passed} passed, ${entry.failed} failed (${entry.milliseconds} ms)`);
  for (const name of failedNames.slice(0, 2)) console.log('  ' + name);
  if (group.id === 'reference' && (result.status !== 0 || entry.infrastructureError || entry.coverageFailure)) {
    report.infrastructureError = 'Reference model failed its self-tests; remaining expectations are not trustworthy.'; save(); break;
  }
}
report.totals = report.results.reduce((sum, r) => ({ passed: sum.passed + r.passed, failed: sum.failed + r.failed,
  skipped: sum.skipped + r.skipped, todo: sum.todo + r.todo }), { passed: 0, failed: 0, skipped: 0, todo: 0 });
report.exitCode = report.infrastructureError || report.results.some(r => r.infrastructureError) ? 2 : report.results.some(r => r.exitCode !== 0 || r.failed || r.coverageFailure) ? 1 : 0;
report.completedAt = new Date().toISOString(); save();
console.log(`Result: ${report.totals.passed} passed, ${report.totals.failed} failed. Exit ${report.exitCode}.`);
console.log('Details: ' + path.join(directory, 'results.json'));
process.exitCode = report.exitCode;
