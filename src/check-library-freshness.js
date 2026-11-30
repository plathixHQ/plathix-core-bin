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

/** Версия composer-пакета из `vendor/composer/installed.json`; пусто, если пакета нет. */
function composerVersion(root, name) {
  const installed = readJson(path.join(root, 'vendor/composer/installed.json'));
  const pkg = installed && Array.isArray(installed.packages) ? installed.packages.find((p) => p.name === name) : null;
  return pkg ? String(pkg.version) : '';
}

/** Версия alpinejs из `package.json`: без префикса `^`, `~` и подобных. */
function alpineVersion(root) {
  const pkg = readJson(path.join(root, 'package.json'));
  const spec = pkg && pkg.dependencies && pkg.dependencies.alpinejs;
  return typeof spec === 'string' ? spec.replace(/^[^0-9]*/, '') : '';
}

/** Версия `@vue/reactivity`, на которую в `pnpm-lock.yaml` опирается alpinejs. */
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
 * `check-library-freshness [<корень>]`: гейт свежести бандлед-библиотек перед подачей на WordPress.org: сравнивает
 * закоммиченные версии (alpinejs, @vue/reactivity, action-scheduler, svg-sanitize) с последними в npm и на GitHub.
 * Не удалось узнать последнюю версию — предупреждение, не отказ. Выход: 0 — всё актуально; 1 — есть отставание.
 */
function run(argv, out, err) {
  const root = path.resolve(argv[0] || process.cwd());
  let stale = false;
  const report = (label, committed, latest) => {
    if (committed !== latest) {
      out.write(`STALE: ${label} committed=${committed} latest=${latest}\n`);
      stale = true;
    } else {
      out.write(`OK: ${label} committed=${committed} (актуально)\n`);
    }
  };
  const npm = (pkg, committed) => {
    const r = exec('npm', ['view', pkg, 'version']);
    if (r.code !== 0 || r.output.trim() === '') {
      err.write(`WARN: не удалось получить latest для ${pkg} из npm registry\n`);
      return;
    }
    report(pkg, committed, r.output.trim());
  };
  const github = (label, slug, committed) => {
    const r = exec('gh', ['api', `repos/${slug}/releases/latest`, '--jq', '.tag_name']);
    if (r.code !== 0 || r.output.trim() === '') {
      err.write(`WARN: не удалось получить latest release для ${label} из GitHub\n`);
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
    err.write('FAIL: хотя бы одна бандлед-библиотека отстаёт от latest. Обновите её и пересоберите ZIP до подачи на WordPress.org.\n');
    return 1;
  }
  out.write('PASS: все проверенные библиотеки актуальны.\n');
  return 0;
}

module.exports = { run };
