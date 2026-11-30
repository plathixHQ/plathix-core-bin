'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Контекст плагина по корню репозитория: слаг — имя главного файла (единственный `*.php` в корне
 * с заголовком `Plugin Name:`); различия продукта — данные его профиля `bin/product-profile.json`
 * (`version_constant`, `readme_stable_tag`, необязательно `ci_cache_leaf`, `pre_build_checks`); профиль можно взять из другого
 * каталога (`profileRoot`): в stage сборки `bin/` нет. Пакет не содержит знаний о конкретных продуктах.
 */
function detect(root, profileRoot = root) {
  const dir = path.resolve(root);
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.php')).sort();
  for (const name of names) {
    const head = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 8192);
    if (/^\s*\*\s*Plugin Name:/m.test(head)) {
      return { root: dir, slug: name.slice(0, -4), mainFile: name, ...readProfile(path.resolve(profileRoot)) };
    }
  }
  throw new Error(`не найден главный файл плагина (нет *.php с заголовком "Plugin Name:") в ${dir}`);
}

function readProfile(dir) {
  const file = path.join(dir, 'bin/product-profile.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`нет профиля продукта или он не разобран: ${file}`);
  }
  if (typeof data.version_constant !== 'string' || data.version_constant === '' || typeof data.readme_stable_tag !== 'boolean') {
    throw new Error(`в профиле ${file} нужны version_constant (строка) и readme_stable_tag (булево)`);
  }
  return {
    versionConstant: data.version_constant,
    hasReadmeStableTag: data.readme_stable_tag,
    ciCacheLeaf: typeof data.ci_cache_leaf === 'string' && data.ci_cache_leaf !== '' ? data.ci_cache_leaf : null,
    preBuildChecks: Array.isArray(data.pre_build_checks) ? data.pre_build_checks.filter((c) => Array.isArray(c) && c.length > 0).map((c) => c.map(String)) : [],
  };
}

module.exports = { detect };
