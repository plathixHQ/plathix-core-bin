'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { devToolsVendor } = require('./dev-tools');

/**
 * Product check command (from `core-tests`): searched for in the `PLX_GATES_PATH` directories (separated by `:`), then in
 * the `bin/` of the product's development-tools installation (`tests/dev-tools.php` — not the
 * plugin's own vendor/). The only place where this search is defined. Returns the path (or `undefined`) and all
 * locations searched; a product without a declared installation leaves only the `PLX_GATES_PATH` candidates.
 */
function findGate(root, name) {
  const dirs = [...(process.env.PLX_GATES_PATH || '').split(':').filter(Boolean)];
  try {
    dirs.push(path.join(devToolsVendor(root), 'bin'));
  } catch {
    // no declared installation: the caller reports the candidates it searched
  }
  const candidates = dirs.map((d) => path.join(d, name));
  return { command: candidates.find((f) => fs.existsSync(f)), candidates };
}

module.exports = { findGate };
