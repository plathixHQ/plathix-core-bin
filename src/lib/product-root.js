'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * The root of the product a command works on: `PLATHIX_PRODUCT_ROOT` when set, otherwise the working directory
 * (commands are run from the product root, e.g. `pnpm exec style-zone`). The single place where this is decided:
 * a command that needs the root asks here and never derives it from the location of its own file, because the package
 * is installed into the product's `node_modules`, not kept next to it.
 *
 * The result is the real path: Node resolves symlinks in `__dirname` (so the webpack entries of the product are real
 * paths), and a root left as a symlink would turn every `path.relative` against those entries into `../../..`.
 * A root that does not exist is returned as given, the command reports it as before.
 */
function configuredRoot() {
  return process.env.PLATHIX_PRODUCT_ROOT ? path.resolve(process.env.PLATHIX_PRODUCT_ROOT) : process.cwd();
}

function productRoot() {
  const root = configuredRoot();
  try {
    return fs.realpathSync(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return root;
    }
    throw error;
  }
}

module.exports = { productRoot };
