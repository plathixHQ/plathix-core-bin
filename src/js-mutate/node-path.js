'use strict';

/**
 * pnpm keeps the dependencies of presets (`@wordpress/babel-preset-default`, `@wordpress/browserslist-config`…) in
 * node_modules/.pnpm/node_modules; the `jest` shim adds that path to NODE_PATH. The mutator needs the same for jest (a child
 * process) and for the webpack build (this process) — the one place where the path is computed.
 */

const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('../lib/product-root.js');

/** @returns {string} NODE_PATH with the pnpm path in front (when there is one) */
function nodePathWithPnpm(current = process.env.NODE_PATH || '') {
  const hoisted = path.join(productRoot(), 'node_modules', '.pnpm', 'node_modules');
  return [fs.existsSync(hoisted) ? hoisted : '', current].filter(Boolean).join(path.delimiter);
}

/** Applies the path to this process (Node reads NODE_PATH at startup, so the lookup paths are recomputed). */
function applyToThisProcess() {
  process.env.NODE_PATH = nodePathWithPnpm();
  require('node:module').Module._initPaths();
}

module.exports = { nodePathWithPnpm, applyToThisProcess };
