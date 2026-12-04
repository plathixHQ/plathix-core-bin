'use strict';

const path = require('node:path');
const { detect } = require('./lib/plugin-context');
const { requireDelivered, installViaWpCli } = require('./lib/deploy');

/**
 * `deploy-stand <repository root> <zip>`: installs the built ZIP on the test stand (WordPress in a Docker container on a
 * remote machine) and proves that it is the one that was installed.
 *
 * The test stand address is provided by the caller, not the package: `PLATHIX_STAND_SSH` (`user@host`),
 * `PLATHIX_STAND_PLUGIN_ROOT` (the plugin directory on the machine, mounted in the container as
 * `/var/www/html/wp-content/plugins`), `PLATHIX_STAND_CONTAINER`.
 * Only what the build delivered is installed (a file inside `<repository root>/builds/`); anything else requires the
 * explicit `PLX_DEPLOY_UNDELIVERED_OK=1`.
 * `PLATHIX_STAND_ACTIVATE_AFTER_DEPLOY=0` — do not activate after installation.
 * Exit: 0 — this ZIP is installed; 1 — it is not; 2 — it was not run.
 */
function main(args, out, err) {
  if (args.length !== 2) {
    err.write('Usage: deploy-stand <repository root> <zip>\n');
    return 2;
  }
  const [root, zipArg] = args;
  const env = process.env;
  const missing = ['PLATHIX_STAND_SSH', 'PLATHIX_STAND_PLUGIN_ROOT', 'PLATHIX_STAND_CONTAINER'].filter((k) => !env[k]);
  if (missing.length > 0) {
    err.write(`deploy-stand: test stand address is not set: ${missing.join(', ')}\n`);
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
