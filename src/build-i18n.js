'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { missingTools, normalizePot, merge, canonicalize } = require('./lib/catalog');
const { mergeBundles } = require('./lib/bundle-merger');
const { run: exec } = require('./lib/run');
const { resolve: resolveWpCli } = require('./lib/wp-cli');

const REQUIRED_KEYS = ['text_domain', 'locales', 'source_paths', 'exclude_paths', 'bundle_map'];
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function loadConfig(root) {
  const file = path.join(root, 'bin/build-i18n.config.json');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object' || REQUIRED_KEYS.some((k) => !(k in raw))) {
    return null;
  }
  return {
    domain: String(raw.text_domain),
    locales: raw.locales.map(String),
    sourcePaths: raw.source_paths.map(String),
    excludePaths: raw.exclude_paths.map(String),
    bundleMap: raw.bundle_map,
    wpCliLocal: typeof raw.wp_cli_local === 'string' && raw.wp_cli_local !== '' ? raw.wp_cli_local : null,
  };
}

/** Check tools before starting; returns a refusal message or null. */
function prerequisites(root, wp) {
  if (wp === null) {
    return 'WP-CLI is required to build translations. Missing: vendor/bin/wp, .local-tools/wp-cli/wp-cli.phar, or a system wp (or set WP_CLI_BIN).\nInstall WP-CLI with the i18n-command package.';
  }
  const wpRun = (args, env) => exec(wp.command, [...wp.prefix, ...args], { cwd: root, env: { ...wp.env, ...env } });
  if (wpRun(['i18n', '--help']).code !== 0) {
    return `WP-CLI i18n-command is required. '${wp.command} i18n' is not available.`;
  }
  if (wpRun(['help', 'i18n', 'make-json'], { WP_CLI_PAGER: 'cat' }).output.includes('--purge')) {
    return "i18n-command is older than v2.7: 'wp i18n make-json' still has --purge (default true)\nand would DELETE JS translations from .po files.\nUse a WP-CLI pinned by composer (vendor/bin/wp) or upgrade the i18n-command package.";
  }
  const missing = missingTools();
  if (missing.length > 0) {
    return `GNU gettext (${missing.join(', ')}) is required.\nInstall gettext: 'apt-get install gettext' or 'brew install gettext'.`;
  }
  return null;
}

function buildPot(root, cfg, wp, pot, echo) {
  const r = exec(wp.command, [
    ...wp.prefix, 'i18n', 'make-pot', '.', pot,
    `--slug=${cfg.domain}`,
    `--domain=${cfg.domain}`,
    `--include=${cfg.sourcePaths.join(',')}`,
    `--exclude=${cfg.excludePaths.join(',')}`,
  ], { cwd: root, env: wp.env });
  if (echo) {
    echo.write(r.output);
  }
  if (r.code !== 0) {
    throw new Error(r.output.trim());
  }
  normalizePot(pot);
}

const catalogSource = (root, cfg, locale, pot) => {
  const catalog = path.join(root, 'languages', `${cfg.domain}-${locale}.po`);
  return fs.existsSync(catalog) ? catalog : pot;
};

function writeCanonical(root, cfg, pot, dir) {
  for (const locale of cfg.locales) {
    const merged = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plx-i18n-')), 'm.po');
    try {
      merge(catalogSource(root, cfg, locale, pot), pot, merged);
      canonicalize(merged, path.join(dir, `${cfg.domain}-${locale}.po`));
    } finally {
      fs.rmSync(path.dirname(merged), { recursive: true, force: true });
    }
  }
}

function update(root, cfg, wp, work, out) {
  const pot = path.join(work, `${cfg.domain}.pot`);
  buildPot(root, cfg, wp, pot, out);
  fs.mkdirSync(path.join(root, 'languages'), { recursive: true });
  writeCanonical(root, cfg, pot, path.join(root, 'languages'));
  out.write(`build-i18n: catalogs updated in languages/ — translate the empty msgstr entries, then commit languages/${cfg.domain}-*.po.\n`);
  return 0;
}

function trackedLanguagesAreCatalogs(root, cfg, err) {
  if (exec('git', ['-C', root, 'rev-parse', '--is-inside-work-tree']).code !== 0) {
    return true;
  }
  const allowed = cfg.locales.map((l) => `languages/${cfg.domain}-${l}.po`);
  let ok = true;
  for (const file of exec('git', ['-C', root, 'ls-files', '--', 'languages']).output.split('\n')) {
    if (file !== '' && !allowed.includes(file)) {
      err.write(`build-i18n --check: ${file} is tracked, but only the catalogs languages/${cfg.domain}-<locale>.po belong in git (everything else is a build output).\n`);
      ok = false;
    }
  }
  return ok;
}

function check(root, cfg, wp, work, err) {
  const pot = path.join(work, `${cfg.domain}.pot`);
  buildPot(root, cfg, wp, pot, null);
  fs.mkdirSync(path.join(work, 'expected'));
  writeCanonical(root, cfg, pot, path.join(work, 'expected'));
  let rc = 0;
  for (const locale of cfg.locales) {
    const name = `${cfg.domain}-${locale}.po`;
    const expected = path.join(work, 'expected', name);
    const actual = path.join(root, 'languages', name);
    if (!fs.existsSync(actual)) {
      err.write(`build-i18n --check: languages/${name} is missing.\n`);
      rc = 1;
      continue;
    }
    if (!fs.readFileSync(expected).equals(fs.readFileSync(actual))) {
      err.write(`build-i18n --check: languages/${name} is not what 'build-i18n' writes (a code string missing, a stale string, or a non-canonical layout):\n`);
      err.write(`${exec('diff', ['-u', actual, expected]).output.trimEnd().split('\n').slice(0, 60).join('\n')}\n`);
      rc = 1;
    }
  }
  if (!trackedLanguagesAreCatalogs(root, cfg, err)) {
    rc = 1;
  }
  if (rc !== 0) {
    err.write(`Fix: pnpm run build:i18n (build-i18n <repository root>; rewrites the catalogs canonically), translate, commit languages/${cfg.domain}-*.po.\n`);
  }
  return rc;
}

function build(root, cfg, wp, dir, out, err) {
  fs.mkdirSync(dir, { recursive: true });
  const pot = path.join(dir, `${cfg.domain}.pot`);
  buildPot(root, cfg, wp, pot, out);
  for (const locale of cfg.locales) {
    merge(catalogSource(root, cfg, locale, pot), pot, path.join(dir, `${cfg.domain}-${locale}.po`));
  }
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(`${cfg.domain}-`) && name.endsWith('.json')) {
      fs.rmSync(path.join(dir, name));
    }
  }
  const json = exec(wp.command, [...wp.prefix, 'i18n', 'make-json', `${dir}/`], { cwd: root, env: wp.env });
  out.write(json.output);
  if (json.code !== 0) {
    return 1;
  }
  const merged = mergeBundles(dir, cfg.domain, cfg.bundleMap);
  merged.log.forEach((line) => out.write(`${line}\n`));
  merged.errors.forEach((line) => err.write(`${line}\n`));
  if (!merged.ok) {
    return 1;
  }
  const mo = exec(wp.command, [...wp.prefix, 'i18n', 'make-mo', `${dir}/`], { cwd: root, env: wp.env });
  out.write(mo.output);
  if (mo.code !== 0) {
    return 1;
  }
  out.write('I18N_FILES\n');
  fs.readdirSync(dir)
    .map((n) => path.join(dir, n))
    .filter((f) => fs.statSync(f).isFile())
    .sort(byBytes)
    .forEach((f) => out.write(`${f}\n`));
  return 0;
}

/**
 * `build-i18n <repository root> [--update-catalog|--check|--out=<directory>]`.
 * Exit: 0 — ready; 1 — catalog does not match the generator / a non-canonical file is in git / build failure;
 * 2 — cannot proceed reliably (invalid arguments, missing config, WP-CLI, or gettext).
 */
function run(args, out, err) {
  const [rootArg, ...rest] = args;
  if (rootArg === undefined) {
    err.write('Usage: build-i18n <repository root> [--update-catalog|--check|--out=<directory>]\n');
    return 2;
  }
  const root = path.resolve(rootArg);
  let mode = 'update';
  let dest = '';
  for (const arg of rest) {
    if (arg === '--update-catalog') {
      mode = 'update';
    } else if (arg === '--check') {
      mode = 'check';
    } else if (arg.startsWith('--out=')) {
      mode = 'build';
      dest = arg.slice(6) === '' ? '' : path.resolve(arg.slice(6));
    } else {
      err.write(`build-i18n: unknown argument: ${arg}\n`);
      return 2;
    }
  }
  if (mode === 'build' && dest === '') {
    err.write('build-i18n: --out= needs a directory\n');
    return 2;
  }
  const cfg = loadConfig(root);
  if (cfg === null) {
    err.write(`i18n config is invalid or missing: ${root}/bin/build-i18n.config.json\n`);
    return 2;
  }
  // `wp_cli_local` in the config is the path to the WP-CLI launcher script; the root of its repository (the directory above `bin/`) is where
  // WP-CLI is searched for (for PRO, this is the neighboring Free repository). Without the key, WP-CLI is searched for in the repository itself.
  const wp = resolveWpCli(cfg.wpCliLocal === null ? root : path.resolve(root, path.dirname(path.dirname(cfg.wpCliLocal))));
  if (wp !== null && wp.warning) {
    err.write(`${wp.warning}\n`);
  }
  const problem = prerequisites(root, wp);
  if (problem !== null) {
    err.write(`${problem}\n`);
    return 2;
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'plx-build-i18n-'));
  try {
    if (mode === 'update') {
      return update(root, cfg, wp, work, out);
    }
    return mode === 'check' ? check(root, cfg, wp, work, err) : build(root, cfg, wp, dest, out, err);
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { run };
