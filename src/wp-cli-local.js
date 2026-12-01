'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolve } = require('./lib/wp-cli');

/**
 * `wp-cli-local <аргументы wp>`: запускает WP-CLI репозитория (корень — `WP_CLI_ROOT`, по умолчанию текущий каталог),
 * передавая аргументы как есть. Выход — код WP-CLI; 1 — WP-CLI не найден.
 */
function run(args, out, err) {
  const root = path.resolve(process.env.WP_CLI_ROOT || process.cwd());
  const wp = resolve(root);
  if (wp === null) {
    err.write(`No local WP-CLI installation found.\nExpected ${path.join(root, 'vendor/bin/wp')}, ${path.join(root, '.local-tools/wp-cli/wp-cli.phar')}, or a system 'wp' in PATH.\n`);
    return 1;
  }
  if (wp.warning) {
    err.write(`${wp.warning}\n`);
  }
  const r = spawnSync(wp.command, [...wp.prefix, ...args], { stdio: 'inherit', env: { ...process.env, ...wp.env } });
  return r.error ? 1 : (r.status === null ? 1 : r.status);
}

module.exports = { run };
