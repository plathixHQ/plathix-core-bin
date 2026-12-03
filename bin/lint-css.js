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

const binary = path.join(ROOT_DIR, 'node_modules', '@wordpress', 'scripts', 'bin', 'wp-scripts.js');
const result = spawnSync(process.execPath, [binary, 'lint-style', ...zone, ...process.argv.slice(2)], {
    cwd: ROOT_DIR,
    stdio: 'inherit',
});

process.exit(result.status === null ? 1 : result.status);
