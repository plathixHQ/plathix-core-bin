'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detect } = require('./lib/plugin-context');

/** Самое позднее время изменения среди файлов с нужными расширениями в каталогах; 0 — файлов нет. */
function newest(root, dirs, extensions) {
  let latest = 0;
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile() && extensions.some((e) => entry.name.endsWith(e))) {
        latest = Math.max(latest, fs.statSync(file).mtimeMs);
      }
    }
  };
  dirs.forEach((d) => walk(path.join(root, d)));
  return latest;
}

/** Файлы под каталогом (рекурсивно), любого типа — как поиск по тексту. */
function files(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile()) {
        out.push(file);
      }
    }
  };
  walk(dir);
  return out;
}

const step = (command, args, cwd) => {
  const r = spawnSync(command, args, { cwd, stdio: 'inherit' });
  return r.error ? 127 : (r.status === null ? 1 : r.status);
};

/**
 * `build-assets [<корень>]`: пересобирает `assets/js` и `assets/css` из `resources/` (webpack через wp-scripts).
 * Пропускает сборку, если `assets/` не старше `resources/` (`PLX_ASSETS_FORCE_BUILD=1` — принудительно). Перед сборкой
 * ставит зависимости (если `node_modules` не ссылка) и выполняет проверки профиля продукта (`pre_build_checks`);
 * CSS из `resources/css`, не попавший в сборку и не подключённый из JS, копируется как есть.
 * Выход: 0 — готово; код упавшего шага; 2 — нет профиля.
 */
function run(argv, out, err) {
  const root = path.resolve(argv[0] || process.cwd());
  if (process.env.PLX_ASSETS_FORCE_BUILD !== '1') {
    const src = newest(root, ['resources/js', 'resources/css'], ['.js', '.css']);
    const built = newest(root, ['assets/js', 'assets/css'], ['.js', '.css', '.asset.php']);
    if (src > 0 && built > 0 && src <= built) {
      out.write('build-assets: assets/ is not older than resources/ — no rebuild needed (PLX_ASSETS_FORCE_BUILD=1 forces one).\n');
      return 0;
    }
  }
  let checks;
  try {
    checks = detect(root).preBuildChecks;
  } catch (e) {
    err.write(`${e.message}\n`);
    return 2;
  }
  const nodeModules = path.join(root, 'node_modules');
  let isLink = false;
  try {
    isLink = fs.lstatSync(nodeModules).isSymbolicLink();
  } catch {
    isLink = false;
  }
  if (!isLink) {
    const rc = step('pnpm', ['install', '--frozen-lockfile'], root);
    if (rc !== 0) {
      return rc;
    }
  }
  for (const [command, ...args] of checks) {
    const rc = step(command, args, root);
    if (rc !== 0) {
      return rc;
    }
  }
  const assets = path.join(root, 'assets');
  if (fs.existsSync(assets)) {
    for (const name of fs.readdirSync(assets)) {
      if (/\.(js|php|css)$/.test(name) && fs.statSync(path.join(assets, name)).isFile()) {
        fs.rmSync(path.join(assets, name), { force: true });
      }
    }
  }
  const rc = step('npx', ['wp-scripts', 'build'], root);
  if (rc !== 0) {
    return rc;
  }
  fs.mkdirSync(path.join(assets, 'css'), { recursive: true });
  const cssDir = path.join(root, 'resources/css');
  const jsFiles = files(path.join(root, 'resources/js')).map((f) => fs.readFileSync(f, 'utf8'));
  for (const name of fs.existsSync(cssDir) ? fs.readdirSync(cssDir).filter((n) => n.endsWith('.css')).sort() : []) {
    if (fs.existsSync(path.join(assets, 'css', name))) {
      continue;
    }
    const stem = name.slice(0, -4).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const imported = new RegExp(`['"][^'"]*/${stem}\\.css['"]`);
    if (jsFiles.some((text) => imported.test(text))) {
      continue;
    }
    fs.copyFileSync(path.join(cssDir, name), path.join(assets, 'css', name));
  }
  return 0;
}

module.exports = { run };
