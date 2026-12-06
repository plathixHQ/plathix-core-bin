'use strict';

/**
 * The canary of `js-mutate`: proves that the mutator can catch and can tell "survived" from "crashed". Fixtures are not
 * written by hand: every kind of the registry (`kinds.js`) carries an `example` (code + a weak test + a dense test), the canary
 * walks the registry and for EVERY kind requires: the weak test — a survivor (exit 1, SURVIVED ≥ 1, no INVALID, no tool
 * failure), the dense test — every mutant caught (exit 0). Separately: failures (unknown kind, no file, red baseline, empty
 * set) must give exit 2, not 1 and not 0, and `verdict()` and `defineKind()` are checked on deliberately bad input. Without it
 * "everything caught" could mean "the mutator mutates nothing".
 *
 * It knows nothing about the product's layout and keeps no list of directories: the fixtures live in a throw-away product of
 * its own (a temporary directory that borrows only the real product's `node_modules`, so the real jest, babel and webpack run),
 * and the real product is checked by what must hold for any product — the mutated set is the build graph, is not empty and
 * holds no test or fixture file. The root is `product-root.js`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { productRoot } = require('../lib/product-root.js');
const { KINDS, defineKind } = require('./kinds.js');
const { verdict } = require('./verdict.js');
const { runtimeFiles } = require('./runtime-files.js');

const ROOT = productRoot();
const MUTATOR = path.join(__dirname, '..', '..', 'bin', 'js-mutate.js');

let failed = false;
const ok = (msg) => console.log(`  ok   ${msg}`);
const fail = (msg) => {
  console.error(`  FAIL ${msg}`);
  failed = true;
};
const check = (cond, msg) => (cond ? ok(msg) : fail(msg));

/** Runs the mutator; the report comes from its last `js-mutate-report:` line. */
function mutate(args, root) {
  const r = spawnSync(process.execPath, [MUTATOR, ...args], { cwd: root, env: { ...process.env, PLATHIX_PRODUCT_ROOT: root }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const line = (r.stdout || '').split('\n').reverse().find((l) => l.startsWith('js-mutate-report: '));
  let report = null;
  try {
    report = line ? JSON.parse(line.slice('js-mutate-report: '.length)) : null;
  } catch (e) {
    report = null;
  }
  return { status: r.status, report, stderr: r.stderr };
}

/** What must hold for any product: the mutated set is the build graph, it is not empty and it holds no tests. */
async function realCoverage() {
  const { files } = await runtimeFiles();
  check(files.length > 0, 'the mutated set of the product is not empty');
  check(!files.some((f) => /__tests__|__fixtures__|\.test\.js$/.test(f)), 'the mutated set holds no tests and no fixtures');
}

/**
 * A throw-away product for the fixtures: its own config files, the real product's node_modules. Nothing is written into the
 * real product, so the canary needs no directory of it and leaves nothing in it.
 */
function makeProduct() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plx-canary-'));
  // The names are resolved when jest loads the files, where the pnpm-aware NODE_PATH of the product's jest shim is in force.
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"mutation-canary","version":"1.0.0","private":true}');
  fs.writeFileSync(path.join(dir, 'babel.config.js'), "module.exports = { presets: [ require.resolve( '@wordpress/babel-preset-default' ) ] };\n");
  fs.writeFileSync(path.join(dir, 'jest.config.js'), "module.exports = require( '@wordpress/jest-preset-default' );\n");
  return dir;
}

function selfChecks() {
  const good = { total: 3, caught: 3, survived: 0, invalid: 0, crashed: 0, toolError: null };
  const cases = [
    ['no report', undefined, 2],
    ['report is not an object', 'x', 2],
    ['tool failure', { ...good, toolError: 'boom' }, 2],
    ['field is not a number', { ...good, caught: '3' }, 2],
    ['counts do not add up', { ...good, caught: 2 }, 2],
    ['jest died on a mutant', { ...good, caught: 2, crashed: 1 }, 2],
    ['no crashed field', { total: 3, caught: 3, survived: 0, invalid: 0, toolError: null }, 2],
    ['empty set', { ...good, total: 0, caught: 0 }, 2],
    ['a survivor', { ...good, caught: 2, survived: 1 }, 1],
    ['an unchecked mutant', { ...good, caught: 2, invalid: 1 }, 1],
    ['all caught', good, 0],
  ];
  for (const [name, report, code] of cases) {
    check(verdict(report).exitCode === code, `verdict: ${name} → ${code}`);
  }
  check(verdict({ ...good, total: 0, caught: 0 }, { expectNonEmpty: false }).exitCode === 0, 'verdict: an empty set without the requirement → 0 (a PR without changed lines)');

  const bad = [
    ['no id', { id: '', nodes: ['X'], apply() {}, example: { code: 'a', weakTest: 'b', denseTest: 'c' } }],
    ['no example', { id: 'x1', nodes: ['X'], apply() {} }],
    ['empty example', { id: 'x2', nodes: ['X'], apply() {}, example: { code: '', weakTest: 'b', denseTest: 'c' } }],
    ['identical tests', { id: 'x3', nodes: ['X'], apply() {}, example: { code: 'a', weakTest: 'b', denseTest: 'b' } }],
    ['taken id', { id: KINDS[0].id, nodes: ['X'], apply() {}, example: { code: 'a', weakTest: 'b', denseTest: 'c' } }],
  ];
  for (const [name, def] of bad) {
    let threw = false;
    try {
      defineKind(def);
    } catch (e) {
      threw = true;
    }
    check(threw, `defineKind refuses: ${name}`);
  }
}

async function main() {
  const product = makeProduct();
  const dir = 'canary';
  const abs = path.join(product, dir);
  const write = (rel, text) => {
    const file = path.join(abs, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const run = (kind, side) => mutate(['--all', '--kind', kind, '--files', `${dir}/${kind}/${side}/mod.js`, '--mode', 'block'], product);

  try {
    selfChecks();
    await realCoverage();

    for (const kind of KINDS) {
      for (const side of ['weak', 'dense']) {
        write(`${kind.id}/${side}/mod.js`, kind.example.code);
        write(`${kind.id}/${side}/__tests__/${side}.test.js`, side === 'weak' ? kind.example.weakTest : kind.example.denseTest);
      }
      const weak = run(kind.id, 'weak');
      check(weak.status === 1 && weak.report && weak.report.toolError === null && weak.report.survived >= 1 && weak.report.invalid === 0 && weak.report.total >= 1,
        `${kind.id}: weak test — the mutant survived (exit 1)`);
      const dense = run(kind.id, 'dense');
      check(dense.status === 0 && dense.report && dense.report.total >= 1 && dense.report.caught === dense.report.total,
        `${kind.id}: dense test — every mutant caught (exit 0)`);
    }

    // Tool failures are exit 2, not "survived" (1) and not "success" (0).
    const first = KINDS[0].id;
    const unknown = mutate(['--all', '--kind', 'no-such-kind', '--files', `${dir}/${first}/weak/mod.js`], product);
    check(unknown.status === 2, 'an unknown mutation kind → exit 2');
    const missing = mutate(['--all', '--files', `${dir}/${first}/no-such-file.js`], product);
    check(missing.status === 2, 'a missing file → exit 2');

    write('red/mod.js', KINDS[0].example.code);
    write('red/__tests__/red.test.js', "it( 'red on its own', () => { expect( 1 ).toBe( 2 ); } );\nrequire( '../mod.js' );\n");
    const red = mutate(['--all', '--kind', first, '--files', `${dir}/red/mod.js`], product);
    check(red.status === 2, 'a red baseline → exit 2 (a weak test cannot "survive" because of a red baseline)');

    // The product dies of an uncaught error outside a test (an unhandled rejection): jest cannot write the result, but this is
    // behaviour the mutant broke, not an environment failure — the mutant is caught, and the report counts it separately.
    write('uncaught/mod.js', 'export function seven() {\n    return 7;\n}\n');
    write('uncaught/__tests__/uncaught.test.js', "import { seven } from '../mod.js';\nafterAll( () => {\n\tif ( seven() !== 7 ) {\n\t\tPromise.reject( new TypeError( 'late' ) );\n\t}\n} );\nit( 'seven is a number', () => { expect( typeof seven() ).toBe( 'number' ); } );\n");
    const uncaught = mutate(['--all', '--kind', 'return-undefined', '--files', `${dir}/uncaught/mod.js`], product);
    check(uncaught.status === 0 && uncaught.report && uncaught.report.uncaught === 1 && uncaught.report.caught === 1 && uncaught.report.crashed === 0,
      'an uncaught product error on a mutant → caught, counted separately');

    // A file without a single mutant: "nothing was checked" is not a success.
    write('empty/mod.js', 'export const x = 1;\n');
    write('empty/__tests__/empty.test.js', "import { x } from '../mod.js';\nit( 'x', () => { expect( x ).toBe( 1 ); } );\n");
    const empty = mutate(['--all', '--files', `${dir}/empty/mod.js`], product);
    check(empty.status === 2, 'an empty set of mutants → exit 2');

    // jest dies on a mutant (the process ends without a result): a tool failure, not "caught"; an old mutator counted any non-zero code as caught.
    write('crash/mod.js', 'export function seven() {\n    return 7;\n}\n');
    write('crash/__tests__/crash.test.js', "import { seven } from '../mod.js';\nif ( seven() !== 7 ) {\n\tprocess.exit( 9 );\n}\nit( 'seven', () => { expect( seven() ).toBe( 7 ); } );\n");
    const crash = mutate(['--all', '--kind', 'return-undefined', '--files', `${dir}/crash/mod.js`], product);
    check(crash.status === 2 && crash.report && crash.report.crashed === 1 && crash.report.caught === 0, 'jest died on a mutant → exit 2, not "caught"');
  } finally {
    fs.rmSync(product, { recursive: true, force: true });
  }
  process.exit(failed ? 1 : 0);
}

module.exports = {
  main: () => main().catch((e) => {
    console.error(e && e.message ? e.message : e);
    process.exit(2);
  }),
};
