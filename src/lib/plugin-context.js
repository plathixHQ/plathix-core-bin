'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Контекст плагина по корню репозитория: слаг — имя главного файла (единственный `*.php` в корне
 * с заголовком `Plugin Name:`). Единственное место, где записаны различия Free и PRO для всех скриптов пакета.
 */
function detect(root) {
  const dir = path.resolve(root);
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.php')).sort();
  for (const name of names) {
    const head = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 8192);
    if (/^\s*\*\s*Plugin Name:/m.test(head)) {
      const slug = name.slice(0, -4);
      const isFree = slug === 'plathix';
      return {
        root: dir,
        slug,
        mainFile: `${slug}.php`,
        versionConstant: isFree ? 'PLATHIX_VERSION' : 'PLATHIX_PRO_VERSION',
        // PRO не на WP.org: у него нет `Stable tag`, это решение продукта, а не факт файловой системы.
        hasReadmeStableTag: isFree,
      };
    }
  }
  throw new Error(`не найден главный файл плагина (нет *.php с заголовком "Plugin Name:") в ${dir}`);
}

module.exports = { detect };
