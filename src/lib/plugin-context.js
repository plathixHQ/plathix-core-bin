'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Plugin context based on the repository root: the slug is the main file name (the only `*.php` in the root
 * with a `Plugin Name:` header); product differences come from its `bin/product-profile.json` profile data
 * (`version_place`, `readme_stable_tag`, optionally `ci_cache_leaf`, `pre_build_checks`); the profile can be taken from another
 * directory (`profileRoot`): `bin/` is absent in the build stage. The package contains no product-specific knowledge.
 */
function detect(root, profileRoot = root) {
  const dir = path.resolve(root);
  const names = fs.readdirSync(dir).filter((n) => n.endsWith('.php')).sort();
  for (const name of names) {
    const head = fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 8192);
    if (/^\s*\*\s*Plugin Name:/m.test(head)) {
      return { root: dir, slug: name.slice(0, -4), mainFile: name, ...readProfile(path.resolve(profileRoot)) };
    }
  }
  throw new Error(`main plugin file not found (no *.php with a "Plugin Name:" header) in ${dir}`);
}

/** Parsed `bin/product-profile.json` of a product directory — the one place that opens the file. */
function readProfileData(dir) {
  const file = path.join(dir, 'bin/product-profile.json');
  try {
    return { file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    throw new Error(`product profile is missing or could not be parsed: ${file}`);
  }
}

const PLACEHOLDER = '{version}';

/**
 * The profile's `version_place`: where the product keeps its version — `file` (a path from the plugin root) and `template`
 * (the exact text of the line with one `{version}`), e.g. a `define()` in a bootstrap file or a class constant. Null when the
 * field is missing or malformed: the tools know no file or form of their own.
 */
function versionPlace(value) {
  if (value === null || typeof value !== 'object' || typeof value.file !== 'string' || typeof value.template !== 'string') {
    return null;
  }
  const relative = value.file !== '' && !value.file.startsWith('/') && !value.file.split('/').includes('..');
  if (!relative || value.template.split(PLACEHOLDER).length !== 2) {
    return null;
  }
  return { file: value.file, template: value.template };
}

function readProfile(dir) {
  const { file, data } = readProfileData(dir);
  const place = versionPlace(data.version_place);
  if (place === null || typeof data.readme_stable_tag !== 'boolean') {
    throw new Error(`profile ${file} requires version_place ({file, template with one ${PLACEHOLDER}}) and readme_stable_tag (boolean)`);
  }
  return {
    versionPlace: place,
    hasReadmeStableTag: data.readme_stable_tag,
    ciCacheLeaf: typeof data.ci_cache_leaf === 'string' && data.ci_cache_leaf !== '' ? data.ci_cache_leaf : null,
    preBuildChecks: Array.isArray(data.pre_build_checks) ? data.pre_build_checks.filter((c) => Array.isArray(c) && c.length > 0).map((c) => c.map(String)) : [],
  };
}

module.exports = { detect };
