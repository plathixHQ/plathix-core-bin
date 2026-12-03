'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** Внешняя программа; stdin — `input`, окружение — добавка к текущему. */
function exec(command, args, { input, env } = {}) {
  const r = spawnSync(command, args, { input, env: env ? { ...process.env, ...env } : process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) {
    return { code: 127, stdout: '', out: String(r.error.message) };
  }
  return { code: r.status === null ? 1 : r.status, stdout: r.stdout || '', out: (r.stdout || '') + (r.stderr || '') };
}

/**
 * Ставится только то, что доставила сборка — файл внутри `<корень>/builds/`; иное — явным `PLX_DEPLOY_UNDELIVERED_OK=1`
 * (деплой — и средство отката к сборке, полученной иначе). Возвращает код отказа или null.
 */
function requireDelivered(root, zip, zipArg, err) {
  if (!fs.existsSync(zip) || !fs.statSync(zip).isFile()) {
    err.write(`архива нет: ${zipArg}\n`);
    return 2;
  }
  const builds = path.join(fs.realpathSync(path.resolve(root)), 'builds') + path.sep;
  if (fs.realpathSync(zip).startsWith(builds)) {
    return null;
  }
  if (process.env.PLX_DEPLOY_UNDELIVERED_OK !== '1') {
    err.write(`DEPLOY BLOCKED: ${zipArg} не доставлен сборкой (не внутри ${builds}). Ставьте OUT= успешной сборки; `
      + 'архив из другого места — явным PLX_DEPLOY_UNDELIVERED_OK=1.\n');
    return 1;
  }
  err.write(`>> WARNING: ставится ${zip}, которого сборка не доставляла (PLX_DEPLOY_UNDELIVERED_OK=1)\n`);
  return null;
}

/** BUILD_INFO из архива или null (нет файла или нет unzip). */
function buildInfo(zip, slug) {
  const r = exec('unzip', ['-p', zip, `${slug}/BUILD_INFO`]);
  return r.code === 0 && r.stdout !== '' ? r.stdout : null;
}

/**
 * Установка через WP-CLI в docker-контейнере стенда: scp → `wp plugin install --force` → активация (кроме
 * `PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY=0`) → признаки → BUILD_INFO контейнера равен архиву. 0 — стоит этот ZIP; 1 — нет.
 */
function installViaWpCli({ slug, zip, host, pluginRoot, container }, out, err) {
  const plugins = '/var/www/html/wp-content/plugins';
  const inContainer = `${plugins}/.${slug}-stand-deploy.zip`;
  const expected = buildInfo(zip, slug);
  const copy = exec('scp', [zip, `${host}:${pluginRoot.replace(/\/+$/, '')}/.${slug}-stand-deploy.zip`]);
  if (copy.code !== 0) {
    err.write(`архив не скопирован на стенд: ${copy.out.trim()}\n`);
    return 1;
  }
  const activate = process.env.PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY === '0' ? '' : `wp --allow-root plugin activate ${slug} || true\n`;
  const script = `set -e
trap 'rm -f ${inContainer}' EXIT
wp --allow-root plugin install ${inContainer} --force --skip-plugins --skip-themes
[ -f ${plugins}/${slug}/${slug}.php ] || { echo 'ERROR: ${slug}/${slug}.php missing after install (bad zip root?)' >&2; exit 1; }
${activate}wp --allow-root --skip-plugins --skip-themes plugin is-active ${slug} >/dev/null 2>&1 && echo PLUGIN_ACTIVE=1 || echo PLUGIN_ACTIVE=0
wp --allow-root --skip-plugins --skip-themes plugin list --status=active --field=name | awk '$0=="${slug}"{f=1} END{exit !f}' && echo ACTIVE_LISTED=1 || echo ACTIVE_LISTED=0
wp --allow-root eval 'echo 1;' >/dev/null 2>&1 && echo SITE_BOOTSTRAP=1 || echo SITE_BOOTSTRAP=0
`;
  const install = exec('ssh', [host, `docker exec -i ${container} sh -s`], { input: script });
  out.write(install.out);
  if (install.code !== 0) {
    err.write(`установка на стенде не удалась (rc=${install.code})\n`);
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

module.exports = { exec, requireDelivered, buildInfo, installViaWpCli };
