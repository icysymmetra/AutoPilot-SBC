// Seeded fuzzing of the solver <-> web-app integration.
//
//   node tests/solver-webapp-fuzz.mjs                       all targets, default budget
//   node tests/solver-webapp-fuzz.mjs --target pipeline --iterations 500 --seed 7
//   node tests/solver-webapp-fuzz.mjs --target pipeline --seed 7 --case 123   replay one case
//
// Targets
//   requirements  EA requirement objects (any surface shape the page accepts, plus malformed ones)
//                 -> toPlainChallenge -> transport serializer -> structured clone -> real solver.
//   players       EA club items (fields vs getters, alternate field names, malformed) -> toPlainPlayer.
//   pipeline      random club + market + challenge encoded as EA objects, translated by the page,
//                 solved by solveWithConceptFallback with the real solver, discovery/pricing faults
//                 injected at the transport boundary, answers checked by the independent oracle.
//
//   club          verifiably possible owned-only challenges: a planted squad from the club defines the
//                 rules (tight exact/min/max counts), so "no solution" is always a finding.
//   catalogue     verifiably possible concept-fallback challenges: a planted squad inside a large
//                 realistic market defines the rules; the real catalogue selector then the real solver run.
//
//   club-known    frozen club fixtures (tests/fixtures/solver-webapp-fuzz/club-known-failing.json) that were
//                 provably solvable but unsolved until the solver's completion search. Now regressions:
//                 each must solve with a squad the independent oracle accepts.
//   level-locale  player_level labels in several web-app languages. A quota ("Min. 5 Players: Silver",
//                 "Min. 5 Spieler: Silber") counts the exact tier; a gate (count -1) bounds every player.
//                 Each language gets a must-reject probe and a must-accept control.
//
//   --root <dir>  fuzz another build (e.g. an older package under artifacts/). The judges (independent
//                 oracle and the current production validator) always come from this repository.
//   --strict      robustness findings (malformed EA objects, injected transport faults) also fail the run.
//   --update-baseline  rewrite tests/fixtures/solver-webapp-fuzz/known-findings.json from this run's
//                 correctness and robustness cases (for the targets run; other targets keep their entries).
//
// Baseline: correctness/robustness cases listed in known-findings.json for the same seed are reported as
// "baselined" and do not fail the run; any other case does. Cases in the baseline that no longer fail are
// listed so the baseline can be pruned. The gate is therefore "no new findings", not "no findings".
//
// Findings are classed: correctness (wrong answer on valid input), robustness (malformed input or
// injected faults), harness (a bug in this fuzzer), baselined (a case already in the baseline),
// known (informational, e.g. a fixture note), skipped.
// Reports go to $FUZZ_OUT/<run>/findings.json (default: <os tmpdir>/solver-webapp-fuzz), never the repo.
// findings.json records the fuzzer's git HEAD and content hashes of the fuzzer and the build under test,
// so a replay command can be matched to the generator that produced it.
// Exit 0: no new correctness or harness findings (and no new robustness findings with --strict). Exit 1 otherwise.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { validateSquad } from '../solver/solver.js';
import { validate, enumerate, isConcept, rating as referenceRating } from './solver-contract-reference.mjs';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
if (arg('root', null)) process.env.FUZZ_ROOT = path.resolve(REPO, arg('root'));
const { loadPage, SUT_ROOT } = await import('./solver-webapp-fuzz-loader.mjs');
const { buildSolverContext, solveSquad } = await import(pathToFileURL(path.join(SUT_ROOT, 'solver/solver.js')).href);
const CATALOGUE = fs.existsSync(path.join(SUT_ROOT, 'page/futgg-catalogue.js'))
  ? await import(pathToFileURL(path.join(SUT_ROOT, 'page/futgg-catalogue.js')).href) : null;
const SEED = Number(arg('seed', 20261117));
const ONLY_CASE = arg('case', null) == null ? null : Number(arg('case'));
const TARGETS = String(arg('target', 'requirements,players,pipeline,club,catalogue,club-known,level-locale')).split(',');
const BUDGET = { requirements: 1500, players: 1500, pipeline: 250, club: 200, catalogue: 80 };
const STRICT = args.includes('--strict');
// Reports go outside the repository unless FUZZ_OUT says otherwise.
const OUT_ROOT = path.resolve(process.env.FUZZ_OUT || path.join(os.tmpdir(), 'solver-webapp-fuzz'));
const ITERATIONS = arg('iterations', null) == null ? null : Number(arg('iterations'));

// ---------- deterministic randomness ----------
const rngFor = (target, i) => {
  let s = (SEED ^ Math.imul(i + 1, 2654435761) ^ [...target].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619), 2166136261)) >>> 0;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const r = {
    next, int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)), chance: p => next() < p,
    pick: list => list[Math.floor(next() * list.length)],
    shuffle: list => { const out = list.slice(); for (let k = out.length - 1; k > 0; k--) { const j = Math.floor(next() * (k + 1)); [out[k], out[j]] = [out[j], out[k]]; } return out; },
  };
  return r;
};

// ---------- findings ----------
// Classes: correctness (wrong answer on valid input), robustness (malformed EA objects or injected
// transport faults), harness (this fuzzer is wrong), known (documented open bug), skipped (not applicable).
const CLASSES = ['correctness', 'harness', 'robustness', 'baselined', 'known', 'skipped'];
const BASELINE_FILE = path.join(REPO, 'tests/fixtures/solver-webapp-fuzz/known-findings.json');
const UPDATE_BASELINE = args.includes('--update-baseline');
const BASELINE = (() => { try { return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8')); } catch { return null; } })();
// Case indices are reproducible per (seed, target, case), independent of --iterations, so a baseline
// only applies to the seed it was recorded with.
const baselineKey = (target, invariant, caseIndex) => `${target}|${invariant}|${caseIndex}`;
const baselineKeys = new Set(BASELINE?.seed === SEED ? (BASELINE.entries ?? []).flatMap(entry =>
  entry.cases.map(caseIndex => baselineKey(entry.target, entry.invariant, caseIndex))) : []);
const baselineSeen = new Set();
const classify = (target, invariant, input) => {
  if (invariant.startsWith('fuzz harness error')) return 'harness';
  if (input?.mode === 'garbage') return 'robustness';
  if (target === 'pipeline' && Object.values(input?.faults ?? {}).some(v => v !== 'ok') &&
      /rejects|postMessage|longer than/.test(invariant)) return 'robustness';
  return 'correctness';
};
const findings = new Map();
const record = (target, invariant, message, input, caseIndex, cls = classify(target, invariant, input)) => {
  const key = baselineKey(target, invariant, caseIndex);
  if ((cls === 'correctness' || cls === 'robustness') && baselineKeys.has(key)) { baselineSeen.add(key); cls = 'baselined'; }
  const signature = `${cls} | ${target} | ${invariant} | ${String(message).split('\n')[0].replace(/\d+/g, 'N').slice(0, 160)}`;
  const entry = findings.get(signature) ?? { class: cls, target, invariant, message: String(message).split('\n')[0].slice(0, 400), count: 0, cases: [], example: null };
  entry.count++;
  if (entry.cases.length < 5) entry.cases.push(caseIndex);
  (entry.allCases ??= []).push(caseIndex);
  if (!entry.example) entry.example = { replay: `node tests/solver-webapp-fuzz.mjs --target ${target} --seed ${SEED} --case ${caseIndex}`, input };
  findings.set(signature, entry);
};
// Loader failures for declarations a target did not ask for directly would otherwise surface later as
// ReferenceErrors that look like product findings; report them as harness errors up front.
const loadChecked = (target, names, globals, options) => {
  const loaded = loadPage(names, globals, options);
  for (const failure of loaded.failed) record(target, 'fuzz harness error (not a product finding)', `loader could not evaluate ${failure.name}: ${failure.error}`, { names }, -1);
  return loaded;
};
// Snapshot for reports. Reads own property descriptors so an accessor that throws (a deliberately broken
// EA getter) is described instead of being invoked; JSON.stringify would call it and crash the harness.
const safeJson = (value, depth = 0, seen = new WeakSet()) => {
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (value === undefined) return null;
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[cycle]';
  if (depth > 12) return '[depth]';
  seen.add(value);
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [safeJson(k, depth + 1, seen), safeJson(v, depth + 1, seen)]) };
  if (value instanceof Date) return { __date: Number.isFinite(value.getTime()) ? value.toISOString() : 'Invalid Date' };
  if (Array.isArray(value)) return value.map(item => safeJson(item, depth + 1, seen));
  const out = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable) continue;
    out[key] = descriptor.get || descriptor.set ? '[accessor]' : safeJson(descriptor.value, depth + 1, seen);
  }
  return out;
};
const cloneable = value => { try { structuredClone(value); return null; } catch (error) { return error; } };
const comparable = value => JSON.parse(JSON.stringify(value, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v)) ?? 'null');

// ---------- EA encodings ----------
const SCOPE = { min: 0, max: 1, exact: 2 };
const KEY = { players_in_squad: -1, same_nation_count: 4, same_league_count: 5, same_club_count: 6, nation_count: 7, league_count: 8,
  club_count: 9, nation_id: 10, league_id: 11, club_id: 12, player_rarity: 18, team_rating: 19, player_min_ovr: 26, player_tradability: 33 };
const COUNT_IN_VALUE = new Set(['team_rating', 'nation_count', 'league_count', 'club_count', 'same_nation_count', 'same_league_count', 'same_club_count']);

// An abstract requirement {op, count, label, pairs:[[key, value]]} rendered in one of the shapes readKvPairs/normalize accept.
function encodeRequirement(abstract, rng, form = null) {
  const pairs = abstract.pairs.map(([key, value]) => [form?.stringKeys ?? rng.chance(0.3) ? String(key) : key, value]);
  const container = form?.container ?? rng.pick(['objects', 'tuples', 'map', 'collection', 'plain', 'ea-collection']);
  let kvPairs;
  if (container === 'objects') kvPairs = pairs.map(([key, value]) => ({ key, value }));
  else if (container === 'tuples') kvPairs = pairs.map(([key, value]) => [key, value]);
  else if (container === 'map') kvPairs = new Map(pairs);
  else if (container === 'collection') kvPairs = { _collection: Object.fromEntries(pairs) };
  else if (container === 'plain') kvPairs = Object.fromEntries(pairs);
  else { const inner = new Map(pairs); kvPairs = { keys: () => inner.keys(), get: key => inner.get(key) }; }
  const getters = form?.getters ?? rng.chance(0.5);
  const scope = SCOPE[abstract.op];
  const combined = abstract.pairs.length > 1;
  return getters
    ? { getScope: () => scope, getCount: () => abstract.count, buildString: () => abstract.label, isCombinedRequirement: () => combined, kvPairs }
    : { scope, count: abstract.count, label: abstract.label, isCombinedRequirement: combined, kvPairs };
}
function encodeChallenge(abstracts, { size, operation }, rng, form = null) {
  const requirements = abstracts.map(a => encodeRequirement(a, rng, form));
  const where = form?.where ?? rng.pick(['eligibilityRequirements', 'requirements', 'getRequirements', 'nested']);
  const sizeForm = form?.sizeForm ?? rng.pick(['method', 'field', 'squad']);
  const challenge = { id: 900001, setId: 77 };
  if (where === 'eligibilityRequirements') challenge.eligibilityRequirements = requirements;
  else if (where === 'requirements') challenge.requirements = requirements;
  else if (where === 'getRequirements') challenge.getRequirements = () => requirements;
  else challenge.challenge = { eligibilityRequirements: requirements };
  if (sizeForm === 'method') challenge.getNumOfRequiredPlayers = () => size;
  else if (sizeForm === 'field') challenge.squadSize = size;
  else challenge.squad = { numOfRequiredPlayers: size };
  if (operation !== 'AND' || rng.chance(0.5)) challenge.eligibilityOperation = operation;
  return challenge;
}
// Semantic rule (reference format) -> abstract EA requirement.
// Tier words as the web app shows them per language. Production decides whether a player_level rule is a
// count of one exact tier ("Min. 5 Players: Silver") from this label, so the fuzzer must send EA-style text.
const LEVEL_LABELS = {
  en: { players: 'Players', tiers: ['', 'Bronze', 'Silver', 'Gold'] },
  de: { players: 'Spieler', tiers: ['', 'Bronze', 'Silber', 'Gold'] },
  fr: { players: 'joueurs', tiers: ['', 'Bronze', 'Argent', 'Or'] },
  it: { players: 'giocatori', tiers: ['', 'Bronzo', 'Argento', 'Oro'] },
  es: { players: 'jugadores', tiers: ['', 'Bronce', 'Plata', 'Oro'] },
  pt: { players: 'jogadores', tiers: ['', 'Bronze', 'Prata', 'Ouro'] },
  nl: { players: 'spelers', tiers: ['', 'Brons', 'Zilver', 'Goud'] },
};
const levelLabel = (rule, locale = 'en') => {
  const words = LEVEL_LABELS[locale];
  return `${rule.op === 'exact' ? 'Exactly' : rule.op === 'max' ? 'Max.' : 'Min.'} ${rule.count} ${words.players}: ${words.tiers[rule.value[0]]}`;
};
function toAbstract(rule) {
  const label = rule.label ?? (rule.type === 'player_level' ? levelLabel(rule) : `${rule.type} ${rule.op} ${rule.count}`);
  if (rule.components) return { op: rule.op, count: rule.count, label, pairs: rule.components.map(c => [KEY[c.type], c.value]) };
  if (COUNT_IN_VALUE.has(rule.type)) return { op: rule.op, count: -1, label, pairs: [[KEY[rule.type], [rule.count]]] };
  return { op: rule.op, count: rule.count, label, pairs: [[KEY[rule.type], rule.value]] };
}
// Expands combined rules into the reference oracle's grouped leaves.
const referenceRules = (rules, size) => [{ type: 'players_in_squad', op: 'exact', count: size },
  ...rules.flatMap((r, i) => r.components ? r.components.map(c => ({ type: c.type, op: r.op, count: r.count, value: c.value, groupId: `g${i}` })) : [r])];

// ---------- garbage ----------
// Values a changed or partially loaded EA object could plausibly carry (no BigInt/Symbol: EA JSON cannot produce them).
const weird = rng => rng.pick([null, undefined, NaN, Infinity, -Infinity, -1, 0, 1e15, -0, '', 'abc', '12', ' 7 ', true, false, [], [null], [NaN],
  [[1, 2]], {}, { value: 3 }, () => 5, new Map([[1, [2]]]), new Date(0), Object.create(null), [1, 'x', null]]);
const throwingGetter = name => Object.defineProperty({}, name, { get() { throw new Error(`EA getter ${name} threw`); }, enumerable: true });

// ======================= target: requirements =======================
let REQ;
function requirementsCase(rng, i) {
  REQ ??= loadChecked('requirements', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver', 'serializeRequirementForSolver']).api;
  const size = rng.pick([11, 11, 11, 7, 5, 9, 3]);
  const mode = rng.pick(['metamorphic', 'metamorphic', 'garbage']);
  // Realistic requirements: real keys, EA-shaped values, labels either absent or describing that key.
  const realistic = () => {
    const kind = rng.pick(['team_rating', 'nation_count', 'league_count', 'club_count', 'same_nation_count', 'same_league_count', 'same_club_count',
      'nation_id', 'league_id', 'club_id', 'player_rarity', 'player_min_ovr', 'player_quality', 'chemistry_points', 'combined']);
    const op = kind === 'team_rating' || kind === 'chemistry_points' ? 'min' : rng.pick(['min', 'max', 'exact']);
    const label = rng.chance(0.5) ? null : `${kind.replace(/_/g, ' ')}: ${op}`;
    if (kind === 'team_rating') return { op, count: -1, label, pairs: [[19, [rng.int(60, 88)]]] };
    if (kind === 'chemistry_points') return { op, count: -1, label, pairs: [[35, [rng.int(5, 33)]]] };
    if (/count$/.test(kind)) return { op, count: -1, label, pairs: [[KEY[kind], [rng.int(1, size)]]] };
    if (kind === 'player_quality') return { op, count: rng.int(1, size), label, pairs: [[3, [rng.int(1, 3)]]] };
    if (kind === 'combined') return { op: 'min', count: rng.int(1, 4), label, pairs: [[10, [rng.int(1, 200)]], [11, [rng.int(1, 60)]]] };
    return { op, count: rng.int(1, size), label, pairs: [[KEY[kind], kind === 'player_min_ovr' ? [rng.int(60, 88)] : kind === 'player_rarity' ? [rng.pick([1, 3, 12])] : [rng.int(1, 200)]]] };
  };
  const random = () => {
    const keys = Object.values(KEY).concat([0, 2, 3, 13, 15, 16, 17, 21, 25, 27, 28, 30, 35, 36, 40, 41, 99, -5]);
    return { op: rng.pick(['min', 'max', 'exact']), count: rng.pick([-1, 0, 1, 2, 3, 5, 11, 12]), label: rng.pick(['Min. 2 Players: Rare', 'Team Rating: Min. 84', null, 'Players from Africa', '']),
      pairs: rng.shuffle(keys).slice(0, rng.pick([1, 1, 1, 2, 3, 0])).map(key => [key, rng.pick([[rng.int(0, 120)], [rng.int(0, 5), rng.int(6, 50)], rng.int(0, 90), [44]])]) };
  };
  const abstracts = Array.from({ length: rng.int(0, 5) }, mode === 'garbage' ? random : realistic);
  const operation = mode === 'garbage' ? rng.pick(['AND', 'OR', 'or', ' And ', 'XOR', null]) : rng.pick(['AND', 'AND', 'OR']);
  let challenge, twin = null;
  if (mode === 'metamorphic') {
    const formA = { container: rng.pick(['objects', 'tuples', 'map', 'collection', 'plain', 'ea-collection']), getters: rng.chance(0.5), stringKeys: rng.chance(0.5),
      where: rng.pick(['eligibilityRequirements', 'requirements', 'getRequirements', 'nested']), sizeForm: rng.pick(['method', 'field', 'squad']) };
    const formB = { container: rng.pick(['objects', 'tuples', 'map', 'collection', 'plain', 'ea-collection']), getters: !formA.getters, stringKeys: !formA.stringKeys,
      where: rng.pick(['eligibilityRequirements', 'requirements', 'getRequirements', 'nested']), sizeForm: rng.pick(['method', 'field', 'squad']) };
    challenge = encodeChallenge(abstracts, { size, operation }, rng, formA);
    twin = { challenge: encodeChallenge(abstracts, { size, operation }, rng, formB), formA, formB };
  } else {
    challenge = encodeChallenge(abstracts, { size, operation }, rng);
    const list = challenge.eligibilityRequirements ?? challenge.requirements ?? challenge.getRequirements?.() ?? challenge.challenge.eligibilityRequirements;
    for (let k = rng.int(1, 4); k > 0; k--) {
      const victim = rng.int(0, list.length);
      const mutation = rng.int(0, 7);
      if (mutation !== 0 && mutation !== 5 && mutation !== 6 && (list[victim] == null || typeof list[victim] !== 'object')) continue;
      // A requirement replaced by a throwing accessor (mutation 5) has no writable fields left to corrupt.
      if (![0, 5, 6].includes(mutation) && Object.values(Object.getOwnPropertyDescriptors(list[victim])).some(d => d.get || d.set)) continue;
      if (mutation === 0) list.splice(victim, 0, weird(rng));
      else if (list[victim] && mutation === 1) list[victim].kvPairs = weird(rng);
      else if (list[victim] && mutation === 2) list[victim].count = weird(rng);
      else if (list[victim] && mutation === 3) list[victim].scope = weird(rng);
      else if (list[victim] && mutation === 4) list[victim].kvPairs = [{ key: weird(rng), value: weird(rng) }];
      else if (list[victim] && mutation === 5) list[victim] = throwingGetter('count');
      else if (mutation === 6) challenge.squadSize = weird(rng);
      else if (list[victim]) list[victim].label = weird(rng);
    }
  }
  const input = { mode, abstracts, size, operation, challenge: safeJson(challenge), twin: twin && { formA: twin.formA, formB: twin.formB } };

  let plain;
  try { plain = REQ.toPlainChallenge(challenge); }
  catch (error) { record('requirements', 'translation throws on an EA challenge object', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  const rules = plain.requirementsNormalized;
  if (!Array.isArray(rules)) { record('requirements', 'normalized requirements are not an array', typeof rules, input, i); return; }
  for (const rule of rules) {
    if (!['min', 'max', 'exact', 'range', null].includes(rule.op)) record('requirements', 'unknown comparison operator reaches the solver', `op=${String(rule.op)}`, input, i);
    if (mode !== 'garbage' && !['AND', 'OR'].includes(rule.eligibilityOperation)) record('requirements', 'challenge AND/OR not normalized', String(rule.eligibilityOperation), input, i);
    for (const field of ['count', 'derivedCount']) {
      const v = rule[field];
      if (v != null && typeof v !== 'number') record('requirements', `non-numeric ${field} reaches the solver`, `${field}=${typeof v}`, input, i);
      else if (typeof v === 'number' && !Number.isFinite(v)) record('requirements', `non-finite ${field} reaches the solver`, `${field}=${v}`, input, i);
    }
  }
  let transport;
  try { transport = REQ.buildSafeNormalizedRequirementsForSolver(rules, plain.requirements); plain.requirements.map(REQ.serializeRequirementForSolver); }
  catch (error) { record('requirements', 'transport serializer throws', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  const cloneError = cloneable({ requirementsNormalized: transport, requirements: plain.requirements.map(REQ.serializeRequirementForSolver) });
  if (cloneError) record('requirements', 'solver payload cannot cross postMessage (structuredClone fails)', `${cloneError.name}: ${cloneError.message}`, input, i);
  const again = REQ.buildSafeNormalizedRequirementsForSolver(transport, []);
  if (!isDeepStrictEqual(comparable(again), comparable(transport))) record('requirements', 'transport serializer is not idempotent', 'serialize(serialize(x)) != serialize(x)', input, i);

  if (twin) {
    let other;
    try { other = REQ.toPlainChallenge(twin.challenge); } catch (error) { record('requirements', 'translation throws on an equivalent encoding', error?.message, input, i); return; }
    // Pair order inside one requirement is not meaningful (EA collections are keyed), so compare canonically.
    const canon = list => comparable(list).sort((x, y) => (x.requirementIndex - y.requirementIndex) || String(x.key).localeCompare(String(y.key)));
    const a = canon(rules), b = canon(other.requirementsNormalized);
    if (!isDeepStrictEqual(a, b)) {
      const diff = a.length !== b.length ? `rule count ${a.length} vs ${b.length}`
        : Object.keys(a[a.findIndex((r, k) => !isDeepStrictEqual(r, b[k]))] ?? {}).filter(f => { const k = a.findIndex((r, j) => !isDeepStrictEqual(r, b[j])); return !isDeepStrictEqual(a[k][f], b[k][f]); }).join(',');
      record('requirements', 'equivalent EA encodings normalize differently', `differs in: ${diff}`, input, i);
    }
  }

  // Real solver on the transported rules: it must answer or refuse explicitly.
  const pool = Array.from({ length: 14 }, (_, k) => ({ id: `owned:${k}`, definitionId: 5000 + k, rating: 70 + (k % 15), rarityId: k % 2, nationId: 1 + (k % 3), leagueId: 1 + (k % 2),
    teamId: 1 + (k % 5), preferredPositionName: 'CM', alternativePositionNames: ['CM'], isTradeable: false, isUntradeable: true, owners: 1 }));
  let result;
  try {
    result = solveSquad(buildSolverContext({ players: pool, requirementsNormalized: structuredClone(transport), squadSlots: [], requiredPlayers: plain.squadSize ?? size,
      eligibilityOperation: transport[0]?.eligibilityOperation ?? null, filters: { allowConceptPlayers: false } }));
  } catch (error) {
    if (!/^(Unsupported SBC requirements|Incomplete SBC requirement data)/.test(error?.message ?? '')) {
      record('requirements', 'solver crashes on translated requirements', `${error?.constructor?.name}: ${error?.message}`, input, i);
    }
    return;
  }
  if (!result || typeof result.solved !== 'boolean') { record('requirements', 'solver result has no solved flag', typeof result, input, i); return; }
  if (result.solved && mode !== 'garbage') {
    const ids = result.solutions?.[0] ?? [];
    const chosen = ids.map(id => pool.find(p => String(p.id) === String(id)));
    if (chosen.some(p => !p)) record('requirements', 'solver returned a player outside the pool', ids.join(','), input, i);
    else {
      const verdict = validateSquad({ players: chosen, requirementsNormalized: transport, squadSlots: [], requiredPlayers: plain.squadSize ?? size,
        eligibilityOperation: transport[0]?.eligibilityOperation ?? null });
      if (!verdict.valid) {
        const why = Object.entries(verdict).filter(([k, v]) => Array.isArray(v) && v.length).map(([k, v]) => `${k}: ${v.map(x => x?.type ?? x).join('/')}`).join('; ');
        record('requirements', 'solver says solved but production validator rejects the squad', why, { ...input, transport, chosen: ids }, i);
      }
    }
  }
}

// ======================= target: players =======================
let PLY;
function playersCase(rng, i) {
  PLY ??= loadChecked('players', ['toPlainPlayer']).api;
  const truth = { id: rng.int(1, 9e9), definitionId: rng.int(1, 300000), rating: rng.int(45, 99), rarity: rng.pick([0, 1, 3, 12, 85]), nationId: rng.int(1, 220),
    leagueId: rng.int(1, 2200), teamId: rng.int(1, 120000), pref: rng.pick([0, 3, 5, 7, 10, 12, 14, 16, 18, 21, 23, 25, 27]),
    alt: rng.shuffle([3, 5, 7, 14, 25]).slice(0, rng.int(0, 3)), tradeable: rng.chance(0.4), pile: rng.pick([1, 2, 7, 10, null]), owners: rng.int(1, 6) };
  const encode = form => {
    const item = { id: truth.id, definitionId: truth.definitionId, rating: truth.rating, nationId: truth.nationId, leagueId: truth.leagueId, teamId: truth.teamId,
      pile: truth.pile, owners: truth.owners };
    item[form.rarityField] = truth.rarity;
    item[form.positionField] = truth.pref;
    item[form.altField] = truth.alt.slice();
    if (form.tradeableAs === 'method') item.isTradeable = () => truth.tradeable; else item.isTradeable = truth.tradeable;
    return item;
  };
  const randomForm = () => ({ rarityField: rng.pick(['rareflag', 'rarityId', 'rarity']), positionField: rng.pick(['preferredPosition', 'preferredPositionId', 'position']),
    altField: rng.pick(['possiblePositions', 'alternativePositions', 'altPositions']), tradeableAs: rng.pick(['method', 'field']) });
  const formA = randomForm(), formB = randomForm();
  const mode = rng.pick(['metamorphic', 'metamorphic', 'garbage']);
  let item = encode(formA);
  if (mode === 'garbage') {
    for (let k = rng.int(1, 4); k > 0; k--) {
      const field = rng.pick(['rating', 'rareflag', 'preferredPosition', 'possiblePositions', 'isTradeable', 'pile', 'owners', 'definitionId', 'groups', 'isSpecial', 'isEvolution', 'upgrades', 'isEnrolledInAcademy', 'id']);
      item[field] = rng.chance(0.15) ? (() => { throw new Error(`EA method ${field} threw`); }) : weird(rng);
    }
  }
  const input = { mode, truth, formA, formB, item: safeJson(item) };
  let plain;
  try { plain = PLY.toPlainPlayer(item, { source: rng.pick([null, 'club', 'storage', 'unassigned']) }); }
  catch (error) { record('players', mode === 'garbage' ? 'translation throws on a malformed EA item' : 'translation throws on a well-formed EA item', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  const cloneError = cloneable(plain);
  if (cloneError) record('players', 'player record cannot cross postMessage (structuredClone fails)', `${cloneError.name}: ${cloneError.message}`, input, i);
  if (mode !== 'metamorphic') return;
  if (plain.rating !== truth.rating || plain.definitionId !== truth.definitionId || plain.rarityId !== truth.rarity) record('players', 'identity fields altered', `${formA.rarityField}`, input, i);
  if (plain.isTradeable !== truth.tradeable || plain.isUntradeable === truth.tradeable) record('players', 'tradeability altered', formA.tradeableAs, input, i);
  const other = PLY.toPlainPlayer(encode(formB), {});
  const a = comparable({ ...plain, isStorage: null, isUnassigned: null }), b = comparable({ ...other, isStorage: null, isUnassigned: null });
  if (!isDeepStrictEqual(a, b)) {
    const fields = Object.keys(a).filter(f => !isDeepStrictEqual(a[f], b[f]));
    record('players', 'equivalent EA item encodings translate differently', `differs in: ${fields.join(',')}`, input, i);
  }
}

// ======================= target: pipeline =======================
const PIPELINE_BOUNDARY = ['callSolveBridge', 'fetchR2ConceptCandidatesForSolve', 'fetchConceptCandidatesForSolve', 'attachPriceMetaToConceptCandidates',
  'attachOwnedConsumptionValues', 'getPriceActionContext', 'isPriceActionContextCurrent'];
let TRANSLATE;
async function pipelineCase(rng, i) {
  TRANSLATE ??= loadChecked('pipeline', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver']).api;
  const size = rng.pick([11, 11, 11, 7, 5]);
  const nations = rng.int(1, 4), leagues = rng.int(1, 3), teams = rng.int(2, 8);
  const position = () => rng.pick(['GK', 'CB', 'CM', 'ST', 'LW', 'RB']);
  const attrs = () => ({ rating: rng.int(64, 88), rarityId: rng.pick([0, 1, 1]), nationId: rng.int(1, nations), leagueId: rng.int(1, leagues), teamId: rng.int(1, teams),
    preferredPositionName: position(), alternativePositionNames: [], isSpecial: false });
  let nextDef = 10000;
  const owned = Array.from({ length: rng.int(0, 15) }, (_, k) => {
    const tradeable = rng.chance(0.3);
    return { id: `owned:${k}`, definitionId: nextDef++, concept: false, isConcept: false, isOwned: true, ...attrs(), isTradeable: tradeable, tradable: tradeable,
      isUntradeable: !tradeable, owners: rng.pick([1, 1, 2]), solverOwnedValue: rng.pick([0, 0, 500, 5000]), solverMarketCost: null, isStorage: rng.chance(0.15) };
  });
  // Occasionally the market also lists a card the user owns (same definitionId).
  const concepts = Array.from({ length: rng.int(0, 16) }, () => {
    const definitionId = owned.length && rng.chance(0.1) ? rng.pick(owned).definitionId : nextDef++;
    return { id: `concept:${definitionId}`, definitionId, conceptId: definitionId, concept: true, isConcept: true, isOwned: false, ...attrs(), isTradeable: true,
      tradable: true, isUntradeable: false, owners: 2, solverOwnedValue: 0, solverMarketCost: rng.int(2, 60) * 50 };
  });
  const supply = owned.concat(concepts);
  const sample = attr => (supply.length ? rng.pick(supply)[attr] : 1);
  const rules = Array.from({ length: rng.int(0, 3) }, () => {
    const type = rng.pick(['team_rating', 'nation_count', 'league_count', 'club_count', 'same_nation_count', 'same_league_count', 'same_club_count',
      'nation_id', 'league_id', 'club_id', 'player_rarity', 'player_min_ovr', 'combined']);
    const op = type === 'team_rating' ? 'min' : rng.pick(['min', 'min', 'max', 'exact']);
    if (type === 'team_rating') return { type, op, count: rng.int(68, 84) };
    if (/count$/.test(type)) return { type, op, count: rng.int(1, Math.min(size, /^same/.test(type) ? size : 6)) };
    if (type === 'combined') return { type, op: 'min', count: rng.int(1, 4), components: [{ type: 'nation_id', value: [sample('nationId')] }, { type: 'league_id', value: [sample('leagueId')] }] };
    const value = type === 'player_min_ovr' ? [rng.int(70, 84)] : type === 'player_rarity' ? [1] : [sample({ nation_id: 'nationId', league_id: 'leagueId', club_id: 'teamId' }[type])];
    return { type, op, count: rng.int(1, Math.min(size, 5)), value };
  });
  const operation = rules.length > 1 && rng.chance(0.15) ? 'OR' : 'AND';
  const filters = { allowConceptPlayers: rng.chance(0.85), onlyStorage: rng.chance(0.05), preserveValuableCards: rng.chance(0.2), conceptSwapMinSaving: rng.pick([0, 1000, 5000]),
    excludeSpecial: true };
  const faults = {
    r2: rng.pick(['ok', 'ok', 'ok', 'throw', 'error-diagnostics', 'empty', 'duplicates', 'garbage-rows']),
    native: rng.pick(['ok', 'ok', 'throw', 'empty']),
    prices: rng.pick(['ok', 'ok', 'ok', 'ok', 'missing', 'throw', 'nan', 'negative', 'string', 'zero']),
  };
  const challenge = encodeChallenge(rules.map(toAbstract), { size, operation }, rng);
  const input = { size, operation, rules, filters, faults, owned, concepts };

  let plain;
  try { plain = TRANSLATE.toPlainChallenge(challenge); } catch (error) { record('pipeline', 'translation throws on a valid EA challenge', error?.message, input, i); return; }
  const transport = TRANSLATE.buildSafeNormalizedRequirementsForSolver(plain.requirementsNormalized, plain.requirements);

  const solverInputs = [];
  const fresh = () => structuredClone(concepts).map(p => ({ ...p, solverMarketCost: null, marketPrice: null }));
  const allowed = f => f?.allowConceptPlayers && !f?.onlyStorage;
  const discovery = async (mode, options) => {
    if (!allowed(options?.filters)) return { candidates: [], diagnostics: {} };
    if (mode === 'throw') throw new Error('Simulated discovery failure');
    if (mode === 'error-diagnostics') return { candidates: [], diagnostics: { skippedReason: 'bridge_error', error: 'Simulated provider failure' } };
    if (mode === 'empty') return { candidates: [], diagnostics: {} };
    const list = fresh();
    if (mode === 'duplicates') return { candidates: list.concat(structuredClone(list)), diagnostics: {} };
    if (mode === 'garbage-rows') return { candidates: list.concat([null, {}, { id: 'concept:x' }, { definitionId: 'abc', rating: 'high' }]), diagnostics: {} };
    return { candidates: list, diagnostics: {} };
  };
  const priceFor = p => {
    const original = concepts.find(c => c.definitionId === p?.definitionId);
    if (!original) return null;
    return { ok: original.solverMarketCost, missing: null, nan: NaN, negative: -original.solverMarketCost, string: String(original.solverMarketCost), zero: 0 }[faults.prices];
  };
  const { api } = loadChecked('pipeline', ['solveWithConceptFallback'], {
    getPriceActionContext: () => ({ key: 'fuzz-persona', epoch: 1 }),
    isPriceActionContextCurrent: () => true,
    callSolveBridge: async payload => {
      const cloneError = cloneable(payload);
      if (cloneError) record('pipeline', 'solve payload cannot cross postMessage (structuredClone fails)', `${cloneError.name}: ${cloneError.message}`, input, i);
      solverInputs.push(payload);
      return solveSquad(buildSolverContext(structuredClone(payload)));
    },
    fetchR2ConceptCandidatesForSolve: options => discovery(faults.r2, options),
    fetchConceptCandidatesForSolve: options => discovery(faults.native, options),
    attachPriceMetaToConceptCandidates: async list => {
      if (faults.prices === 'throw') throw new Error('Simulated price service failure');
      let priced = 0;
      for (const p of list) { if (!p || typeof p !== 'object') continue; const price = priceFor(p); p.solverMarketCost = price; p.marketPrice = price; if (price != null) priced++; }
      return { requested: list.length, priced, missing: list.length - priced, extinct: 0 };
    },
    attachOwnedConsumptionValues: async () => {},
  }, { exclude: PIPELINE_BOUNDARY });

  const byId = new Map(owned.map(p => [String(p.id), p]));
  const started = Date.now();
  let result;
  try {
    result = await api.solveWithConceptFallback({ payload: { _cacheRevision: 'fuzz', eligibilityOperation: plain.eligibilityOperation },
      players: owned, requirements: plain.requirements, requirementsNormalized: transport, requiredPlayers: plain.squadSize ?? size, squadSlots: [],
      filters, playerById: byId, timeoutMs: 20000 });
  } catch (error) {
    if (!/^(Unsupported SBC requirements|Incomplete SBC requirement data)/.test(error?.message ?? '')) {
      record('pipeline', 'solve pipeline rejects', `${error?.constructor?.name}: ${error?.message}`, input, i);
    }
    return;
  }
  const elapsed = Date.now() - started;
  if (elapsed > 15000) record('pipeline', 'solve took longer than 15 s', `${elapsed} ms`, input, i);
  if (!result || typeof result.solved !== 'boolean') { record('pipeline', 'pipeline result has no solved flag', typeof result, input, i); return; }

  const conceptsById = new Map(concepts.map(p => [String(p.id), p]));
  const reference = referenceRules(rules, size);
  if (result.solved) {
    const ids = (result.solutions?.[0] ?? []).filter(id => id != null).map(String);
    if (new Set(ids).size !== ids.length) record('pipeline', 'solution repeats a player id', ids.join(','), input, i);
    const chosen = ids.map(id => byId.get(id) ?? conceptsById.get(id));
    const unknown = ids.filter((id, k) => !chosen[k]);
    if (unknown.length) { record('pipeline', 'solution contains an id the apply path cannot resolve', unknown.join(','), input, i); return; }
    const verdict = validate(chosen, reference, { required: size, eligibilityOperation: operation });
    if (!verdict.valid) record('pipeline', 'solved squad violates the challenge (independent oracle)', verdict.failures.join(','), { ...input, chosen: ids }, i);
    const chosenConcepts = chosen.filter(isConcept);
    if (chosenConcepts.length && !allowed(filters)) record('pipeline', 'concept player used although concepts are disabled/storage-only', `${chosenConcepts.length} concepts`, input, i);
    if (filters.onlyStorage && chosen.some(p => !isConcept(p) && !p.isStorage)) record('pipeline', 'storage-only solve used a non-storage club card', '', input, i);
    if (result.submitReady && chosenConcepts.length) record('pipeline', 'submitReady although the squad needs purchases', `${chosenConcepts.length} concepts`, input, i);
    if (chosenConcepts.length && faults.prices !== 'ok' && result.submitReady !== false) record('pipeline', 'unpriced purchase plan not marked non-submittable', faults.prices, input, i);
    const raw = result.stats?.costBreakdown?.rawSpend;
    if (faults.prices === 'ok' && typeof raw === 'number') {
      const expected = chosenConcepts.reduce((sum, p) => sum + p.solverMarketCost, 0);
      if (raw !== expected) record('pipeline', 'reported spend differs from the chosen cards\' prices', `${raw} vs ${expected}`, input, i);
    }
    for (const p of chosen.filter(isConcept)) {
      const sent = solverInputs.at(-1)?.players?.find(c => String(c.id) === String(p.id));
      if (sent && faults.prices === 'ok' && sent.solverMarketCost !== p.solverMarketCost) record('pipeline', 'solver saw a different price than the quote', `${sent.solverMarketCost} vs ${p.solverMarketCost}`, input, i);
    }
  } else if (faults.r2 === 'ok' && faults.prices === 'ok' && supply.length <= 20 && (allowed(filters) || !concepts.length) && !filters.onlyStorage) {
    // Differential feasibility on small pools: exhaustive oracle vs the real pipeline.
    const legal = allowed(filters) ? supply : owned;
    const unique = [...new Map(legal.map(p => [p.definitionId, p])).values()].length;
    if (unique >= size && legal.length <= 20) {
      const truth = enumerate(legal, reference, { required: size, eligibilityOperation: operation });
      if (truth.feasible) record('pipeline', 'feasible challenge reported unsolvable', `oracle found ${truth.best.ids.join(',')}`, input, i);
    }
  }
}

// ======================= planted-witness targets =======================
// A squad is planted first and the challenge is derived from it, so a solution provably exists
// regardless of pool size. "No solution" is then always wrong, which is exactly the class of the
// earlier "concept fallback on but unsolvable" and "club can do it but solver says impossible" bugs.
KEY.player_level = 17;
const POS = { GK: 0, RB: 3, CB: 5, LB: 7, CDM: 10, RM: 12, CM: 14, LM: 16, CAM: 18, RW: 23, ST: 25, LW: 27 };
const POS_NAME = Object.fromEntries(Object.entries(POS).map(([name, id]) => [id, name]));
const tierOf = rating => (rating >= 75 ? 3 : rating >= 65 ? 2 : 1);
const makeWorld = rng => {
  const leagues = rng.int(5, 16), nations = rng.int(8, 25), clubs = [];
  for (let league = 1; league <= leagues; league++) for (let k = rng.int(3, 6); k > 0; k--) clubs.push({ teamId: 1000 + clubs.length, leagueId: league, home: rng.int(1, nations) });
  return { leagues, nations, clubs };
};
const makeCard = (rng, world, tier, club = rng.pick(world.clubs)) => {
  const rating = tier === 3 ? rng.int(75, 84) : tier === 2 ? rng.int(65, 74) : rng.int(52, 64);
  // Market-like bands: bronze is always cheapest, so a price-sorted cut of a big market is all bronze.
  const price = tier === 3 ? rng.pick([rng.int(8, 14), rng.int(10, 100)]) * 50 : tier === 2 ? rng.int(6, 30) * 50 : rng.int(3, 5) * 50;
  return { rating, teamId: club.teamId, leagueId: club.leagueId, nationId: rng.chance(0.5) ? club.home : rng.int(1, world.nations),
    preferredPositionId: rng.pick(Object.values(POS)), providerRarityCode: rng.chance(0.4) ? 1 : 0, solverMarketCost: price };
};
// Witness shapes: silver-heavy squads mirror Hall of FUT (cheap market mostly bronze); clustered squads stress club/league caps.
const plantWitness = (rng, world, n, shape) => {
  if (shape === 'diverse') {
    // One card per league where possible (the "exactly nine leagues" shape).
    const byLeague = rng.shuffle([...new Set(world.clubs.map(c => c.leagueId))]);
    return Array.from({ length: n }, (_, k) => makeCard(rng, world, rng.pick([2, 3]), rng.pick(world.clubs.filter(c => c.leagueId === byLeague[k % byLeague.length]))));
  }
  const clubs = shape === 'clustered' ? rng.shuffle(world.clubs).slice(0, rng.int(2, 4)) : null;
  return Array.from({ length: n }, (_, k) => {
    const tier = shape === 'silver-heavy' ? (k === 0 && rng.chance(0.5) ? 1 : 2) : shape === 'gold' ? 3 : rng.pick([1, 2, 2, 3]);
    return makeCard(rng, world, tier, clubs ? clubs[k % clubs.length] : undefined);
  });
};
const countBy = (list, key) => list.reduce((m, p) => m.set(p[key], (m.get(p[key]) ?? 0) + 1), new Map());
const deriveRules = (rng, witness, n, { want = [] } = {}) => {
  const kinds = rng.shuffle(['level', 'club_count', 'same_club_count', 'league_count', 'nation_count', 'same_league_count', 'same_nation_count',
    'team_rating', 'nation_id', 'league_id']).slice(0, rng.int(2, 4));
  for (const kind of want) if (!kinds.includes(kind)) kinds.unshift(kind);
  return kinds.map(kind => {
    if (kind === 'level') {
      const tiers = countBy(witness.map(p => ({ t: tierOf(p.rating) })), 't'), [tier, count] = [...tiers.entries()].sort((a, b) => b[1] - a[1])[0];
      return { type: 'player_level', op: 'min', count, value: [tier] };
    }
    if (kind === 'team_rating') return { type: 'team_rating', op: 'min', count: referenceRating(witness) };
    const attr = { club: 'teamId', league: 'leagueId', nation: 'nationId' }[kind.split('_').find(w => ['club', 'league', 'nation'].includes(w))];
    if (kind.startsWith('same_')) return { type: kind, op: 'min', count: Math.max(...countBy(witness, attr).values()) };
    if (kind.endsWith('_count')) return { type: kind, op: rng.pick(['exact', 'exact', 'max', 'min']), count: countBy(witness, attr).size };
    const [value, count] = rng.pick([...countBy(witness, attr).entries()]);
    return { type: kind, op: 'min', count, value: [value] };
  });
};
// Judge: the independent oracle for everything it models, plus an explicit tier count for player_level
// (the oracle has no level predicate). The witness satisfies both by construction.
const judge = (chosen, rules, n) => {
  const failures = [];
  const plain = rules.filter(r => r.type !== 'player_level');
  const verdict = validate(chosen, referenceRules(plain, n), { required: n });
  if (!verdict.valid) failures.push(...verdict.failures);
  for (const r of rules.filter(r => r.type === 'player_level')) {
    const actual = chosen.filter(p => r.value.includes(tierOf(p.rating))).length;
    if (!(r.op === 'min' ? actual >= r.count : r.op === 'max' ? actual <= r.count : actual === r.count)) failures.push(`player_level(${actual}/${r.count})`);
  }
  return failures;
};
// Sanity: the planted squad must pass both judges, otherwise the case (not the product) is wrong.
const witnessProblem = (witnessPlayers, rules, transport, n) => {
  const independent = judge(witnessPlayers, rules, n);
  if (independent.length) return `independent oracle rejects the witness: ${independent.join(',')}`;
  const production = validateSquad({ players: witnessPlayers, requirementsNormalized: transport, squadSlots: [], requiredPlayers: n });
  if (!production.valid) return `production validator rejects the witness: ${JSON.stringify(production.failingRequirements ?? production).slice(0, 200)}`;
  return null;
};
const productionVerdict = (chosen, transport, n) => validateSquad({ players: chosen, requirementsNormalized: transport, squadSlots: [], requiredPlayers: n });
const translateRules = (rules, n, rng) => {
  const challenge = encodeChallenge(rules.map(toAbstract), { size: n, operation: 'AND' }, rng);
  const plain = TRANSLATE.toPlainChallenge(challenge);
  return TRANSLATE.buildSafeNormalizedRequirementsForSolver(plain.requirementsNormalized, plain.requirements);
};
const asPlayer = (card, id, concept) => ({ ...card, id, definitionId: card.definitionId, concept, isConcept: concept, isOwned: !concept,
  rarityId: card.providerRarityCode === 1 ? 1 : 0, rareflag: card.providerRarityCode === 1 ? 1 : 0, preferredPositionName: POS_NAME[card.preferredPositionId],
  alternativePositionIds: [card.preferredPositionId], alternativePositionNames: [POS_NAME[card.preferredPositionId]], isSpecial: false,
  isTradeable: concept, tradable: concept, isUntradeable: !concept, owners: concept ? 2 : 1, solverOwnedValue: 0,
  solverMarketCost: concept ? card.solverMarketCost : null, nativeMetadataVerified: !concept });
const describe = rules => rules.map(r => `${r.type}${r.value ? `=${r.value}` : ''} ${r.op} ${r.count}`).join('; ');

async function clubCase(rng, i) {
  TRANSLATE ??= loadChecked('translate', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver']).api;
  const world = makeWorld(rng), n = rng.pick([11, 11, 11, 7, 5]);
  const shape = rng.pick(['mixed', 'clustered', 'silver-heavy', 'gold', 'diverse', 'diverse']);
  const witness = plantWitness(rng, world, n, shape);
  // Tight pools (one to three spare cards) are where an exact distinct count forces the right card to be dropped.
  const tight = rng.chance(0.4);
  const decoys = Array.from({ length: tight ? rng.int(1, 3) : rng.int(1, 24) }, () =>
    tight ? { ...makeCard(rng, world, rng.pick([2, 3])), leagueId: rng.pick(witness).leagueId } : makeCard(rng, world, rng.pick([1, 2, 2, 3])));
  // Half the time this is generation: every card is a market concept and concepts are allowed.
  const generation = rng.chance(0.5);
  let def = 20000;
  const club = rng.shuffle(witness.map(c => ({ ...c, planted: true })).concat(decoys))
    .map((c, k) => { const d = def++; return asPlayer({ ...c, definitionId: d }, generation ? `concept:${d}` : `owned:${k}`, generation); });
  const rules = deriveRules(rng, witness, n, { want: shape === 'diverse' ? ['league_count'] : rng.chance(0.3) ? ['league_count'] : [] });
  if (shape === 'diverse') rules.find(r => r.type === 'league_count').op = 'exact';
  const transport = translateRules(rules, n, rng);
  const input = { n, shape, tight, generation, rules: describe(rules), club };
  const witnessIssue = witnessProblem(club.filter(p => p.planted), rules, transport, n);
  if (witnessIssue) { record('club', 'fuzz harness error (not a product finding)', witnessIssue, input, i); return; }
  let result;
  try {
    result = solveSquad(buildSolverContext({ players: structuredClone(club), requirementsNormalized: transport, squadSlots: [], requiredPlayers: n,
      filters: { allowConceptPlayers: generation, excludeSpecial: true }, optimize: { globalDeadlineAt: Date.now() + 15000 } }));
  } catch (error) { record('club', 'solver throws on a verifiably possible club challenge', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  if (!result?.solved) {
    const exactDistinct = rules.some(r => ['league_count', 'club_count', 'nation_count'].includes(r.type) && r.op === 'exact');
    record('club', `club can verifiably solve it, solver says no solution (${exactDistinct ? 'with' : 'no'} exact distinct count)`,
      `rules: ${rules.map(r => `${r.type} ${r.op}`).join(', ')}`, input, i); return;
  }
  const byId = new Map(club.map(p => [String(p.id), p]));
  const chosen = (result.solutions?.[0] ?? []).filter(id => id != null).map(id => byId.get(String(id)));
  if (chosen.some(p => !p)) { record('club', 'solution contains a card outside the club', '', input, i); return; }
  const failures = judge(chosen, rules, n);
  if (failures.length) record('club', `solved squad violates the challenge (independent oracle; production validator ${productionVerdict(chosen, transport, n).valid ? 'accepts' : 'also rejects'} it)`, failures.join(','), input, i);
}

// A valid squad inside `pool`, judged by the independent oracle: the planted squad if it survived,
// else the planted squad with each lost card replaced by a kept card with the same league, club,
// nation and tier (a few random combinations). Null means "not proven", never "unsolvable".
function provePoolSolvable(pool, witness, rules, n, rng) {
  const byDef = new Map(pool.map(p => [p.definitionId, p]));
  const kept = witness.map(w => byDef.get(w.definitionId)).filter(Boolean);
  if (kept.length === n) return judge(kept, rules, n).length ? null : { how: 'planted squad kept' };
  const keptDefs = new Set(kept.map(p => p.definitionId));
  const options = witness.filter(w => !keptDefs.has(w.definitionId)).map(w => pool.filter(p => !keptDefs.has(p.definitionId) &&
    p.leagueId === w.leagueId && p.teamId === w.teamId && p.nationId === w.nationId && tierOf(p.rating) === tierOf(w.rating)));
  if (options.some(list => !list.length)) return null;
  for (let attempt = 0; attempt < 40; attempt++) {
    const used = new Set(), squad = kept.slice();
    for (const list of options) {
      const free = list.filter(p => !used.has(p.definitionId));
      if (!free.length) break;
      const pick = attempt ? rng.pick(free) : free.slice().sort((a, b) => b.rating - a.rating)[0];
      used.add(pick.definitionId); squad.push(pick);
    }
    if (squad.length === n && !judge(squad, rules, n).length) return { how: `planted squad repaired with ${n - kept.length} look-alike cards` };
  }
  return null;
}

const CATALOGUE_FILTERS = { onlyDuplicates: false, onlyUntradeables: false, onlyStorage: false, excludedPlayerIds: [], ratingMin: 0, ratingMax: 99,
  allowedCardBuckets: ['common_bronze', 'rare_bronze', 'common_silver', 'rare_silver', 'common_gold', 'rare_gold'], useUnassigned: true,
  excludeTradable: false, excludeSpecial: true, useTotwPlayers: true, useEvolutionPlayers: false, allowConceptPlayers: true,
  preserveValuableCards: false, conceptSwapMinSaving: 0, excludedLeagueIds: [], excludedNationIds: [], preserveOccupiedSlots: true };
async function catalogueCase(rng, i) {
  if (!CATALOGUE) { record('catalogue', 'build has no catalogue selector (target not applicable)', SUT_ROOT, {}, i, 'skipped'); return; }
  TRANSLATE ??= loadChecked('translate', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver']).api;
  const world = makeWorld(rng), n = 11;
  const shape = rng.pick(['silver-heavy', 'silver-heavy', 'clustered', 'mixed']);
  const witness = plantWitness(rng, world, n, shape);
  // Realistic market: the cheapest cards are mostly bronze, silver/gold cost more.
  // Real catalogues hold thousands of eligible cards; the selector keeps 360. Small markets hide selector bugs.
  const market = Array.from({ length: rng.pick([rng.int(400, 900), rng.int(1500, 4000)]) }, () => makeCard(rng, world, rng.pick([1, 1, 1, 1, 2, 2, 3])));
  let def = 60000;
  const rows = rng.shuffle(witness.map(c => ({ ...c, planted: true })).concat(market)).map(c => ({ ...c, definitionId: def++, needsNativeMetadata: true }));
  const owned = Array.from({ length: rng.pick([0, 0, 3, 8]) }, (_, k) => asPlayer({ ...makeCard(rng, world, rng.pick([1, 2])), definitionId: 90000 + k }, `owned:${k}`, false));
  const rules = deriveRules(rng, witness, n, { want: shape === 'silver-heavy' ? ['level'] : shape === 'clustered' ? ['club_count'] : [] });
  const level = rules.find(r => r.type === 'player_level');
  if (level && shape === 'silver-heavy') level.op = rng.pick(['min', 'min', 'exact']);
  const transport = translateRules(rules, n, rng);
  const slots = rows.filter(r => r.planted).map((r, k) => ({ slotIndex: k, index: k, positionName: POS_NAME[r.preferredPositionId], isLocked: null, isEditable: null,
    isBrick: false, isValid: false, item: { id: 0, definitionId: 0, concept: false } }));
  const input = { shape, rules: describe(rules), witness: rows.filter(r => r.planted).map(r => r.definitionId) };
  const witnessIssue = witnessProblem(rows.filter(r => r.planted).map(r => asPlayer(r, `concept:${r.definitionId}`, true)), rules, transport, n);
  if (witnessIssue) { record('catalogue', 'fuzz harness error (not a product finding)', witnessIssue, input, i); return; }
  let selected;
  try {
    selected = CATALOGUE.selectFutggCatalogue(rows, { requirementsNormalized: transport, squadSlots: slots, filters: CATALOGUE_FILTERS,
      ownedDefinitionIds: owned.map(p => String(p.definitionId)), cachedDefinitionIds: [], limit: 360, eligibilityOperation: null }).rows;
  } catch (error) { record('catalogue', 'catalogue selector throws', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  const levelRule = rules.find(r => r.type === 'player_level');
  const tierSupply = levelRule ? selected.filter(p => levelRule.value.includes(tierOf(p.rating))).length : null;
  const players = owned.concat(selected.map(r => asPlayer(r, `concept:${r.definitionId}`, true)));
  let result;
  try {
    result = solveSquad(buildSolverContext({ players, requirementsNormalized: transport, squadSlots: slots, requiredPlayers: n,
      filters: CATALOGUE_FILTERS, optimize: { globalDeadlineAt: Date.now() + 20000 } }));
  } catch (error) { record('catalogue', 'solver throws on a verifiably possible concept challenge', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  if (!result?.solved) {
    // Who lost the squad? If the selected pool still provably holds a valid squad (the planted one, or
    // the planted one repaired with look-alike cards the selector kept), the solver missed it. Otherwise
    // the selector dropped it; whether the kept pool is still solvable is then not proven either way.
    const kept = input.witness.filter(id => selected.some(r => r.definitionId === id)).length;
    const proof = provePoolSolvable(players, rows.filter(r => r.planted).map(r => asPlayer(r, `concept:${r.definitionId}`, true)), rules, n, rng);
    const detail = { ...input, selected: selected.length, tierSupply, witnessKept: kept, proof: proof?.how ?? null };
    const rulesText = `rules: ${rules.map(r => `${r.type} ${r.op}`).join(', ')}`;
    if (proof) record('catalogue', `selected pool provably still solvable (${proof.how}), solver says no solution`, rulesText, detail, i);
    else record('catalogue', 'selector dropped the planted squad (kept pool solvability unproven)',
      levelRule && tierSupply < levelRule.count ? `kept ${tierSupply} cards of the required tier, rule needs ${levelRule.count}` : `kept ${kept} of ${n} planted cards; ${rulesText}`, detail, i);
    return;
  }
  const byId = new Map(players.map(p => [String(p.id), p]));
  const chosen = (result.solutions?.[0] ?? []).filter(id => id != null).map(id => byId.get(String(id)));
  if (chosen.some(p => !p)) { record('catalogue', 'solution contains a card that was never offered', '', input, i); return; }
  const failures = judge(chosen, rules, n);
  if (failures.length) record('catalogue', `solved squad violates the challenge (independent oracle; production validator ${productionVerdict(chosen, transport, n).valid ? 'accepts' : 'also rejects'} it)`, failures.join(','), input, i);
}

// ======================= target: club-known =======================
// Frozen data, not generator output: replay stays valid when the generators change.
const KNOWN_CLUB = JSON.parse(fs.readFileSync(path.join(REPO, 'tests/fixtures/solver-webapp-fuzz/club-known-failing.json'), 'utf8'));
BUDGET['club-known'] = KNOWN_CLUB.cases.length;
async function clubKnownCase(rng, i) {
  TRANSLATE ??= loadChecked('translate', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver']).api;
  const fixture = KNOWN_CLUB.cases[i];
  if (!fixture) return;
  const { n, rules, generation, club } = fixture;
  const transport = translateRules(rules, n, rng);
  const input = { fixture: fixture.name, rules: describe(rules), n, pool: club.length };
  const witness = club.filter(p => fixture.witnessIds.includes(p.id));
  const witnessIssue = witnessProblem(witness, rules, transport, n);
  if (witnessIssue) { record('club-known', 'fuzz harness error (not a product finding)', `${fixture.name}: ${witnessIssue}`, input, i); return; }
  let result;
  try {
    result = solveSquad(buildSolverContext({ players: structuredClone(club), requirementsNormalized: transport, squadSlots: [], requiredPlayers: n,
      filters: { allowConceptPlayers: generation, excludeSpecial: true }, optimize: { globalDeadlineAt: Date.now() + 15000 } }));
  } catch (error) { record('club-known', 'solver throws on a frozen solvable club challenge', `${fixture.name}: ${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  if (!result?.solved) {
    record('club-known', 'regression: frozen provably solvable club challenge reported unsolvable', `${fixture.name}: ${input.rules}`, input, i);
    return;
  }
  const byId = new Map(club.map(p => [String(p.id), p]));
  const chosen = (result.solutions?.[0] ?? []).filter(id => id != null).map(id => byId.get(String(id)));
  const failures = chosen.some(p => !p) ? ['card outside the club'] : judge(chosen, rules, n);
  if (failures.length) record('club-known', 'solved squad violates the challenge (independent oracle)', `${fixture.name}: ${failures.join(',')}`, input, i);
}

// ======================= target: level-locale =======================
// Per language and tier T (bronze, silver):
//   reject  4 cards of T + 7 of T+1 under "Min. 5 Players: <T>". The exact tier gives 4 (invalid);
//           reading the label as a minimum-tier bound gives 11 (wrongly valid).
//   accept  5 cards of T + 6 of a neighbouring tier: a valid quota. Guards against over-strict readings.
//   gate    "Player Level: Min. <T>" (count -1, every player) in that language: 11 cards of T or better
//           is valid; one card below T is not.
const LEVEL_GATE_WORDS = { en: 'Player Level', de: 'Spielerstufe', fr: 'Niveau des joueurs', it: 'Livello giocatori',
  es: 'Nivel de jugadores', pt: 'Nível dos jogadores', nl: 'Spelersniveau' };
const LEVEL_PROBES = Object.keys(LEVEL_LABELS).flatMap(locale => [1, 2].flatMap(tier =>
  ['reject', 'accept', 'gate-accept', 'gate-reject'].map(kind => ({ locale, tier, kind }))));
BUDGET['level-locale'] = LEVEL_PROBES.length;
async function levelLocaleCase(rng, i) {
  TRANSLATE ??= loadChecked('translate', ['toPlainChallenge', 'buildSafeNormalizedRequirementsForSolver']).api;
  const probe = LEVEL_PROBES[i];
  if (!probe) return;
  const { locale, tier, kind } = probe, words = LEVEL_LABELS[locale];
  const n = 11, world = makeWorld(rng), gate = kind.startsWith('gate');
  const tierAt = k => kind === 'reject' ? (k < 4 ? tier : tier + 1) : kind === 'accept' ? (k < 5 ? tier : tier > 1 ? tier - 1 : tier + 1)
    : kind === 'gate-reject' && k === 0 ? tier - 1 : tier + (k % 2);
  if (gate && kind === 'gate-reject' && tier === 1) return; // nothing is below bronze
  const squad = Array.from({ length: n }, (_, k) => asPlayer({ ...makeCard(rng, world, tierAt(k)), definitionId: 70000 + k }, `owned:${k}`, false));
  const rule = gate
    ? { type: 'player_level', op: 'min', count: -1, value: [tier], label: `${LEVEL_GATE_WORDS[locale]}: Min. ${words.tiers[tier]}` }
    : { type: 'player_level', op: 'min', count: 5, value: [tier] };
  rule.label ??= levelLabel(rule, locale);
  const transport = translateRules([rule], n, rng);
  const input = { locale, kind, label: rule.label, tiers: squad.map(p => tierOf(p.rating)) };
  const sent = transport.find(r => r.type === 'player_level');
  if (!sent || !JSON.stringify(sent).includes(words.tiers[tier])) {
    record('level-locale', 'fuzz harness error (not a product finding)', `label did not reach the solver payload: ${rule.label}`, input, i); return;
  }
  const truth = gate ? squad.every(p => tierOf(p.rating) >= tier) : !judge(squad, [rule], n).length;
  if (truth !== (kind === 'accept' || kind === 'gate-accept')) {
    record('level-locale', 'fuzz harness error (not a product finding)', `${kind} probe squad has the wrong truth value`, input, i); return;
  }
  let validator, solved;
  try { validator = productionVerdict(squad, transport, n).valid; }
  catch (error) { record('level-locale', 'production validator throws on a player_level rule', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  try {
    solved = Boolean(solveSquad(buildSolverContext({ players: structuredClone(squad), requirementsNormalized: transport, squadSlots: [], requiredPlayers: n,
      filters: { allowConceptPlayers: false, excludeSpecial: true }, optimize: { globalDeadlineAt: Date.now() + 10000 } }))?.solved);
  } catch (error) { record('level-locale', 'solver throws on a player_level rule', `${error?.constructor?.name}: ${error?.message}`, input, i); return; }
  if (validator !== truth || solved !== truth) {
    const what = gate ? `player_level gate "Min. ${words.tiers[tier]}" misread` : truth ? `player_level quota "${words.tiers[tier]}" rejected a valid squad`
      : `player_level quota "${words.tiers[tier]}" counted other tiers`;
    record('level-locale', `${what} (${locale} label)`,
      `"${rule.label}" should be ${truth ? 'valid' : 'invalid'}; production validator ${validator ? 'accepts' : 'rejects'}, solver ${solved ? 'solves' : 'refuses'}`, input, i);
  }
}

// ======================= runner =======================
const runTarget = async (target, fn) => {
  const total = ITERATIONS ?? BUDGET[target];
  const start = Date.now();
  const indices = ONLY_CASE != null ? [ONLY_CASE] : Array.from({ length: total }, (_, k) => k);
  for (const i of indices) {
    if (process.env.FUZZ_PROGRESS) process.stderr.write(`${target} case ${i}\n`);
    try { await fn(rngFor(target, i), i); }
    catch (error) { record(target, 'fuzz harness error (not a product finding)', `${error?.constructor?.name}: ${error?.message}`, { stack: String(error?.stack).split('\n').slice(0, 4) }, i); }
  }
  const found = [...findings.values()].filter(f => f.target === target);
  console.log(`${target.padEnd(13)} ${String(indices.length).padStart(5)} cases  ${String(found.length).padStart(3)} distinct findings  ${((Date.now() - start) / 1000).toFixed(1)}s`);
  const perInvariant = new Map();
  for (const f of found) {
    const key = `[${f.class}] ${f.invariant}`;
    perInvariant.set(key, (perInvariant.get(key) ?? 0) + f.count);
  }
  for (const [invariant, count] of [...perInvariant].sort((a, b) => CLASSES.indexOf(a[0].slice(1, a[0].indexOf(']'))) - CLASSES.indexOf(b[0].slice(1, b[0].indexOf(']'))))) {
    console.log(`    ${String(count).padStart(5)} cases  ${invariant}`);
  }
};
const targets = { requirements: requirementsCase, players: playersCase, pipeline: pipelineCase, club: clubCase, catalogue: catalogueCase,
  'club-known': clubKnownCase, 'level-locale': levelLocaleCase };
for (const target of TARGETS) {
  if (!targets[target]) throw Error(`Unknown target ${target}. Known: ${Object.keys(targets).join(', ')}`);
  await runTarget(target, targets[target]);
}

// Provenance: which fuzzer produced these cases and which build was judged.
const sha256 = file => { try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return null; } };
const git = (...gitArgs) => { try { return execFileSync('git', ['-C', REPO, ...gitArgs], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
const FUZZER_FILES = ['tests/solver-webapp-fuzz.mjs', 'tests/solver-webapp-fuzz-loader.mjs', 'tests/solver-contract-reference.mjs',
  'tests/fixtures/solver-webapp-fuzz/club-known-failing.json', 'solver/solver.js'];
const SUT_FILES = ['page/ea-data-bridge.js', 'page/futgg-catalogue.js', 'solver/solver.js'];
const provenance = {
  fuzzer: { gitHead: git('rev-parse', 'HEAD'), uncommittedFuzzerChanges: Boolean(git('status', '--porcelain', '--', ...FUZZER_FILES)),
    files: Object.fromEntries(FUZZER_FILES.map(file => [file, sha256(path.join(REPO, file))])) },
  sut: { root: SUT_ROOT, files: Object.fromEntries(SUT_FILES.map(file => [file, sha256(path.join(SUT_ROOT, file))])) },
  node: process.version,
};

const ran = new Set(TARGETS);
const fixedSinceBaseline = BASELINE?.seed === SEED ? (BASELINE.entries ?? []).filter(entry => ran.has(entry.target))
  .flatMap(entry => entry.cases.filter(caseIndex => (ONLY_CASE == null || caseIndex === ONLY_CASE) &&
    caseIndex < (ITERATIONS ?? BUDGET[entry.target] ?? Infinity) && !baselineSeen.has(baselineKey(entry.target, entry.invariant, caseIndex)))
    .map(caseIndex => ({ target: entry.target, invariant: entry.invariant, case: caseIndex }))) : [];
if (UPDATE_BASELINE) {
  const keep = (BASELINE?.seed === SEED ? BASELINE.entries ?? [] : []).filter(entry => !ran.has(entry.target));
  const fresh = [...findings.values()].filter(f => ['correctness', 'robustness', 'baselined'].includes(f.class))
    .map(f => ({ target: f.target, invariant: f.invariant, cases: [...new Set(f.allCases)].sort((a, b) => a - b) }));
  const merged = new Map();
  for (const entry of [...keep, ...fresh]) {
    const k = `${entry.target}|${entry.invariant}`;
    merged.set(k, { ...entry, cases: [...new Set([...(merged.get(k)?.cases ?? []), ...entry.cases])].sort((a, b) => a - b) });
  }
  fs.writeFileSync(BASELINE_FILE, JSON.stringify({ description: 'Known solver-webapp-fuzz findings for this seed. Cases listed here do not fail the run; new ones do. Regenerate with --update-baseline after reviewing them.',
    seed: SEED, updatedAt: new Date().toISOString().slice(0, 10), entries: [...merged.values()].sort((a, b) => a.target.localeCompare(b.target) || a.invariant.localeCompare(b.invariant)) }, null, 1) + '\n');
  console.log(`Baseline rewritten: ${BASELINE_FILE}`);
}
const report = [...findings.values()].sort((a, b) => CLASSES.indexOf(a.class) - CLASSES.indexOf(b.class) || b.count - a.count);
const byClass = Object.fromEntries(CLASSES.map(cls => [cls, report.filter(f => f.class === cls).reduce((n, f) => n + f.count, 0)]));
const runDir = path.join(OUT_ROOT, `${new Date().toISOString().replace(/[:.]/g, '-')}-seed${SEED}-${path.basename(SUT_ROOT)}`);
fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(path.join(runDir, 'findings.json'), JSON.stringify({ seed: SEED, targets: TARGETS, strict: STRICT, provenance, byClass,
  baseline: { file: path.relative(REPO, BASELINE_FILE), applied: BASELINE?.seed === SEED, fixedSinceBaseline }, findings: report }, null, 2));
for (const cls of CLASSES) {
  const group = report.filter(f => f.class === cls);
  if (!group.length) continue;
  console.log(`\n== ${cls} (${byClass[cls]} cases)`);
  for (const f of group) console.log(`[${f.target}] ${f.invariant}  x${f.count}\n  ${f.message}\n  ${f.example.replay}`);
}
console.log(`\nfindings by class: ${CLASSES.map(cls => `${cls} ${byClass[cls]}`).join(', ')}`);
if (fixedSinceBaseline.length) console.log(`${fixedSinceBaseline.length} baselined case(s) no longer fail; prune with --update-baseline: ${
  fixedSinceBaseline.slice(0, 8).map(c => `${c.target}#${c.case}`).join(', ')}${fixedSinceBaseline.length > 8 ? ', ...' : ''}`);
console.log(`Report: ${runDir}`);
const failing = byClass.correctness + byClass.harness + (STRICT ? byClass.robustness : 0);
process.exitCode = failing ? 1 : 0;
