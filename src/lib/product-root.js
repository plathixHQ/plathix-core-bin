'use strict';

const path = require('node:path');

/**
 * The root of the product a command works on: `PLATHIX_PRODUCT_ROOT` when set, otherwise the working directory
 * (commands are run from the product root, e.g. `pnpm exec style-zone`). The single place where this is decided:
 * a command that needs the root asks here and never derives it from the location of its own file, because the package
 * is installed into the product's `node_modules`, not kept next to it.
 */
function productRoot() {
  return process.env.PLATHIX_PRODUCT_ROOT ? path.resolve(process.env.PLATHIX_PRODUCT_ROOT) : process.cwd();
}

module.exports = { productRoot };
