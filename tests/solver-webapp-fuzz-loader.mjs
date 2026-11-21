// Loads named top-level declarations from page/ea-data-bridge.js into a VM,
// together with every top-level declaration they reference (static closure).
// The page script is one large IIFE, so its top-level declarations sit at a
// two-space indent. Nothing here reimplements production logic.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// FUZZ_ROOT points at another build (e.g. an older packaged extension) to fuzz its page code instead.
export const SUT_ROOT = path.resolve(process.env.FUZZ_ROOT || REPO);
const SOURCE = fs.readFileSync(path.join(SUT_ROOT, 'page/ea-data-bridge.js'), 'utf8').replace(/\r\n/g, '\n');
const DECLARATION = /\n  (?:const|let|var|async function|function) ([A-Za-z_$][\w$]*)\b/g;

const declarations = (() => {
  const found = [];
  for (const match of SOURCE.matchAll(DECLARATION)) found.push({ name: match[1], start: match.index + 1 });
  const byName = new Map();
  found.forEach((entry, i) => {
    const end = found[i + 1]?.start ?? SOURCE.length;
    // Stop at the first line that leaves the IIFE's top level (the closing "})();").
    let text = SOURCE.slice(entry.start, end);
    const close = text.search(/\n\}\)\(\);?/);
    if (close >= 0) text = text.slice(0, close);
    // Top-level statements between two declarations (hook installs, listeners, polling starts) are not
    // part of the preceding declaration and must not run in the VM: cut the chunk at the first one.
    const stray = text.search(/\n  (?:[A-Za-z_$][\w$.]*\s*\(|(?:try|if|for|while|void|await|window|document)\b)/);
    if (stray >= 0) text = text.slice(0, stray);
    if (!byName.has(entry.name)) byName.set(entry.name, text);
  });
  return byName;
})();

const IDENTIFIER = /[A-Za-z_$][\w$]*/g;
const referencedDeclarations = text => {
  const names = new Set();
  // Strip line comments roughly; over-inclusion only loads more real code. "//" after ":" or a quote is
  // a URL or string, not a comment, so the rest of that line still counts (under-inclusion is unsafe).
  for (const match of text.replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1').matchAll(IDENTIFIER)) {
    if (declarations.has(match[0])) names.add(match[0]);
  }
  return names;
};

export function closureOf(names, { exclude = new Set() } = {}) {
  const order = [], seen = new Set();
  const visit = name => {
    if (seen.has(name) || exclude.has(name)) return;
    seen.add(name);
    const text = declarations.get(name);
    if (text == null) throw Error(`Production seam changed: ${name} is not a top-level declaration`);
    for (const dependency of referencedDeclarations(text)) if (dependency !== name) visit(dependency);
    order.push(name);
  };
  for (const name of names) visit(name);
  return order;
}

// Builds a context exposing `names`. Declarations whose initializer needs the
// live web app (DOM, EA services) fail to evaluate; they are reported, not hidden.
export function loadPage(names, globals = {}, { exclude = [] } = {}) {
  const window = { location: { href: 'https://www.ea.com/ea-sports-fc/ultimate-team/web-app/' }, ...globals.window };
  const context = vm.createContext({
    Map, Set, WeakMap, WeakSet, Date, Math, JSON, Promise, Array, Object, Number, String, Boolean, Symbol, Error, TypeError,
    RangeError, RegExp, Intl, structuredClone, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    console: { log() {}, warn() {}, info() {}, debug() {}, error() {} },
    document: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {}, classList: { add() {}, remove() {} } }),
      addEventListener() {}, body: { appendChild() {} }, documentElement: {} },
    // EA web-app globals that page code reads with optional chaining (an undeclared name would still throw).
    services: {}, factories: {}, ...globals, window,
  });
  context.globalThis = context;
  const order = closureOf(names, { exclude: new Set(exclude) });
  const failed = [];
  for (const name of order) {
    try {
      vm.runInContext(`${declarations.get(name)}\nthis.${name}=${name};`, context, { timeout: 2000, filename: `ea-data-bridge.js#${name}` });
    } catch (error) {
      failed.push({ name, error: String(error?.message || error).split('\n')[0] });
    }
  }
  const missing = names.filter(name => !(name in context));
  if (missing.length) throw Error(`Could not load ${missing.join(', ')}: ${JSON.stringify(failed)}`);
  return { api: context, loaded: order, failed };
}
