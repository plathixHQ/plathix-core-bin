#!/usr/bin/env node

/**
 * The `lint:css` wrapper: runs `wp-scripts lint-style` over the zone computed from
 * the code.
 *
 * The zone comes from `bin/style-zone.js` — the same module `StyleZoneCoverageTest`
 * reads. A single source for both the linter and the test: a generated list file would
 * drift from the tree, and a glob cannot express "is this stylesheet enqueued" and
 * would pick up dead files.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const { styleZone, ROOT_DIR } = require('./style-zone.js');

const zone = styleZone();

if (zone.length === 0) {
    console.error('lint:css: the zone is empty — webpack.config.js or the graph walk is probably broken.');
    process.exit(1);
}

// wp-scripts of the tool installation on PATH: a product may run the tools of another
// installation, so its own node_modules is not assumed to carry them.
const result = spawnSync('wp-scripts', ['lint-style', ...zone, ...process.argv.slice(2)], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
});
if (result.error) {
    console.error(`lint:css: wp-scripts is not on PATH (${result.error.message}) — run it through the product's package scripts.`);
    process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);
