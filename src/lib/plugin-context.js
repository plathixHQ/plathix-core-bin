'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Plugin context based on the repository root: the slug is the main file name (the only `*.php` in the root
 * with a `Plugin Name:` header); product differences come from its `bin/product-profile.json` profile data
 * (`version_constant`, `readme_stable_tag`, optionally `ci_cache_leaf`, `pre_build_checks`); the profile can be taken from another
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

function readProfile(dir) {
  const { file, data } = readProfileData(dir);
  if (typeof data.version_constant !== 'string' || data.version_constant === '' || typeof data.readme_stable_tag !== 'boolean') {
    throw new Error(`profile ${file} requires version_constant (string) and readme_stable_tag (boolean)`);
  }
  return {
    versionConstant: data.version_constant,
    hasReadmeStableTag: data.readme_stable_tag,
    ciCacheLeaf: typeof data.ci_cache_leaf === 'string' && data.ci_cache_leaf !== '' ? data.ci_cache_leaf : null,
    preBuildChecks: Array.isArray(data.pre_build_checks) ? data.pre_build_checks.filter((c) => Array.isArray(c) && c.length > 0).map((c) => c.map(String)) : [],
  };
}

/**
 * What the JS mutation tools know about a product — only data from the `mutation` key of its profile:
 * `js_runtime_roots` (directories of runtime code the mutated set must reach) and `js_canary_dir` (a directory inside the
 * product where the canary writes its throw-away fixtures). A product without them is refused, never guessed.
 */
function readMutationProfile(root) {
  const { file, data } = readProfileData(path.resolve(root));
  const m = data.mutation;
  const strings = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x !== '');
  if (!m || typeof m !== 'object' || !strings(m.js_runtime_roots) || typeof m.js_canary_dir !== 'string' || m.js_canary_dir === '') {
    throw new Error(`profile ${file} requires mutation.js_runtime_roots (non-empty list of paths) and mutation.js_canary_dir (path)`);
  }
  return { jsRuntimeRoots: m.js_runtime_roots, jsCanaryDir: m.js_canary_dir };
}

module.exports = { detect, readMutationProfile };
