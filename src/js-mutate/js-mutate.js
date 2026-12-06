'use strict';

/**
 * JS mutation testing: one distortion per condition, operator, branch and function body in the CHANGED lines of a file; after
 * each, the tests that touch the file. A mutant after which the tests stay green is SURVIVED (no test notices the line); a
 * mutant that does not parse as JS is INVALID (not checked, also red). The parser is the same babel jest uses (taken from
 * the product's `@wordpress/jest-preset-default`; nothing is installed).
 *
 * Usage (from the product root, or with PLATHIX_PRODUCT_ROOT):
 *   js-mutate --base <ref> [--files a.js,b.js] [--all] [--mode block|report] [--timeout <sec>] [--only <part of the mutation detail>] [--kind <kind id>]
 * By default the lines changed against `merge-base(<ref>, HEAD)` are mutated, in the files that reach a webpack bundle.
 * `--all` — every line of every such file (the nightly run). Source files are restored on any exit.
 * The kinds live in `kinds.js` (each with its proof), the outcome is decided by `verdict.js`: exit 0 — all caught, 1 —
 * survivors or INVALID, 2 — the run proved nothing (tool failure, red baseline, empty set). Exit 2 is red in every mode.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { productRoot } = require('../lib/product-root.js');
const { KINDS } = require('./kinds.js');
const { verdict } = require('./verdict.js');
const { runtimeFiles } = require('./runtime-files.js');

const ROOT = productRoot();
const JEST = path.join(ROOT, 'node_modules', '.bin', 'jest');

/** babel from the product's own jest preset, resolved lazily so a product without it is refused with a reason, not a crash. */
function loadBabel() {
  const requireFromPreset = createRequire(require.resolve('@wordpress/jest-preset-default/package.json', { paths: [ROOT] }));
  const requireFromCore = createRequire(requireFromPreset.resolve('@babel/core'));
  return { parser: requireFromCore('@babel/parser'), traverse: requireFromCore('@babel/traverse').default };
}

function parseArgs(argv) {
  const opt = { base: '', files: [], all: false, mode: 'block', timeout: 120 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') {
      opt.base = argv[++i];
    } else if (a === '--files') {
      opt.files = argv[++i].split(',').filter(Boolean);
    } else if (a === '--all') {
      opt.all = true;
    } else if (a === '--only') {
      opt.only = argv[++i];
    } else if (a === '--kind') {
      opt.kind = argv[++i];
    } else if (a === '--mode') {
      opt.mode = argv[++i];
    } else if (a === '--timeout') {
      opt.timeout = parseInt(argv[++i], 10);
    } else {
      throw new Error(`unknown argument ${a}`);
    }
  }
  return opt;
}

function git(args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  }
  return r.stdout;
}

function changedFiles(base) {
  const out = git(['diff', '--no-renames', '--name-only', '--diff-filter=AM', base, 'HEAD']);
  return out.split('\n').filter((file) => file.endsWith('.js'));
}

/** @returns {Array<[number, number]>} changed line ranges of the file relative to base */
function changedRanges(base, file) {
  const diff = git(['diff', '-U0', '--no-color', base, '--', file]);
  const ranges = [];
  for (const line of diff.split('\n')) {
    const m = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      const from = parseInt(m[1], 10);
      const count = m[2] === undefined ? 1 : parseInt(m[2], 10);
      ranges.push([from, from + Math.max(count, 1) - 1]);
    }
  }
  return ranges;
}

function parse(babel, code) {
  return babel.parser.parse(code, { sourceType: 'module', plugins: ['jsx', 'classProperties', 'optionalChaining', 'nullishCoalescingOperator'], errorRecovery: false });
}

/** @returns {Array<{start:number,end:number,text:string,line:number,detail:string,kind:string}>} */
function mutationsOf(babel, code, inRange, kindId) {
  const ast = parse(babel, code);
  const muts = [];
  const src = (node) => code.slice(node.start, node.end);
  const kinds = KINDS.filter((k) => !kindId || k.id === kindId);
  if (kinds.length === 0) {
    throw new Error(`unknown mutation kind: ${kindId}`);
  }
  const byNode = {};
  for (const kind of kinds) {
    const add = (node, text, detail) => {
      if (inRange(node.loc.start.line, node.loc.end.line)) {
        muts.push({ start: node.start, end: node.end, text, line: node.loc.start.line, detail, kind: kind.id });
      }
    };
    for (const type of kind.nodes) {
      (byNode[type] = byNode[type] || []).push((p) => kind.apply(p, { add, src }));
    }
  }
  const visitors = {};
  for (const [type, fns] of Object.entries(byNode)) {
    visitors[type] = (p) => fns.forEach((fn) => fn(p));
  }
  babel.traverse(ast, visitors);
  // The same span with the same text is one mutant.
  const seen = new Set();
  return muts.filter((m) => {
    const key = `${m.start}:${m.end}:${m.text}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function relatedTests(file) {
  const r = spawnSync(JEST, ['--listTests', '--findRelatedTests', file], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    throw new Error(`jest --listTests failed for ${file}: ${r.stderr}`);
  }
  return r.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}

/** The reason of the last 'tool' answer: without it a "tool failure" cannot be diagnosed. */
let lastToolReason = '';

/**
 * One jest run. The outcome comes from its JSON, not from the exit code: "red" is failed checks or a suite that did not load
 * (the mutant broke the module); "timeout" — the mutant hung (killed); everything else is a tool failure (jest did not start,
 * no result, the result cannot be read, no tests ran) — it is NOT counted as "the mutant was caught".
 * @returns {'green'|'red'|'uncaught'|'timeout'|'tool'}
 */
function runTests(tests, timeout) {
  // jest's shim is started directly (it does `exec node`, same PID) in one process (--runInBand) and killed with SIGKILL on
  // timeout: a mutant with an endless loop leaves no orphaned workers that keep burning CPU after the mutator has moved on.
  // The run's outcome is written by a reporter (jest-result-reporter.js, `onRunComplete`, synchronously before exit):
  // `--json`/`--outputFile`/a processor are lost together with the process on a red `--bail` run, and "the tests went red"
  // could not be told from "jest crashed".
  const dir = path.join(ROOT, 'node_modules', '.cache', 'js-mutate');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `result-${process.pid}.json`);
  fs.rmSync(out, { force: true });
  try {
    const r = spawnSync(JEST, ['--runTestsByPath', ...tests, '--bail', '--silent', '--watchman=false', '--runInBand', `--reporters=${path.join(__dirname, 'jest-result-reporter.js')}`], {
      cwd: ROOT, env: { ...process.env, JS_MUTATE_RESULT: out }, encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 64 * 1024 * 1024, killSignal: 'SIGKILL',
    });
    if (r.error && r.error.code === 'ETIMEDOUT') {
      return 'timeout';
    }
    if (r.error || r.status === null) {
      lastToolReason = r.error ? `${r.error.code || r.error.message}` : `the process was killed by signal ${r.signal}`;
      return 'tool';
    }
    let result;
    try {
      result = JSON.parse(fs.readFileSync(out, 'utf8'));
    } catch (e) {
      // No result. If jest exited with code 1 and Node left the `Node.js v…` trailer and an error type, the product died of an
      // uncaught error outside a test (an unhandled rejection): that is behaviour the mutant broke, not an environment failure —
      // the same tests on the same file without the mutant are green (the baseline run). A signal, no jest, no trailer — a tool failure.
      const err = String(r.stderr);
      if (r.status === 1 && /^Node\.js v\d+/m.test(err) && /^\w*Error\b/m.test(err)) {
        return 'uncaught';
      }
      lastToolReason = `jest wrote no result (${e.message}); exit code ${r.status}; stderr: ${err.slice(-200)}`;
      return 'tool';
    }
    if (result.numFailedTests > 0 || result.numFailedTestSuites > 0 || result.numRuntimeErrorTestSuites > 0) {
      return 'red';
    }
    // `success` is not computed yet at onRunComplete: green means tests ran, nothing failed and the exit code is 0.
    if (result.numTotalTests > 0 && r.status === 0) {
      return 'green';
    }
    lastToolReason = `jest gave neither a green nor a red result (tests=${result.numTotalTests}, exit code ${r.status})`;
    return 'tool';
  } finally {
    fs.rmSync(out, { force: true });
  }
}

const originals = new Map();
function restoreAll() {
  for (const [file, text] of originals) {
    fs.writeFileSync(path.join(ROOT, file), text);
  }
}
process.on('exit', restoreAll);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => process.exit(130));
}

async function run(opt, report) {
  if (!opt.all && !opt.base) {
    throw new Error('--base <ref> or --all is required');
  }
  if (!fs.existsSync(JEST)) {
    throw new Error(`jest is missing: ${JEST} (the product root is ${ROOT})`);
  }
  const babel = loadBabel();
  const base = opt.all ? '' : git(['merge-base', opt.base, 'HEAD']).trim();
  let files;
  if (opt.files.length > 0) {
    files = opt.files;
  } else if (opt.all) {
    // The set of files comes from one source — the build graph (runtime-files.js).
    files = (await runtimeFiles()).files;
  } else {
    // Files changed against the base that reached a bundle: tests and everything outside the bundles are not in the graph.
    const built = new Set((await runtimeFiles()).files);
    files = changedFiles(base).filter((file) => built.has(file));
  }
  report.files = files.length;

  for (const file of files) {
    const full = path.join(ROOT, file);
    const code = fs.readFileSync(full, 'utf8');
    const ranges = opt.all ? null : changedRanges(base, file);
    const inRange = (from, to) => ranges === null || ranges.some(([a, b]) => from <= b && to >= a);
    let muts;
    try {
      muts = mutationsOf(babel, code, inRange, opt.kind).filter((m) => !opt.only || m.detail.includes(opt.only));
    } catch (e) {
      if (/unknown mutation kind/.test(e.message)) {
        throw e;
      }
      console.log(`${file}\tdoes not parse: ${e.message}`);
      report.total++;
      report.invalid++;
      continue;
    }
    if (muts.length === 0) {
      continue;
    }
    const tests = relatedTests(file);
    if (tests.length === 0) {
      report.untested += muts.length;
      report.total += muts.length;
      report.survived += muts.length;
      console.log(`${file}\tno test touches the file (${muts.length} mutants unchecked)\tSURVIVED`);
      continue;
    }
    const baseline = runTests(tests, opt.timeout * 2);
    if (baseline !== 'green') {
      throw new Error(`the baseline test run is not green (${baseline}${baseline === 'tool' ? `: ${lastToolReason}` : ''}) for ${file}: mutants would prove nothing`);
    }
    const ownDir = `${path.join(ROOT, path.dirname(file))}${path.sep}__tests__${path.sep}`;
    const own = tests.filter((t) => t.startsWith(ownDir));
    originals.set(file, code);
    for (const m of muts) {
      report.total++;
      const mutated = code.slice(0, m.start) + m.text + code.slice(m.end);
      try {
        parse(babel, mutated);
      } catch (e) {
        report.invalid++;
        console.log(`${file}:${m.line}\t${m.detail}\tINVALID`);
        continue;
      }
      fs.writeFileSync(full, mutated);
      // The tests next to the file go first (`<dir>/__tests__`): red there means the mutant is caught quickly; green does not
      // prove survival — the rest of the related tests run then.
      let state = own.length > 0 ? runTests(own, opt.timeout) : 'green';
      if (state === 'green') {
        state = runTests(tests, opt.timeout);
      }
      fs.writeFileSync(full, code);
      if (state === 'uncaught') {
        report.caught++;
        report.uncaught++;
        continue;
      }
      if (state === 'tool') {
        // Not counted as caught, and the run is not aborted: the next mutants still prove something, and every such place is visible at once.
        report.crashed++;
        report.crashes.push(`${file}:${m.line} (${m.detail}): ${lastToolReason}`.slice(0, 300));
        continue;
      }
      if (state === 'green') {
        report.survived++;
        console.log(`${file}:${m.line}\t${m.detail}\tSURVIVED\t${code.slice(m.start, m.end).replace(/\s+/g, ' ').slice(0, 70)}`);
      } else {
        report.caught++;
        if (state === 'timeout') {
          report.timedOut++;
        }
      }
    }
    originals.delete(file);
  }
}

async function main() {
  const report = { files: 0, total: 0, caught: 0, survived: 0, invalid: 0, timedOut: 0, untested: 0, crashed: 0, uncaught: 0, crashes: [], toolError: null };
  let opt = null;
  try {
    opt = parseArgs(process.argv.slice(2));
    await run(opt, report);
  } catch (e) {
    report.toolError = e && e.message ? e.message : String(e);
  }
  // An empty set is not a success where the set is given explicitly (--all, --files); in the PR path "no changed lines" is normal.
  const result = verdict(report, { expectNonEmpty: Boolean(opt && (opt.all || opt.files.length > 0)) });
  const mode = opt ? opt.mode : 'block';
  console.log(`js-mutate: files=${report.files} mutants=${report.total} caught=${report.caught} SURVIVED=${report.survived} INVALID=${report.invalid} timed_out=${report.timedOut} uncaught=${report.uncaught} mode=${mode}`);
  for (const crash of report.crashes) {
    console.log(`  jest died on a mutant: ${crash}`);
  }
  console.log(`js-mutate-report: ${JSON.stringify(report)}`);
  if (result.exitCode === 2) {
    console.error(`js-mutate: THE RUN PROVED NOTHING — ${result.reason}`);
  }
  process.exitCode = result.exitCode === 2 ? 2 : (mode === 'block' ? result.exitCode : 0);
}

module.exports = { main };
