'use strict';

/**
 * Which JS files of the runtime the mutator checks: exactly the ones that reach the bundles — the module graph of the product's
 * own webpack build. One source and no rule on path names or exceptions: what is built is what is mutated; tests do not reach
 * a bundle on their own. Whether every file is reachable from an entry is checked by `check-js-coverage` at build time and is
 * not duplicated here.
 */

const fs = require('node:fs');
const path = require('node:path');
const { productRoot } = require('../lib/product-root.js');
const { applyToThisProcess } = require('./node-path.js');

/**
 * The build goes to a temporary directory inside node_modules/.cache and is erased; the process environment (NODE_ENV,
 * NODE_PATH) is put back afterwards — otherwise child processes (jest) would inherit it.
 * @returns {Promise<string[]>} the product's own files in the build graph, sorted
 */
async function graphFiles() {
  const root = productRoot();
  const outDir = path.join(root, 'node_modules', '.cache', 'js-mutate', `graph-${process.pid}`);
  const saved = { NODE_ENV: process.env.NODE_ENV, NODE_PATH: process.env.NODE_PATH };
  const savedCwd = process.cwd();
  fs.mkdirSync(outDir, { recursive: true });
  try {
    // The product's webpack config (and wp-scripts under it) reads package.json and entries relative to the working directory:
    // the build runs from the product root wherever the command was started from.
    process.chdir(root);
    process.env.NODE_ENV = 'development';
    applyToThisProcess();
    const wpConfig = require.resolve('@wordpress/scripts/config/webpack.config', { paths: [root] });
    const webpack = require(require.resolve('webpack', { paths: [wpConfig] }));
    const config = { ...require(path.join(root, 'webpack.config.js')) };
    config.mode = 'development';
    config.output = { ...config.output, path: outDir };
    config.optimization = { ...config.optimization, minimize: false };
    config.cache = false;
    config.watch = false;
    return await new Promise((resolve, reject) => {
      webpack(config, (err, stats) => {
        if (err) {
          reject(err);
          return;
        }
        if (stats.hasErrors()) {
          reject(new Error(`the build has errors: ${stats.toString({ all: false, errors: true }).slice(0, 400)}`));
          return;
        }
        const found = new Set();
        const walk = (modules) => {
          for (const m of modules || []) {
            if (m.nameForCondition) {
              const rel = path.relative(root, m.nameForCondition.split('?')[0]).split(path.sep).join('/');
              // the product's own code: inside the repository, not a dependency, not something outside it
              if (rel.endsWith('.js') && !rel.startsWith('..') && !rel.startsWith('node_modules/') && !path.isAbsolute(rel)) {
                found.add(rel);
              }
            }
            walk(m.modules);
          }
        };
        walk(stats.toJson({ all: false, modules: true, nestedModules: true }).modules);
        resolve([...found].sort());
      });
    });
  } finally {
    process.chdir(savedCwd);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    require('node:module').Module._initPaths();
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

/** @returns {Promise<{files: string[]}>} */
async function runtimeFiles() {
  return { files: await graphFiles() };
}

module.exports = { runtimeFiles };
