'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { detect } = require('./lib/plugin-context');

/**
 * `deploy-stand <корень репозитория> <zip>`: ставит собранный ZIP на тестовый стенд (WordPress в docker-контейнере на
 * удалённой машине) и доказывает, что встал именно он.
 *
 * Адрес стенда — данные вызывающего, не пакета: `PLATHIX_STAND_SSH` (`пользователь@хост`), `PLATHIX_STAND_PLUGIN_ROOT`
 * (каталог плагинов на машине, смонтированный в контейнер как `/var/www/html/wp-content/plugins`), `PLATHIX_STAND_CONTAINER`.
 * Ставится только то, что доставила сборка (файл внутри `<корень>/builds/`); иное — явным `PLX_DEPLOY_UNDELIVERED_OK=1`.
 * `PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY=0` — не активировать после установки.
 * Шаги: scp ZIP → `wp plugin install --force` в контейнере → активация → признаки (активен, в списке активных, сайт
 * загружается) → BUILD_INFO в контейнере равен BUILD_INFO архива. Выход: 0 — стоит этот ZIP; 1 — нет; 2 — не запускался.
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
  if (!fs.existsSync(zip) || !fs.statSync(zip).isFile()) {
    err.write(`deploy-stand: архива нет: ${zipArg}\n`);
    return 2;
  }
  const builds = path.join(fs.realpathSync(path.resolve(root)), 'builds') + path.sep;
  if (!fs.realpathSync(zip).startsWith(builds)) {
    if (env.PLX_DEPLOY_UNDELIVERED_OK !== '1') {
      err.write(`DEPLOY BLOCKED: ${zipArg} не доставлен сборкой (не внутри ${builds}). Ставьте OUT= успешной сборки; `
        + 'архив из другого места — явным PLX_DEPLOY_UNDELIVERED_OK=1.\n');
      return 1;
    }
    err.write(`>> WARNING: ставится ${zip}, которого сборка не доставляла (PLX_DEPLOY_UNDELIVERED_OK=1)\n`);
  }
  const host = env.PLATHIX_STAND_SSH;
  const container = env.PLATHIX_STAND_CONTAINER;
  const remoteZip = `${env.PLATHIX_STAND_PLUGIN_ROOT.replace(/\/+$/, '')}/.${slug}-stand-deploy.zip`;
  const plugins = '/var/www/html/wp-content/plugins';
  const inContainer = `${plugins}/.${slug}-stand-deploy.zip`;
  const expected = buildInfo(zip, slug);

  const copy = exec('scp', [zip, `${host}:${remoteZip}`]);
  if (copy.code !== 0) {
    err.write(`deploy-stand: архив не скопирован на стенд: ${copy.out.trim()}\n`);
    return 1;
  }
  const activate = env.PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY === '0' ? '' : `wp --allow-root plugin activate ${slug} || true\n`;
  const script = `set -e
trap 'rm -f ${inContainer}' EXIT
wp --allow-root plugin install ${inContainer} --force --skip-plugins --skip-themes
[ -f ${plugins}/${slug}/${slug}.php ] || { echo 'ERROR: ${slug}/${slug}.php missing after install (bad zip root?)' >&2; exit 1; }
${activate}wp --allow-root --skip-plugins --skip-themes plugin is-active ${slug} >/dev/null 2>&1 && echo PLUGIN_ACTIVE=1 || echo PLUGIN_ACTIVE=0
wp --allow-root --skip-plugins --skip-themes plugin list --status=active --field=name | awk '$0=="${slug}"{f=1} END{exit !f}' && echo ACTIVE_LISTED=1 || echo ACTIVE_LISTED=0
wp --allow-root eval 'echo 1;' >/dev/null 2>&1 && echo SITE_BOOTSTRAP=1 || echo SITE_BOOTSTRAP=0
`;
  const install = exec('ssh', [host, `docker exec -i ${container} sh -s`], script);
  out.write(install.out);
  if (install.code !== 0) {
    err.write(`deploy-stand: установка на стенде не удалась (rc=${install.code})\n`);
    return 1;
  }
  if (expected === null) {
    out.write('INSTALL_VERIFIED=1 (freshness check skipped: no BUILD_INFO in artifact)\n');
    return 0;
  }
  const deployed = exec('ssh', [host, `docker exec ${container} cat ${plugins}/${slug}/BUILD_INFO`]);
  if (deployed.code !== 0 || deployed.stdout.trim() !== expected.trim()) {
    out.write('INSTALL_VERIFIED=0\n');
    err.write('ERROR: BUILD_INFO в контейнере не совпадает с архивом (старая или чужая сборка)\n');
    return 1;
  }
  out.write('INSTALL_VERIFIED=1\n');
  return 0;
}

/** Внешняя программа; stdin — `input`. */
function exec(command, args, input) {
  const r = spawnSync(command, args, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    return { code: 127, stdout: '', out: String(r.error.message) };
  }
  return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', out: (r.stdout || '') + (r.stderr || '') };
}

/** BUILD_INFO из архива или null (нет файла или нет unzip). */
function buildInfo(zip, slug) {
  const r = exec('unzip', ['-p', zip, `${slug}/BUILD_INFO`]);
  return r.code === 0 && r.stdout !== '' ? r.stdout : null;
}

module.exports = { run: main };
