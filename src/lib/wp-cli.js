'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { which } = require('./run');

const isExecutable = (file) => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Which WP-CLI to run for the `root` repository: `vendor/bin/wp` (pinned by composer), otherwise the local phar
 * `.local-tools/wp-cli/wp-cli.phar`, otherwise the system `wp` (with a warning: i18n-command versions are not pinned).
 * An explicit `WP_CLI_BIN` overrides the selection. Returns `{ command, prefix, env, warning }` or null if WP-CLI is unavailable;
 * invocation is `command` with arguments `[...prefix, ...args]`.
 */
function resolve(root) {
  const explicit = process.env.WP_CLI_BIN;
  if (explicit) {
    return { command: explicit, prefix: [], env: {}, warning: null };
  }
  const composerWp = path.join(root, 'vendor/bin/wp');
  if (isExecutable(composerWp)) {
    return { command: composerWp, prefix: [], env: {}, warning: null };
  }
  const phar = path.join(root, '.local-tools/wp-cli/wp-cli.phar');
  if (fs.existsSync(phar)) {
    const packages = path.join(root, '.local-tools/wp-cli/packages');
    fs.mkdirSync(packages, { recursive: true });
    return { command: 'php', prefix: [phar, `--path=${root}`], env: { WP_CLI_PACKAGES_DIR: packages }, warning: null };
  }
  const system = which('wp');
  if (system !== null) {
    return {
      command: system,
      prefix: [`--path=${root}`],
      env: {},
      warning: `Warning: using system 'wp' (${system}) — version/plugins (i18n-command) are not pinned by composer.json and may not match the versions this project relies on.`,
    };
  }
  return null;
}

module.exports = { resolve };
