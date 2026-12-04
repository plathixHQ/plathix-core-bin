'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { resolve } = require('./lib/wp-cli');

/**
 * `wp-cli-local <wp arguments>`: runs the repository's WP-CLI (root — `WP_CLI_ROOT`, current directory by default),
 * passing arguments through unchanged. Output — the WP-CLI exit code; 1 — WP-CLI not found.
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
