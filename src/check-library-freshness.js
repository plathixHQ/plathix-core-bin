'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run: exec } = require('./lib/run');

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** Composer package version from `vendor/composer/installed.json`; empty if the package is missing. */
function composerVersion(root, name) {
  const installed = readJson(path.join(root, 'vendor/composer/installed.json'));
  const pkg = installed && Array.isArray(installed.packages) ? installed.packages.find((p) => p.name === name) : null;
  return pkg ? String(pkg.version) : '';
}

/** alpinejs version from `package.json`: without the `^`, `~`, or similar prefix. */
function alpineVersion(root) {
  const pkg = readJson(path.join(root, 'package.json'));
  const spec = pkg && pkg.dependencies && pkg.dependencies.alpinejs;
  return typeof spec === 'string' ? spec.replace(/^[^0-9]*/, '') : '';
}

/** Version of `@vue/reactivity` that alpinejs relies on in `pnpm-lock.yaml`. */
function vueReactivityVersion(root) {
  let lock = '';
  try {
    lock = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  } catch {
    return '';
  }
  const m = /alpinejs@[0-9.]+:\n {4}dependencies:\n {6}'@vue\/reactivity': ([0-9.]+)/.exec(lock);
  return m ? m[1] : '';
}

/**
 * `check-library-freshness [<root>]`: freshness gate for bundled libraries before submission to WordPress.org: compares
 * committed versions (alpinejs, @vue/reactivity, action-scheduler, svg-sanitize) with the latest versions on npm and GitHub.
 * If the latest version cannot be determined, issue a warning rather than failing. Exit: 0 — everything is current; 1 — something is outdated.
 */
function run(argv, out, err) {
  const root = path.resolve(argv[0] || process.cwd());
  let stale = false;
  const report = (label, committed, latest) => {
    if (committed !== latest) {
      out.write(`STALE: ${label} committed=${committed} latest=${latest}\n`);
      stale = true;
    } else {
      out.write(`OK: ${label} committed=${committed} (current)\n`);
    }
  };
  const npm = (pkg, committed) => {
    const r = exec('npm', ['view', pkg, 'version']);
    if (r.code !== 0 || r.output.trim() === '') {
      err.write(`WARN: failed to get latest for ${pkg} from the npm registry\n`);
      return;
    }
    report(pkg, committed, r.output.trim());
  };
  const github = (label, slug, committed) => {
    const r = exec('gh', ['api', `repos/${slug}/releases/latest`, '--jq', '.tag_name']);
    if (r.code !== 0 || r.output.trim() === '') {
      err.write(`WARN: failed to get the latest release for ${label} from GitHub\n`);
      return;
    }
    report(label, committed.replace(/^v/, ''), r.output.trim().replace(/^v/, ''));
  };

  out.write('--- check-library-freshness ---\n');
  const alpine = alpineVersion(root);
  const vue = vueReactivityVersion(root);
  const scheduler = composerVersion(root, 'woocommerce/action-scheduler');
  const svg = composerVersion(root, 'enshrined/svg-sanitize');
  if (alpine) {
    npm('alpinejs', alpine);
  }
  if (vue) {
    npm('@vue/reactivity', vue);
  }
  if (scheduler) {
    github('woocommerce/action-scheduler', 'woocommerce/action-scheduler', scheduler);
  }
  if (svg) {
    github('enshrined/svg-sanitize', 'darylldoyle/svg-sanitizer', svg);
  }
  out.write('---\n');
  if (stale) {
    err.write('FAIL: at least one bundled library is behind the latest version. Update it and rebuild the ZIP before submitting to WordPress.org.\n');
    return 1;
  }
  out.write('PASS: all checked libraries are current.\n');
  return 0;
}

module.exports = { run };
