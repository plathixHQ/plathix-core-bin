'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/**
 * The autoloader of the product's development-tools installation: a product keeps its tools
 * (Peast among them) apart from its own vendor/, and only `tests/dev-tools.php` in the product root knows where — this
 * package asks it instead of assuming a layout. Throws with the product's own refusal when the installation is missing.
 */
function devToolsVendor(root) {
  const launcher = path.join(root, 'tests', 'dev-tools.php');
  if (!fs.existsSync(launcher)) {
    throw new Error(`no ${launcher}: the product declares no development-tools installation`);
  }
  const r = spawnSync('php', ['-r', 'echo require $argv[1];', launcher], { encoding: 'utf8' });
  const vendor = (r.stdout || '').trim();
  if (r.status !== 0 || vendor === '') {
    throw new Error(`the development tools of ${root} are not ready: ${((r.stderr || '') + (r.stdout || '')).trim()}`);
  }
  return vendor;
}

function devToolsAutoload(root) {
  return path.join(devToolsVendor(root), 'autoload.php');
}

module.exports = { devToolsVendor, devToolsAutoload };
