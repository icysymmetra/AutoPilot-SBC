// Optional benchmark, not a runtime gate. Run with --expose-gc. Raw results
// preserve failures/no-go decisions; no experimental route is auto-enabled.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { planCheapestSquad } from '../solver/exact-planner.js';
import { planCheapestSquadByPerson } from './experimental/person-group-planner.mjs';
import { exactPlayerCost } from '../solver/cost-policy.js';
import { snapshotCandidates } from './solver-contract-support.mjs';
import { card, rule, sizeRule, validate } from './solver-contract-reference.mjs';

if (!global.gc) throw Error('Run node --expose-gc tests/benchmark-person-planner.mjs');
const directory = fs.mkdtempSync(path.resolve('artifacts/person-planner-benchmark-'));
const cases = [];
let seed = 1; const random = () => (seed = seed * 48271 % 2147483647) / 2147483647;
for (let trial = 0; trial < 25; trial++) {
  const players = Array.from({ length: 160 }, (_, i) => {
    const rating = 78 + Math.floor(random() * 12);
    return card(5000 + i, { databaseId: 8000 + i, rating,
      leagueId: 1 + Math.floor(random() * 4), nationId: 1 + Math.floor(random() * 5),
      solverMarketCost: Math.round(300 + 1.45 ** (rating - 78) * 400 * (0.6 + random())) });
  });
  players.push(card(9999, { databaseId: 8000, rating: 95, leagueId: 2, nationId: 3, solverMarketCost: 900000 }));
  cases.push({ name: `alternate-${trial}`, players, target: 84, nationMinimum: 3 });
}
seed = 11;
for (const [people, versions, target] of [[40, 6, 86], [30, 8, 87], [60, 5, 88], [80, 3, 86]]) for (let trial = 0; trial < 2; trial++) {
  const players = [];
  for (let person = 0; person < people; person++) {
    const factor = 0.3 + random() * 2, league = 1 + Math.floor(random() * 4), nation = 1 + Math.floor(random() * 5);
    for (let version = 0; version < versions; version++) {
      const rating = 80 + Math.floor(random() * 12);
      players.push(card(person * 100 + version + 1, { databaseId: person + 1000, rating,
        leagueId: random() < 0.5 ? league : 1 + Math.floor(random() * 4), nationId: nation,
        solverMarketCost: Math.round(1.4 ** (rating - 80) * 500 * factor) }));
    }
  }
  cases.push({ name: `cluster-${people}x${versions}-${trial}`, players, target });
}
for (const platform of ['console', 'pc']) for (const mode of ['generation', 'completion']) {
  const catalogue = snapshotCandidates(platform).filter(p => p.rarityId <= 1);
  const owned = mode === 'generation' ? [] : catalogue.filter(p => p.rating === 85)
    .sort((a, b) => a.solverMarketCost - b.solverMarketCost).slice(0, 7)
    .map(p => ({ ...p, id: `owned:${p.definitionId}`, concept: false, isConcept: false, isOwned: true, solverOwnedValue: 0 }));
  const ids = new Set(owned.map(p => p.definitionId));
  cases.push({ name: `frozen-${platform}-${mode}`, players: [...owned, ...catalogue.filter(p => !ids.has(p.definitionId))], target: 85, noQuotas: true });
}

const report = { createdAt: new Date().toISOString(), hardware: { platform: os.platform(), architecture: os.arch(),
  cpu: os.cpus()[0]?.model, cores: os.availableParallelism(), totalMemory: os.totalmem() },
  budgetMs: 1500, recordLimit: 400000, memoryTarget: 64 * 1024 * 1024,
  memoryMeasurement: 'heap delta sampled between groups and after completion; not a full allocation-tracing peak',
  sourceHashes: Object.fromEntries(['solver/exact-planner.js', 'tests/experimental/person-group-planner.mjs', 'solver/cost-policy.js', 'tests/benchmark-person-planner.mjs'].map(file =>
    [file, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')])), cases: [] };
const run = (engine, input, name) => {
  global.gc(); const before = process.memoryUsage().heapUsed; let peak = before;
  const start = performance.now();
  const result = engine({ ...input, deadlineAt: Date.now() + 1500,
    onProgress: () => { peak = Math.max(peak, process.memoryUsage().heapUsed); } });
  peak = Math.max(peak, process.memoryUsage().heapUsed);
  const players = result?.players;
  const valid = players ? new Set(players.map(p => p.databaseId ?? p.definitionId)).size === 11 &&
    validate(players, input.rules).valid : null;
  return { engine: name, ms: performance.now() - start, cost: players ? result.cost : null,
    valid, proved: !!players && !result.timedOut, termination: result?.termination ?? (result?.timedOut ? 'budget' : 'completed'),
    sampledPeakHeapDelta: Math.max(0, peak - before), records: result?.records ?? null };
};
for (const scenario of cases) {
  const rules = [sizeRule(11), rule('team_rating', 'min', scenario.target),
    ...(!scenario.noQuotas ? [rule('league_id', 'min', 4, 2), rule('nation_id', 'min', scenario.nationMinimum ?? 2, 3)] : [])];
  const input = { players: scenario.players, squadSize: 11, ratingTarget: scenario.target, rules,
    quotas: scenario.noQuotas ? [] : [{ min: 4, predicate: p => p.leagueId === 2 }, { min: scenario.nationMinimum ?? 2, predicate: p => p.nationId === 3 }], costOf: exactPlayerCost };
  const control = run(planCheapestSquad, input, 'current'), experiment = run(planCheapestSquadByPerson, input, 'experimental');
  report.cases.push({ name: scenario.name, players: scenario.players.length, control, experiment });
  fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`${scenario.name}: control=${control.cost}/${control.proved}, experiment=${experiment.cost}/${experiment.proved}, ${Math.round(experiment.ms)}ms`);
}
const experiments = report.cases.map(c => c.experiment), times = experiments.map(c => c.ms).sort((a, b) => a - b);
const failures = [];
if (experiments.some(r => r.valid === false)) failures.push('invalid_squad');
if (report.cases.some(c => c.control.cost != null && (c.experiment.cost == null || c.experiment.cost > c.control.cost + 1e-7))) failures.push('cost_or_availability_regression');
if (!report.cases.some(c => c.experiment.proved && !c.control.proved || c.experiment.cost != null &&
  c.control.cost != null && c.experiment.cost < c.control.cost - 1e-7)) failures.push('no_demonstrated_gain');
if (times.at(-1) > 1500) failures.push('strict_time_gate');
if (experiments.some(r => r.sampledPeakHeapDelta > report.memoryTarget)) failures.push('sampled_memory_gate');
if (report.cases.some(c => c.name.startsWith('frozen') && c.experiment.termination === 'state_budget')) failures.push('full_catalogue_resource_abort');
report.verdict = { defaultEnabled: false, go: failures.length === 0, failures,
  p95Ms: times[Math.ceil(times.length * 0.95) - 1], maxMs: times.at(-1),
  note: 'Even a passing sampled-memory run requires stronger peak-memory evidence before enabling by default.' };
fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ report: path.join(directory, 'report.json'), verdict: report.verdict }));
