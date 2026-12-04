'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Product check command (from `core-tests`): searched for in the `PLX_GATES_PATH` directories (separated by `:`), then in
 * the product root's `vendor/bin`. The only place where this search is defined. Returns the path (or `undefined`) and all
 * locations searched.
 */
function findGate(root, name) {
  const dirs = [...(process.env.PLX_GATES_PATH || '').split(':').filter(Boolean), path.join(root, 'vendor/bin')];
  const candidates = dirs.map((d) => path.join(d, name));
  return { command: candidates.find((f) => fs.existsSync(f)), candidates };
}

module.exports = { findGate };
