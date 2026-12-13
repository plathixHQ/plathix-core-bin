'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detect } = require('./lib/plugin-context');
const { stageTrackedTree, removeTestFiles, removeSourceOnlyFiles } = require('./lib/stage-tree');
const { run: exec } = require('./lib/run');
const { matches } = require('./lib/fnmatch');
const { which } = require('./lib/run');
const { findGate } = require('./lib/gates');
const { devToolsAutoload } = require('./lib/dev-tools');

const STEPS = {};

const fail = (message) => {
  throw new Error(`BUILD BLOCKED: ${message}`);
};

const readJson = (file, what) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fail(`${what} could not be read: ${file}`);
  }
};

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

const fill = (template, vars) => template.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : fail(`unknown variable in template: {${k}}`)));

/** The first `X.Y.Z` version from the catalog's main file header; empty if there is no header. */
function baseVersion(dir, profileRoot) {
  const ctx = detect(dir, profileRoot);
  const head = fs.readFileSync(path.join(dir, ctx.mainFile), 'utf8');
  const m = /^ \* Version:[ \t]*([0-9]+\.[0-9]+\.[0-9]+)/m.exec(head);
  return m ? m[1] : fail(`version X.Y.Z not found in ${ctx.mainFile}`);
}

const bin = (name) => path.join(__dirname, '..', 'bin', `${name}.js`);

function node(script, args, opts = {}) {
  // Step output goes to the log (stderr): the build's standard output is reserved for the `OUT=…` report.
  const r = spawnSync(process.execPath, [script, ...args], { stdio: ['inherit', 2, 'inherit'], ...opts });
  return r.status === null ? 1 : r.status;
}

/** Production steps: each receives build context `c` and performs one action on the stage. */
STEPS['build-assets'] = (c) => {
  const r = exec(process.execPath, [bin('build-assets'), c.root], { cwd: c.root, env: { PLX_ASSETS_FORCE_BUILD: '1' } });
  fs.writeFileSync(path.join(c.stageRoot, 'build.log'), r.output);
  if (r.code !== 0) {
    process.stderr.write(`build-assets failed — log below:\n${r.output}\n`);
    fail('build-assets failed');
  }
};

/** Work area (`src`): source files, vendor, and scoper output are assembled here; the final tree is produced by `assemble`. */
STEPS['work-tree'] = (c) => {
  c.tree = path.join(c.stageRoot, 'src');
  fs.mkdirSync(c.tree, { recursive: true });
};

STEPS.stage = (c) => {
  const excludes = [...(c.build.excludes || []), ...c.zip.dev_only_dirs.map((d) => `${d}/*`)];
  stageTrackedTree(c.root, c.tree, { deleteMode: true, excludes });
};

/** Final tree = work tree without build exclusions (`rsync -a --delete --exclude`; rules are the same as for `rsync`). */
STEPS.assemble = (c, p) => {
  const excludes = [...(p.excludes || []), ...c.zip.dev_only_dirs.map((d) => `${d}/*`)];
  const r = exec('rsync', ['-a', '--delete', ...excludes.map((e) => `--exclude=${e}`), `${c.tree}/`, `${c.stageDir}/`]);
  if (r.code !== 0) {
    fail(`assemble failed: ${r.output.trim()}`);
  }
  c.tree = c.stageDir;
  for (const rel of p.remove || []) {
    removeEntry(c.stageDir, rel);
  }
};

STEPS.remove = (c, p) => {
  for (const rel of p.paths || []) {
    removeEntry(c.tree, rel);
  }
};

/** Removes a path; a shell pattern is allowed in the last segment (`assets/*-rtl.css`). */
function removeEntry(tree, rel) {
  const dir = path.dirname(rel);
  const leaf = path.basename(rel);
  if (!/[*?[]/.test(leaf)) {
    fs.rmSync(path.join(tree, rel), { recursive: true, force: true });
    return;
  }
  const base = path.join(tree, dir);
  if (!fs.existsSync(base)) {
    return;
  }
  for (const name of fs.readdirSync(base)) {
    if (matches(leaf, name)) {
      fs.rmSync(path.join(base, name), { recursive: true, force: true });
    }
  }
}

/** Installs Composer runtime dependencies into the tree: `composer install --no-dev --no-scripts --no-plugins -o`. */
STEPS['composer-install'] = (c, p = {}) => {
  const lock = path.join(c.tree, 'composer.lock');
  if (p.lock_from_root === true) {
    fs.copyFileSync(path.join(c.root, 'composer.lock'), lock);
  }
  const r = exec('composer', ['install', `--working-dir=${c.tree}`, '--no-dev', '--no-scripts', '--no-plugins', '-o']);
  fs.writeFileSync(c.composerLog, r.output);
  if (r.code !== 0) {
    process.stderr.write(`composer install (runtime vendor) failed — log below:\n${r.output}\n`);
    fail('composer install failed');
  }
  if (p.lock_from_root === true) {
    fs.rmSync(lock, { force: true });
  }
};

/** Matches `json_encode(JSON_PRETTY_PRINT|JSON_UNESCAPED_SLASHES)`: four spaces and `\uXXXX` for non-ASCII. */
const phpPretty = (data) => JSON.stringify(data, null, 4).replace(/[^\x00-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The `installed.json` registry takes package autoload data from their own `composer.json` files after namespace prefixing. */
function syncRegistry(tree) {
  const registry = path.join(tree, 'vendor/composer/installed.json');
  if (!fs.existsSync(registry)) {
    fail(`installed.json not found: ${registry}`);
  }
  const data = JSON.parse(fs.readFileSync(registry, 'utf8'));
  let patched = 0;
  (data.packages || []).forEach((pkg, i) => {
    const manifest = path.join(tree, 'vendor', pkg.name, 'composer.json');
    if (!fs.existsSync(manifest)) {
      return;
    }
    const actual = JSON.parse(fs.readFileSync(manifest, 'utf8')).autoload?.['psr-4'] ?? null;
    const listed = pkg.autoload?.['psr-4'] ?? null;
    if (actual && listed && JSON.stringify(actual) !== JSON.stringify(listed)) {
      data.packages[i].autoload['psr-4'] = actual;
      patched += 1;
    }
  });
  fs.writeFileSync(registry, phpPretty(data));
  return patched;
}

/** Isolates vendor and src through php-scoper, then synchronizes the registry and runs `dump-autoload` again. */
STEPS['scope-vendor'] = (c) => {
  const scoper = path.join(c.root, 'tools/vendor/bin/php-scoper');
  if (!fs.existsSync(scoper)) {
    process.stderr.write(`php-scoper not found (${scoper}) — vendor isolation is impossible, build stopped.\nInstall the build-tooling dependencies: composer install --working-dir=tools\n`);
    fail('php-scoper not found');
  }
  const scoped = path.join(c.stageRoot, 'scoped');
  fs.rmSync(scoped, { recursive: true, force: true });
  const r = exec(scoper, ['add-prefix', `--config=${path.join(c.root, 'scoper.inc.php')}`, `--working-dir=${c.tree}`, `--output-dir=${scoped}`, '--force', '--quiet']);
  fs.appendFileSync(c.composerLog, r.output);
  if (r.code !== 0) {
    process.stderr.write(`php-scoper failed — log below:\n${fs.readFileSync(c.composerLog, 'utf8')}\n`);
    fail('php-scoper failed');
  }
  for (const sub of ['src', 'vendor']) {
    if (fs.existsSync(path.join(scoped, sub))) {
      fs.cpSync(path.join(scoped, sub), path.join(c.tree, sub), { recursive: true, force: true, preserveTimestamps: true });
    }
  }
  fs.rmSync(scoped, { recursive: true, force: true });
  const patched = syncRegistry(c.tree);
  fs.appendFileSync(c.composerLog, `scoped registry: packages synchronised = ${patched}\n`);
  const dump = exec('composer', ['dump-autoload', `--working-dir=${c.tree}`, '--no-dev', '-o']);
  fs.appendFileSync(c.composerLog, dump.output);
  if (dump.code !== 0) {
    process.stderr.write(`dump-autoload after scoper failed — log below:\n${fs.readFileSync(c.composerLog, 'utf8')}\n`);
    fail('dump-autoload failed');
  }
};

/** `BUILD_INFO` in the final tree: commit, whether the tree is dirty, and time; for release, a dirty tree blocks the build. */
STEPS['build-info'] = (c) => {
  const git = (...a) => exec('git', ['-C', c.root, ...a]);
  const commit = git('rev-parse', 'HEAD').output.trim();
  const dirty = git('status', '--porcelain', '-uno').output.trim() !== '';
  if (c.kind === 'release' && dirty) {
    process.stderr.write(`\nBUILD BLOCKED: working tree is dirty. Commit changes before cutting a release.\n${git('status', '--short', '-uno').output}`);
    fail('working tree is dirty');
  }
  const d = new Date();
  const lines = [`commit=${commit}`, `dirty=${dirty}`, `built_at=${stamp(d).slice(0, 8)}-${stamp(d).slice(8)}`];
  if (c.kind !== 'release') {
    let name = path.basename(c.root);
    if (name.startsWith('.')) {
      name = `${path.basename(path.dirname(c.root))}/${name}`;
    }
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
    lines.push(`source_root=${name}`, `branch=${branch.code === 0 ? branch.output.trim() : 'unknown'}`);
  }
  fs.writeFileSync(path.join(c.stageDir, 'BUILD_INFO'), `${lines.join('\n')}\n`);
};

STEPS['strip-tests'] = (c) => removeTestFiles(c.tree);

STEPS['strip-source-only'] = (c) => removeSourceOnlyFiles(c.tree);

STEPS['generated-assets'] = (c, p = {}) => {
  for (const sub of ['css', 'js']) {
    const from = path.join(c.root, 'assets', sub);
    if (!fs.existsSync(from) || fs.readdirSync(from).length === 0) {
      fail(`${from} is missing or empty — run build-assets first.`);
    }
    fs.rmSync(path.join(c.tree, 'assets', sub), { recursive: true, force: true });
    fs.cpSync(from, path.join(c.tree, 'assets', sub), { recursive: true, preserveTimestamps: true });
  }
  if (p.strip_comments === true) {
    STEPS['strip-comments'](c, { path: 'assets' });
  }
};

STEPS['strip-comments'] = (c, p) => {
  // The JS lexer (Peast) comes from the product's development-tools installation, not the plugin's vendor/.
  let autoload;
  try {
    autoload = devToolsAutoload(c.root);
  } catch (error) {
    fail(`comment strip: ${error.message}`);
  }
  const code = node(bin('strip-comments'), [p && p.path ? path.join(c.tree, p.path) : c.tree, `--autoload=${autoload}`]);
  if (code !== 0) {
    fail('comment strip failed.');
  }
};

STEPS['purge-roles'] = (c) => {
  for (const rel of c.zip.build_only_paths) {
    fs.rmSync(path.join(c.tree, rel), { recursive: true, force: true });
  }
};

STEPS['stamp-version'] = (c) => {
  const code = node(bin('bump-version'), [c.tree, c.baseVersion, `--profile=${c.root}`]);
  if (code !== 0) {
    fail('version stamp failed.');
  }
};

STEPS['normalize-permissions'] = (c) => {
  const walk = (dir) => {
    fs.chmodSync(dir, 0o755);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(f);
      } else if (e.isFile()) {
        fs.chmodSync(f, 0o644);
      }
    }
  };
  walk(c.tree);
};

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Product verification command (`bin/<name>` of the product's tool installation, `findGate`); substitutions `{repo}`, `{zip}`, `{stage}`, `{tree}`, `{i18n}`, `{version}`. */
function runGate(c, name, args, vars, { failOnOutput = false } = {}) {
  const { command, candidates } = findGate(c.root, name);
  if (command === undefined) {
    fail(`the verification command ${name} is not installed (${candidates.join(', ')}) — the artifact cannot be considered verified.`);
  }
  const all = { repo: c.root, tree: c.tree, i18n: c.i18nDir || '', version: c.baseVersion, ...vars };
  const expanded = args.flatMap((a) => (a === '{lock_packages}' ? lockPackages(c.root) : [fill(a, all)]));
  const r = exec(command, expanded, { cwd: c.root });
  if (r.code !== 0 || (failOnOutput && r.output.trim() !== '')) {
    process.stderr.write(r.output);
    fail(`the verification ${name} failed (${r.code !== 0 ? `rc=${r.code}` : 'it reported findings'}).`);
  }
}

/** Package names from the root `composer.lock` (for runtime-vendor checks). */
function lockPackages(root) {
  const lock = readJson(path.join(root, 'composer.lock'), 'composer.lock');
  return (lock.packages || []).map((p) => p.name);
}

/** Verification gates for the finished artifact: the profile's `verify` list. */
function runGates(c, zip, unpacked) {
  for (const [name, ...rest] of c.build.verify || []) {
    runGate(c, name, rest, { zip, stage: unpacked });
  }
}

/** Mid-build verification: a product command run against the current tree. */
STEPS.gate = (c, p) => runGate(c, p.command, p.args || [], {}, { failOnOutput: p.fail_on_output === true });

/** Builds translations in a temporary directory (`build-i18n --out`); for release, also checks the catalog against the generator. */
STEPS['i18n-build'] = (c) => {
  c.i18nDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plx-i18n-build-'));
  if (node(bin('build-i18n'), [c.root, `--out=${c.i18nDir}`]) !== 0) {
    process.stderr.write('\nBUILD BLOCKED: build-i18n failed — translations could not be built (see above).\n');
    fail('build-i18n failed');
  }
  if (c.kind === 'release' && node(bin('build-i18n'), [c.root, '--check']) !== 0) {
    process.stderr.write('\nBUILD BLOCKED: the committed translation catalog is not in sync with the code (see above).\n');
    fail('translation catalog out of sync');
  }
};

/** Copies built translations into the tree (`languages/`): mirrors the build catalog, then removes `.po` and `.pot` source files from the list. */
STEPS['i18n-copy'] = (c, p) => {
  if (!c.i18nDir) {
    fail('i18n-copy: i18n-build did not run');
  }
  const to = path.join(c.tree, p.to || 'languages');
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(c.i18nDir, to, { recursive: true });
  for (const name of fs.readdirSync(to)) {
    if ((p.drop || []).some((ext) => name.endsWith(ext))) {
      fs.rmSync(path.join(to, name), { force: true });
    }
  }
};

/** Stage directories left by failed builds are removed after one day (fresh ones may belong to another running build and are left alone). */
function purgeStaleStages(prefix) {
  const dir = os.tmpdir();
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${prefix}.`)) {
      continue;
    }
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isDirectory() && Date.now() - st.mtimeMs > 24 * 3600 * 1000) {
        fs.rmSync(full, { recursive: true, force: true });
      }
    } catch {
      /* disappeared between reading and checking */
    }
  }
}

/** File size for the report: like `du -h --apparent-size`. */
function humanSize(file) {
  const r = exec('du', ['-h', '--apparent-size', file]);
  return r.code === 0 ? r.output.split(/\s/)[0] : '?';
}

/**
 * Build profile by kind: `test` and `release` read `bin/build-profile.json`; `analysis` uses the product's own
 * the product's `bin/analysis-profile.json` (the same tree as release, but without vendor and src isolation: source files as
 * seen by tests and static analysis from another repository).
 */
function profileFile(kind) {
  return kind === 'analysis' ? 'bin/analysis-profile.json' : 'bin/build-profile.json';
}

function pipeline(root, kind) {
  const build = readJson(path.join(root, profileFile(kind)), 'build profile');
  const zip = readJson(path.join(root, 'bin/zip-profile.json'), 'contents profile');
  for (const key of ['dev_only_dirs', 'build_only_paths']) {
    zip[key] = Array.isArray(zip[key]) ? zip[key] : [];
  }
  if (kind === 'analysis') {
    // Tree for analysis and tests from another repository: development directories (PHPStan rules, contracts) remain.
    zip.dev_only_dirs = [];
  }
  const base = baseVersion(path.resolve(root, process.env.PLX_BASE_VERSION_DIR || build.base_version_from || '.'), root);
  const now = new Date();
  const stampValue = stamp(now);
  const vars = { kind, build_version: `${base}.${stampValue}`, base_version: base, stamp: stampValue, test_suffix: kind === 'test' ? '-test' : (kind === 'analysis' ? '-analysis' : '') };
  const out = path.join(root, 'builds', fill(build.name, vars));
  const latest = path.join(root, fill(build.latest, vars));

  fs.mkdirSync(path.join(root, 'builds'), { recursive: true });
  purgeStaleStages(build.stage_prefix);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${build.stage_prefix}.`));
  const stageDir = path.join(stageRoot, build.top_dir);
  fs.mkdirSync(stageDir);
  const c = { root, build, zip, stageRoot, stageDir, tree: stageDir, composerLog: path.join(stageRoot, 'composer.log'), baseVersion: base, kind };
  let ok = false;
  try {
    for (const spec of build.steps) {
      const params = typeof spec === 'string' ? {} : spec;
      const name = typeof spec === 'string' ? spec : spec.step;
      if (!STEPS[name]) {
        fail(`unknown build step: ${name}`);
      }
      STEPS[name](c, params);
    }
    if (!fs.existsSync(stageDir) || fs.readdirSync(stageDir).length === 0) {
      fail(`stage dir is missing or empty (${stageDir}) at step assemble — the artifact cannot be considered verified.`);
    }
    const candidate = path.join(stageRoot, 'archive-candidate.zip');
    const z = spawnSync('zip', ['-rq', candidate, build.top_dir], { cwd: stageRoot });
    if (z.status !== 0) {
      fail('the archive candidate could not be created.');
    }
    const verifyRoot = path.join(stageRoot, 'verify');
    fs.mkdirSync(verifyRoot);
    if (spawnSync('unzip', ['-q', candidate, '-d', verifyRoot]).status !== 0) {
      fail('the archive candidate cannot be unpacked — it is not a valid ZIP.');
    }
    runGates(c, candidate, path.join(verifyRoot, build.top_dir));
    const sealed = sha256(candidate);
    if (fs.lstatSync(out, { throwIfNoEntry: false }) !== undefined) {
      fail(`${out} already exists — an artifact name is unique per build and is never overwritten.`);
    }
    if (fs.existsSync(latest) && fs.statSync(latest).isDirectory()) {
      fail(`${latest} is a directory — the alias cannot be published over it; builds/ is unchanged.`);
    }
    publish(candidate, out, sealed);
    try {
      publish(candidate, latest, sealed);
    } catch (e) {
      fs.rmSync(out, { force: true });
      fail(`could not replace the alias ${latest} — the artifact was withdrawn from builds/.`);
    }
    ok = true;
    return { out, latest, base, stamp: stampValue, buildVersion: vars.build_version, sha: sealed, size: humanSize(out) };
  } finally {
    if (c.i18nDir) {
      fs.rmSync(c.i18nDir, { recursive: true, force: true });
    }
    if (ok) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    } else {
      process.stdout.write(`STAGE=${stageRoot}\n`);
    }
  }
}

/** Publishes a file by atomically renaming a neighboring temporary file; the hash is checked before replacement. */
function publish(src, dest, expected) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.publish.${process.pid}`;
  fs.copyFileSync(src, tmp);
  if (sha256(tmp) !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${src} did not match the expected sha256 — ${dest} left untouched`);
  }
  fs.renameSync(tmp, dest);
}

/**
 * `build-zip <repository root> [test|release|analysis]`: builds a ZIP from the product's `bin/build-profile.json` profiles (steps,
 * name, `latest` alias, exclusions, verification commands) and `bin/zip-profile.json` (roles). Z1 checks are the product's
 * the product's `vendor/bin/*` commands, listed in the profile. Output: 0 — built and delivered to `builds/`; 1 — build or verification failure
 * (the stage path is printed as `STAGE=`); 2 — invalid arguments.
 */
function run(argv, out, err) {
  const [rootArg, kindArg = 'test'] = argv;
  if (!rootArg || !['test', 'release', 'analysis'].includes(kindArg) || argv.length > 2) {
    err.write('Usage: build-zip <repository root> [test|release|analysis]\n');
    return 2;
  }
  const root = path.resolve(rootArg);
  try {
    if (process.env.PLX_BUILD_LOCK_HELD !== '1') {
      return underLock(root, argv, err);
    }
    fs.writeFileSync(lockFileOf(root, kindArg), `${process.pid} ${new Date().toISOString()}\n`);
    const r = pipeline(root, kindArg);
    out.write(`OUT=${r.out}\nLATEST=${r.latest}\nPLUGIN_VERSION=${r.base}\nSTAMP=${r.stamp}\nBUILD_VERSION=${r.buildVersion}\nSHA256=${r.sha}\nSIZE=${r.size}\n`);
    return 0;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
}

const lockSettings = (root, kind = 'test') => {
  const build = readJson(path.join(root, profileFile(kind)), 'build profile');
  return { file: path.resolve(root, build.lock_file || '.build.lock'), timeout: Number(build.lock_timeout_sec || 900) };
};

function lockFileOf(root, kind = 'test') {
  return lockSettings(root, kind).file;
}

/**
 * Builds for one tree run sequentially: the process restarts itself under `flock` (the kernel releases the lock when the
 * process dies, so stale locks do not occur). If busy, wait up to the profile's `lock_timeout_sec` and identify the holder.
 * If `flock` is unavailable, refuse to proceed (fail-closed).
 */
function underLock(root, argv, err) {
  if (which('flock') === null) {
    err.write('[build] flock not found — the build lock cannot be taken, build cancelled (fail-closed). Install util-linux (flock).\n');
    return 1;
  }
  const { file, timeout } = lockSettings(root, argv[1] || 'test');
  const self = path.join(__dirname, '..', 'bin', 'build-zip.js');
  const env = { ...process.env, PLX_BUILD_LOCK_HELD: '1' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const attempt = (flags) => spawnSync('flock', [...flags, '-E', '99', file, process.execPath, self, ...argv], { stdio: 'inherit', env }).status;
  let rc = attempt(['-n']);
  if (rc === 99) {
    let holder = '';
    try {
      holder = fs.readFileSync(file, 'utf8').split('\n')[0];
    } catch {
      holder = '';
    }
    err.write(`[build] a build is already running in this tree (${holder || 'holder unknown'}); waiting up to ${timeout}s...\n`);
    rc = attempt(['-w', String(timeout)]);
    if (rc === 99) {
      err.write(`[build] ${file} was not released within ${timeout}s (held by ${holder || 'holder unknown'}) — build cancelled.\n`);
      return 1;
    }
  }
  return rc === null ? 1 : rc;
}

module.exports = { run, STEPS };
