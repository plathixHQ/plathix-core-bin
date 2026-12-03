'use strict';

const path = require('node:path');
const { detect } = require('./lib/plugin-context');
const { requireDelivered, installViaWpCli } = require('./lib/deploy');

/**
 * `deploy-stand <корень репозитория> <zip>`: ставит собранный ZIP на тестовый стенд (WordPress в docker-контейнере на
 * удалённой машине) и доказывает, что встал именно он.
 *
 * Адрес стенда — данные вызывающего, не пакета: `PLATHIX_STAND_SSH` (`пользователь@хост`), `PLATHIX_STAND_PLUGIN_ROOT`
 * (каталог плагинов на машине, смонтированный в контейнер как `/var/www/html/wp-content/plugins`), `PLATHIX_STAND_CONTAINER`.
 * Ставится только то, что доставила сборка (файл внутри `<корень>/builds/`); иное — явным `PLX_DEPLOY_UNDELIVERED_OK=1`.
 * `PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY=0` — не активировать после установки.
 * Выход: 0 — стоит этот ZIP; 1 — нет; 2 — не запускался.
 */
function main(args, out, err) {
  if (args.length !== 2) {
    err.write('Usage: deploy-stand <корень репозитория> <zip>\n');
    return 2;
  }
  const [root, zipArg] = args;
  const env = process.env;
  const missing = ['PLATHIX_STAND_SSH', 'PLATHIX_STAND_PLUGIN_ROOT', 'PLATHIX_STAND_CONTAINER'].filter((k) => !env[k]);
  if (missing.length > 0) {
    err.write(`deploy-stand: не задан адрес стенда: ${missing.join(', ')}\n`);
    return 2;
  }
  let slug;
  try {
    slug = detect(root).slug;
  } catch (e) {
    err.write(`deploy-stand: ${e.message}\n`);
    return 2;
  }
  const zip = path.resolve(zipArg);
  const refused = requireDelivered(root, zip, zipArg, err);
  if (refused !== null) {
    return refused;
  }
  return installViaWpCli({ slug, zip, host: env.PLATHIX_STAND_SSH, pluginRoot: env.PLATHIX_STAND_PLUGIN_ROOT, container: env.PLATHIX_STAND_CONTAINER }, out, err);
}

module.exports = { run: main };
